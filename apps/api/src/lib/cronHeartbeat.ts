import { isPrivateCron, withCronPrivacy } from "./investigationOperations.js";
import { AsyncLocalStorage } from "node:async_hooks";
import cron from "node-cron";
import { prisma } from "../db.js";
import { logSystemError } from "./systemError.js";
import { raiseCriticalAlarm, resolveCriticalAlarm } from "./channelKeyAlarm.js";
import { cronPlainText } from "./cronPlainText.js";
import { isPultModuleEnabled } from "./pultModules.js";
import { isShuttingDown, trackBackgroundTask } from "./shutdownState.js";
import type { PultModuleId } from "@royal-home/shared";
import { API_PROCESS_TICKS } from "./apiProcessTicks.js";
import { dushanbeDateString } from "./dushanbeTime.js";

/**
 * ПУЛЬС КРОН-ТИКОВ (26.08.2026, архитектурное ревью, пункт 9).
 *
 * 43 тика — 43 способа молча потерять «переназначение протухших лидов» или
 * утреннюю сводку: тик, который перестал запускаться, не пишет ничего никуда,
 * и узнаётся это от владельца через неделю. scheduleTracked — та же сигнатура,
 * что у cron.schedule (плюс имя первым аргументом), поэтому замена механическая.
 *
 * Пульс — best-effort: запись в базу не имеет права уронить или задержать сам
 * тик (у каждого тика свой try/catch, обёртка ничего в нём не меняет). Смерть
 * ВСЕГО процесса ловит внешний сторож (ops/health-watch.sh по /api/v1/health/deep) —
 * здесь ловится смерть ОТДЕЛЬНОЙ задачи внутри живого процесса: снятый с
 * расписания тик, вечно висящий await, ошибка на каждом запуске.
 */

type TickFn = () => void | Promise<void>;

/**
 * СБОЙ ВНУТРИ ТИКА ВИДЕН, А НЕ ТОЛЬКО В КОНСОЛИ (аудит 23.09.2026, №64).
 *
 * У каждого тика свой try/catch (так и задумано: сбой одной задачи не отменяет
 * соседнюю), но 80 из 87 таких catch только печатали в консоль контейнера. Для
 * обёртки ниже тик завершался успешно: пульс писал lastOkAt, в журнале ошибок
 * пусто, «Здоровье системы» зелёное — и сломанная задача молчала неделями.
 *
 * Тик выполняется внутри tickContext, поэтому помощники ниже знают, ЧЕЙ это
 * сбой, без лишнего аргумента в сотне мест: отметка ложится в lastError этого
 * тика, а lastOkAt не двигается.
 */
const tickContext = new AsyncLocalStorage<{ name: string; failure: string | null }>();

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Сбой в тике, который сам уже пишет в журнал своим источником: только отметка тика и консоль. */
export function markCronTickFailed(label: string, err: unknown): string {
  const reason = errorText(err);
  console.error(`[cron] ${label}:`, reason);
  const tick = tickContext.getStore();
  if (tick) tick.failure = `${label}: ${reason}`.slice(0, 500);
  return reason;
}

/** Сбой в тике: отметка тика, консоль и журнал ошибок (источник «cron»). */
export function reportCronTickError(label: string, err: unknown): void {
  const reason = markCronTickFailed(label, err);
  const tick = tickContext.getStore();
  void logSystemError("cron", `${tick ? `Крон «${tick.name}»` : "Крон"}: ${label} — ${reason}`, {
    stack: err instanceof Error ? err.stack : undefined,
  }).catch(() => {});
}

/**
 * СБОЙ ОДНОЙ СТРОКИ НЕ РОНЯЕТ ВЕСЬ ТИК (№173 ночной проверки 24.09).
 *
 * Тик проходит список (лиды, показы, объекты) одним циклом. Без `try` на строку
 * одна «плохая» запись — битые данные, гонка, отказ базы на одном update —
 * обрывала цикл, и все строки после неё в этот тик не обрабатывались; на
 * следующем тике та же запись снова шла первой и снова обрывала всё.
 * Вызывается из `catch` вокруг тела цикла: отметка тика (lastError), консоль и
 * журнал ошибок. Дедуп по метке, а не по тексту: одна и та же поломка на сотне
 * строк — одна запись в журнале на окно, номер строки — в тексте.
 */
export function reportCronRowError(label: string, rowRef: string | number | null | undefined, err: unknown): void {
  const reason = markCronTickFailed(`${label} (${rowRef ?? "?"})`, err);
  const tick = tickContext.getStore();
  void logSystemError("cron", `${tick ? `Крон «${tick.name}»` : "Крон"}: ${label} — ${reason} (запись ${rowRef ?? "?"})`, {
    stack: err instanceof Error ? err.stack : undefined,
    dedupKey: `cron-row:${tick?.name ?? "-"}:${label}`,
  }).catch(() => {});
}

/** Что сторож знает о каждом тике: интервал считается из cron-выражения. */
type TickMeta = { expr: string; intervalMs: number; lowFrequency: boolean; timezone?: string; timeoutMs?: number; rerunIfInterrupted?: boolean };
const registry = new Map<string, TickMeta>();

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Ожидаемый интервал по cron-выражению. Точная календарная математика тут не
 * нужна — сторожу хватает порядка величины, чтобы отличить «молчит два тика»
 * от нормальной паузы. Незнакомая форма считается суточной: лучше редкий и
 * поздний алерт, чем ложный каждые полчаса.
 *
 * Для недельных/месячных тиков (`isLowFrequency` ниже) это значение больше НЕ
 * участвует в решении о тревоге — там считается честная дата следующего
 * запуска (`nextCronRun`). Тут оно остаётся только для таймаута самого тика
 * (`scheduleTracked`, всегда упирается в `MAX_TICK_TIMEOUT_MS`) и старых
 * тестов, поэтому грубость (неделя что для еженедельных, что для месячных)
 * дальше не искажает поведение.
 */
export function cronIntervalMs(expr: string): number {
  const fields = expr.trim().split(/\s+/);
  const [min = "*", hour = "*", dom = "*", , dow = "*"] = fields.length === 6 ? fields.slice(1) : fields;
  const step = (field: string) => {
    const m = /^\*\/(\d+)$/.exec(field);
    return m ? Number(m[1]) : null;
  };
  if (fields.length === 6 && fields.slice(1).every(field => field === "*")) {
    return fields[0] === "*" ? 1000 : (step(fields[0]) ?? 60) * 1000;
  }
  if (step(min)) return step(min)! * MINUTE; // */N * * * *
  if (min === "*") return MINUTE; // * * * * *
  if (hour === "*") return HOUR; // M * * * *  (раз в час)
  if (step(hour)) return step(hour)! * HOUR; // M */N * * *
  if (dom !== "*" || dow !== "*") return 7 * DAY; // недельные/месячные — только для таймаута, см. комментарий выше
  return DAY; // M H * * *  (раз в сутки)
}

/** День месяца и/или день недели заданы явно — расписание реже суточного. */
function isLowFrequency(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  const [, , dom = "*", , dow = "*"] = fields.length === 6 ? fields.slice(1) : fields;
  return dom !== "*" || dow !== "*";
}

/**
 * Разница между часовым поясом `timeZone` и UTC (в минутах) для конкретного
 * момента времени — через Intl, без сторонней библиотеки. Единственные пояса
 * в этом проекте: без `timezone` (контейнер живёт в UTC) и «Asia/Dushanbe»
 * (фиксированные +5, без перехода на летнее время). Пересчёт на каждый вызов
 * (а не константа) не ломается, даже если появится пояс с DST.
 */
function timezoneOffsetMinutes(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - date.getTime()) / MINUTE);
}

/**
 * Честный следующий запуск по cron-выражению СТРОГО ПОСЛЕ `after` (не «после
 * сейчас», как `node-cron`'s `getNextRun()` — сторожу нужна дата, ожидавшаяся
 * после ПРОШЛОГО пульса, чтобы отличить «ещё не подошёл срок» от «пропустил»).
 * Числовые множества полей берём из `node-cron` (`cron.parse`, публичный API:
 * учитывает списки, диапазоны, шаг) — свой велосипед только для перебора дат.
 * День месяца и день недели: если оба заданы явно — тик по OR (как в POSIX
 * cron), в этом репозитории такого нет, но так честнее.
 */
export function nextCronRun(expr: string, after: Date, timeZone?: string): Date {
  const expressionFields = expr.trim().split(/\s+/);
  const [, , dom = "*", , dow = "*"] = expressionFields.length === 6 ? expressionFields.slice(1) : expressionFields;
  const domStar = dom === "*";
  const dowStar = dow === "*";
  const fields = cron.parse(expr);
  const offsetMin = timeZone ? timezoneOffsetMinutes(after, timeZone) : 0;
  // Работаем в «настенном времени» пояса: сдвигаем момент на offset и читаем
  // поля через getUTC* — так переполнение дня/месяца нормализует сам Date.
  let local = new Date(after.getTime() + offsetMin * MINUTE);
  local = new Date(
    Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate(),
      local.getUTCHours(),
      local.getUTCMinutes(),
      local.getUTCSeconds() + 1,
      0
    )
  );
  const MAX_STEPS = 200_000; // с запасом на любое реальное расписание (даже редкий шаг не зациклится)
  for (let i = 0; i < MAX_STEPS; i++) {
    const y = local.getUTCFullYear();
    const mo = local.getUTCMonth();
    const d = local.getUTCDate();
    const h = local.getUTCHours();
    const mi = local.getUTCMinutes();
    const dowValue = local.getUTCDay();
    if (!fields.month.includes(mo + 1)) {
      local = new Date(Date.UTC(y, mo + 1, 1, 0, 0, 0, 0));
      continue;
    }
    const domOk = domStar || fields.dayOfMonth.includes(d);
    const dowOk = dowStar || fields.dayOfWeek.includes(dowValue);
    const dayOk = domStar && dowStar ? true : domStar ? dowOk : dowStar ? domOk : domOk || dowOk;
    if (!dayOk) {
      local = new Date(Date.UTC(y, mo, d + 1, 0, 0, 0, 0));
      continue;
    }
    if (!fields.hour.includes(h)) {
      local = new Date(Date.UTC(y, mo, d, h + 1, 0, 0, 0));
      continue;
    }
    if (!fields.minute.includes(mi)) {
      local = new Date(Date.UTC(y, mo, d, h, mi + 1, 0, 0));
      continue;
    }
    const second = fields.second.find(value => value >= local.getUTCSeconds());
    if (second == null) {
      local = new Date(Date.UTC(y, mo, d, h, mi + 1, 0, 0));
      continue;
    }
    local.setUTCSeconds(second, 0);
    return new Date(local.getTime() - offsetMin * MINUTE);
  }
  throw new Error(`nextCronRun: не удалось найти следующий запуск для "${expr}"`);
}

type BeatData = {
  lastRunAt?: Date;
  lastOkAt?: Date;
  lastError?: string | null;
  lastSkippedAt?: Date;
  lastSkipReason?: string | null;
  failingSince?: null;
};

function beat(name: string, data: BeatData): void {
  if (isShuttingDown()) return; // при остановке процесс всё равно завершится — писать некуда
  const expr = registry.get(name)?.expr ?? "";
  trackBackgroundTask(
    prisma.cronHeartbeat
      .upsert({
        where: { name },
        update: { ...data, expr },
        create: { name, expr, ...data },
      })
      .then(async () => {
        // Начало поломки ставит только первая ошибка подряд; успех ниже по коду её снимает.
        if (data.lastError) await prisma.cronHeartbeat.updateMany({ where: { name, failingSince: null }, data: { failingSince: new Date() } });
      })
      .catch(() => {
        // База лежит — тик всё равно обязан отработать; её смерть видна и без пульса.
      })
  );
}

/**
 * cron.schedule с пульсом. Имя — стабильное, латиницей: оно же ключ в базе и
 * текст алерта директору.
 */
/**
 * ИДУЩИЕ ТИКИ — ДЛЯ МЯГКОЙ ОСТАНОВКИ (№172 ночной проверки 24.09).
 *
 * Выкат перезапускает процессы посреди тика: робозвонок набран, просьба
 * подтвердить показ ушла — а отметка ещё не записана, и после рестарта то же
 * самое уходило клиенту второй раз. Остановка (index.ts, worker.ts) теперь ждёт,
 * пока `activeTickCount()` не станет нулём, — с тем же потолком, что и задания
 * очереди. Тик, снятый по таймауту, перестаёт считаться сразу: его промис висит
 * вечно, и ждать его — значит каждый выкат стоять весь потолок впустую.
 *
 * `stopNewTicks()` — после сигнала остановки новые срабатывания не начинаются:
 * ждать имеет смысл только то, что уже идёт.
 */
let activeTicks = 0;
let newTicksStopped = false;

export function activeTickCount(): number {
  return activeTicks;
}

export function stopNewTicks(): void {
  newTicksStopped = true;
}

/** Максимальный таймаут тика вне зависимости от интервала — 20 минут. */
const MAX_TICK_TIMEOUT_MS = 20 * MINUTE;
/** Живой проход дольше этого (или своего большего предела) = задача зависла: срочная тревога. */
const HANG_ALARM_MS = 20 * MINUTE;

export interface ScheduleTrackedOptions {
  /**
   * Таймаут одного тика. По умолчанию 2×интервал расписания (но не больше
   * MAX_TICK_TIMEOUT_MS) — инцидент 09.09: 5 тиков зависли на await, замок
   * `running` держался 75+ минут, следующие срабатывания молча терялись.
   * Зависший промис в Node НЕЛЬЗЯ отменить — таймаут не убивает его, только
   * перестаёт ждать результат и пишет журнал. ЗАМОК ПРИ ЭТОМ ДЕРЖИТСЯ (25.12.2026,
   * аудит CRM часть 5, №11): старый проход жив и ещё может отправить сообщение, и
   * второй рядом слал бы его дважды. Замок снимает только конец самого прохода.
   * Явно заданное значение НЕ ограничивается MAX_TICK_TIMEOUT_MS (оно — для умолчания).
   */
  timeoutMs?: number;
  /**
   * Тик можно безопасно запустить заново, если рестарт оборвал его посередине (журнал 28.11.2026:
   * «market-paydo-daily начался и не закончился», выкатов в день два десятка, а ночной обход рынка идёт
   * до трёх часов). ТОЛЬКО для идемпотентной работы: повтор с нуля ничего не задваивает (обход рынка пишет
   * upsert-ом, «исчезло» ставит лишь после полного прохода, межпроцессный замок не даёт двум идти разом).
   * Без флага оборванный тик по-прежнему не повторяется — полузавершённую работу повторять опаснее.
   */
  rerunIfInterrupted?: boolean;
  /**
   * Новый проход можно начать, пока висит старый (замок снимается по таймауту, как раньше). ТОЛЬКО для тиков,
   * которые захватывают каждую строку до отправки и без которых не дойдёт сама тревога о зависании: доставка
   * тревог (`director-alert-queue-flush`) и сторож пульса (`heartbeat-watchdog`).
   */
  overlapSafe?: boolean;
  /** Через сколько живой проход считается зависшим; умолчание HANG_ALARM_MS. Меньше предела тика не бывает. */
  hangAlarmMs?: number;
}

export function scheduleTracked(
  name: string,
  expr: string,
  fn: TickFn,
  options?: Parameters<typeof cron.schedule>[2],
  /** Модуль пульта: выключен — тик пропускается целиком, с отметкой в пульсе. */
  tracked?: { module: PultModuleId },
  trackedOptions?: ScheduleTrackedOptions
): ReturnType<typeof cron.schedule> {
  if (registry.has(name)) {
    // Дубль имени — ошибка программиста: пульс двух тиков в одной строке
    // неотличим от здорового, и сторож ослепнет молча.
    throw new Error(`scheduleTracked: имя "${name}" уже занято`);
  }
  const intervalMs = cronIntervalMs(expr);
  // Явно заданный предел не обрезаем: долгая задача (недельный обход рынка — 3 ч) просит больше
  // общего потолка осознанно; потолок защищает только тики, которым предел не задан.
  const timeoutMs = trackedOptions?.timeoutMs ?? Math.min(intervalMs * 2, MAX_TICK_TIMEOUT_MS);
  registry.set(name, { expr, intervalMs, lowFrequency: isLowFrequency(expr), timezone: options?.timezone, timeoutMs, rerunIfInterrupted: trackedOptions?.rerunIfInterrupted === true });
  /**
   * Гвард наложения ВСТРОЕН в обёртку — и это часть честности пульса (аудит №4).
   * Пока прошлый запуск не завершился, новые срабатывания пропускаются ЦЕЛИКОМ,
   * без ударов пульса: повисший на await тик перестаёт обновлять lastRunAt, и
   * сторож поднимает тревогу по обычному правилу молчания. Раньше гварды жили
   * внутри самих тиков НИЖЕ удара пульса — зависший тик выглядел идеально
   * здоровым (каждое срабатывание било и lastRunAt, и — мгновенным выходом по
   * гварду — lastOkAt). Свои гварды у тиков остаются, они безвредны.
   */
  let running = false;
  const overlapSafe = trackedOptions?.overlapSafe === true;
  /**
   * ПРОХОД ВИСИТ ДОЛЬШЕ СВОЕГО ПРЕДЕЛА, НО ЖИВ. Держим замок до его настоящего конца. Кончился: пишем честный итог и
   * отпускаем расписание. Не кончился за HANG_ALARM_MS: одна срочная тревога. Процесс сами не перезапускаем.
   */
  const watchHungTick = (settled: Promise<string | null>, alarmInMs: number, startedAt: number): void => {
    const alarm = setTimeout(() => {
      // Закрытые крон-задачи расследований наружу не светим.
      if (isPrivateCron(name)) return;
      const plain = cronPlainText(name);
      void raiseCriticalAlarm({
        tag: cronAlarmTag(name),
        everyMs: REALERT_MS,
        title: "Фоновая задача зависла",
        body: `Зависла ${plain.title}. ${plain.harm} Помогает перезапуск сервера: напишите разработчику (${name}, ${Math.round((Date.now() - startedAt) / MINUTE)} мин).`,
      }).then(() => prisma.cronHeartbeat.updateMany({ where: { name }, data: { alertedAt: new Date() } }).catch(() => undefined));
    }, alarmInMs);
    alarm.unref?.();
    void settled.then((failure) => {
      clearTimeout(alarm);
      running = false;
      console.log(`[cron] ${name}: зависший проход закончился через ${Date.now() - startedAt} мс`);
      if (failure) beat(name, { lastError: failure });
      else beat(name, { lastOkAt: new Date(), lastError: null, failingSince: null });
    });
  };
  const run = async (): Promise<void> => {
    if (running || newTicksStopped) return;
    running = true;
    const startedAt = Date.now();
    console.log(`[cron] ${name}: старт`);
    // Зависший тик не отменяем (Node не умеет прервать произвольный await): перестаём его ждать, пишем журнал и
    // держим замок, пока он сам не кончится (№11, см. ScheduleTrackedOptions.timeoutMs и watchHungTick).
    let timedOut = false;
    let held = false; // замок передан живому зависшему проходу (watchHungTick)
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      // Флаг читается из базы на каждом тике (кэш 15 с): worker-процесс не видит
      // переключений в api-процессе иначе как через базу.
      if (tracked && !(await isPultModuleEnabled(tracked.module))) {
        beat(name, { lastSkippedAt: new Date(), lastSkipReason: `module:${tracked.module}:off` });
        return;
      }
      beat(name, { lastRunAt: new Date(), lastSkipReason: null });
      const tick = { name, failure: null as string | null };
      // Счёт идущих тиков (см. activeTickCount): снимается ровно один раз —
      // когда тик дошёл (успехом или ошибкой) или когда его сняли по таймауту.
      let counted = true;
      const uncount = () => {
        if (!counted) return;
        counted = false;
        activeTicks--;
      };
      activeTicks++;
      const work = tickContext.run(tick, () => withCronPrivacy(name, () => Promise.resolve().then(fn)));
      work.then(uncount, uncount);
      const settled = work.then(() => tick.failure, (err: unknown) => errorText(err).slice(0, 500));
      const result = await Promise.race([work.then(() => "done" as const), timeout]);
      if (result === "timeout") {
        uncount();
        timedOut = true;
        const minutes = Math.round(timeoutMs / MINUTE);
        const message = `Крон «${name}» не завершил тик за ${minutes} мин — ${overlapSafe ? "снят с замка" : "новый проход ждёт его конца"}`;
        beat(name, { lastError: message });
        if (!overlapSafe) {
          held = true;
          watchHungTick(settled, Math.max(0, Math.max(trackedOptions?.hangAlarmMs ?? HANG_ALARM_MS, timeoutMs) - timeoutMs), startedAt);
        }
        await logSystemError(isPrivateCron(name) ? "investigation" : "cron", message).catch(() => {});
        console.error(`[cron:${name}] ${message}`);
        return;
      }
      if (tick.failure) beat(name, { lastError: tick.failure });
      else beat(name, { lastOkAt: new Date(), lastError: null, failingSince: null });
    } catch (err) {
      // Сюда попадает только тик БЕЗ своего try/catch — таких нет, но обёртка
      // обязана быть последним рубежом, а не местом, где ошибка меняет маршрут.
      beat(name, { lastError: errorText(err).slice(0, 500) });
      console.error(`[cron:${name}]`, errorText(err));
      await logSystemError(isPrivateCron(name) ? "investigation" : "cron", `Крон «${name}» упал: ${errorText(err)}`).catch(() => {});
    } finally {
      if (timer) clearTimeout(timer);
      if (!held) running = false;
      const durationMs = Date.now() - startedAt;
      console.log(`[cron] ${name}: конец за ${durationMs} мс${timedOut ? " (таймаут)" : ""}`);
    }
  };
  runners.set(name, run);
  return cron.schedule(expr, () => run(), options);
}

/**
 * ПУЛЬС ДОЛГОЖИВУЩЕГО ЦИКЛА ВНЕ РАСПИСАНИЯ (Telegram-поллер, 14.11.2026, №7).
 *
 * Цикл не тик cron, но сторож должен видеть, что он крутится: поллер при старте
 * регистрирует ожидание (`registerLoopHeartbeat`) и бьёт пульс каждый виток
 * (`beatLoopHeartbeat`, не чаще раза в минуту). Завис разбор пачки: пульс встал,
 * и обычное правило молчания поднимет тревогу. Ожидание ставит сам цикл, а не
 * общий реестр: без токена Telegram поллер не стартует, и сторожить нечего.
 */
const LOOP_BEAT_EVERY_MS = MINUTE;
const loopLastBeatAt = new Map<string, number>();

export function registerLoopHeartbeat(name: string, expr: string): void {
  if (registry.has(name)) return;
  registry.set(name, { expr, intervalMs: cronIntervalMs(expr), lowFrequency: isLowFrequency(expr) });
}

export function beatLoopHeartbeat(name: string, ok: boolean, nowMs: number = Date.now()): void {
  const last = loopLastBeatAt.get(name) ?? 0;
  if (nowMs - last < LOOP_BEAT_EVERY_MS) return;
  loopLastBeatAt.set(name, nowMs);
  const now = new Date(nowMs);
  beat(name, ok ? { lastRunAt: now, lastOkAt: now, lastError: null } : { lastRunAt: now });
}

/** Запуск тика вне расписания — тем же путём, с пульсом и замком (для догона). */
const runners = new Map<string, () => Promise<void>>();

/**
 * Насколько поздно ещё имеет смысл догнать пропущенный запуск. Выкат держит
 * процесс лежащим минуту-другую; утренний отчёт, пришедший к обеду, уже не
 * утренний — такой пропуск остаётся сторожу пульса.
 */
const CATCH_UP_WINDOW_MS = 3 * HOUR;

/**
 * ДОГОН СУТОЧНЫХ ТИКОВ, ПРОПУЩЕННЫХ РЕСТАРТОМ (E7 / Ф8 глубокой проверки
 * 02.10.2026).
 *
 * node-cron пропущенное не догоняет. Выкатов — два десятка в день, worker при
 * каждом лежит от полуминуты до полутора (мягкая остановка, миграции, старт).
 * Выкат в 00:04:30 — и KPI за вчера не посчитан, рейтинг стоит на позавчерашнем;
 * в 07:59 — утреннего отчёта нет. Частый тик это переживает (следующий придёт
 * через минуты), суточный теряет день, а сторож пульса для него поднимет
 * тревогу только через двое суток.
 *
 * Вызывается после старта процесса (worker.ts). Для суточных и более редких
 * тиков: строка пульса есть, следующий после неё срок по расписанию уже прошёл,
 * и прошёл недавно (CATCH_UP_WINDOW_MS) — тик запускается сейчас, по одному, тем
 * же путём, что и по расписанию. Тик без строки пульса (новый) вслепую не
 * запускается. Тик, оборванный рестартом посередине, уже отметил lastRunAt и
 * повторно не запускается: полузавершённую работу повторять опаснее, чем
 * пропустить.
 *
 * Возвращает имена запущенных тиков.
 */
/** Последний плановый срок тика не позже `now` (для суточных и редких тиков хватает шага назад на двое суток). */
function lastScheduledSlot(meta: TickMeta, now: Date): Date {
  let slot = nextCronRun(meta.expr, new Date(now.getTime() - 2 * DAY), meta.timezone);
  for (let i = 0; i < 400; i++) {
    const next = nextCronRun(meta.expr, slot, meta.timezone);
    if (next.getTime() > now.getTime()) break;
    slot = next;
  }
  return slot;
}

export async function catchUpMissedTicks(now: Date = new Date()): Promise<string[]> {
  const daily = [...registry].filter(([name, meta]) => meta.intervalMs >= DAY && runners.has(name));
  if (daily.length === 0) return [];
  const rows = await prisma.cronHeartbeat.findMany({ where: { name: { in: daily.map(([name]) => name) } } });
  const byName = new Map(rows.map((r) => [r.name, r]));
  const missed: string[] = [];
  const rerun: string[] = [];
  for (const [name, meta] of daily) {
    const row = byName.get(name);
    const lastSeen = Math.max(row?.lastRunAt?.getTime() ?? 0, row?.lastSkippedAt?.getTime() ?? 0);
    if (!lastSeen) continue;
    // Оборванный рестартом тик, помеченный как повторяемый: запуск начался в ПРЕДЫДУЩЕМ процессе,
    // успеха и ошибки нет — запускаем заново, пока не прошло больше срока тика (3,5 ч у обходов рынка).
    const startedAt = row?.lastRunAt?.getTime() ?? 0;
    const interruptedByRestart =
      meta.rerunIfInterrupted === true &&
      startedAt > 0 &&
      startedAt < processStartedAt.getTime() &&
      startedAt > (row?.lastOkAt?.getTime() ?? 0) &&
      !row?.lastError &&
      // Предел повтора считается от ПЛАНОВОГО срока, а не от lastRunAt (его обновляет каждый повтор): иначе при выкатах
      // каждые 1–2 ч обход длиной 3 ч начинался бы заново весь день (ревью 28.11.2026).
      now.getTime() - lastScheduledSlot(meta, now).getTime() <= Math.max(CATCH_UP_WINDOW_MS, tickTimeoutMs(meta));
    if (interruptedByRestart) {
      rerun.push(name);
      continue;
    }
    const due = nextCronRun(meta.expr, new Date(lastSeen), meta.timezone).getTime();
    if (due > now.getTime() || now.getTime() - due > CATCH_UP_WINDOW_MS) continue;
    missed.push(name);
  }
  for (const name of missed) {
    console.warn(`[cron] ${name}: запуск по расписанию пропущен рестартом — догоняем`);
    await runners.get(name)!();
  }
  // Оборванные длинные тики — в отрыве: многочасовой обход не должен задерживать остальные догоняемые тики.
  for (const name of rerun) {
    console.warn(`[cron] ${name}: тик оборван рестартом — запускаем заново`);
    void runners.get(name)!();
  }
  return [...missed, ...rerun];
}

/** Молчание дольше двух интервалов (плюс люфт на занятый event loop) — тревога. */
const SILENCE_FACTOR = 2;
const SLACK_MS = 5 * MINUTE;
/** Одна сломанная задача = одна срочная тревога в сутки (25.12.2026, решение по №4; раньше молчание повторялось раз в 6 часов). */
const REALERT_MS = DAY;
/** Редкая задача (недельная, месячная) сама ничего не повторит до следующего срока: напоминаем раз в неделю. */
const RARE_REALERT_MS = 7 * DAY;
/** Сломанных задач больше этого: одна сводная вместо пачки. */
const SUMMARY_OVER = 3;
/** Сводная не чаще: новичок, упавший следом, подождёт следующей (важный не ждёт, см. CRON_SUMMARY_NEW_ALARM_TAG). */
const SUMMARY_EVERY_MS = 6 * HOUR;
export const CRON_SUMMARY_ALARM_TAG = "cron-summary";
/** Важная задача встала, пока сводная ещё свежая: одна тревога на всех таких новичков, не чаще раза в час. */
export const CRON_SUMMARY_NEW_ALARM_TAG = "cron-summary-new";
export function cronAlarmTag(name: string): string {
  return `cron-silent:${name}`;
}

/** Самый короткий промежуток между запусками по расписанию: «пн–сб» это сутки, а не «недельная». */
function scheduleGapMs(meta: TickMeta, from: Date): number {
  if (!meta.lowFrequency) return meta.intervalMs;
  let slot = nextCronRun(meta.expr, from, meta.timezone);
  let gap = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 6; i++) {
    const next = nextCronRun(meta.expr, slot, meta.timezone);
    gap = Math.min(gap, next.getTime() - slot.getTime());
    slot = next;
  }
  return gap;
}
/** Недельная, месячная, «пн и чт»: одно падение = работа за период не сделана. */
const RARE_GAP_MS = 2 * DAY;

/** О поломке уже говорит своя тревога с причиной: вторую от сторожа не шлём. */
async function coveredByOwnAlarm(name: string): Promise<boolean> {
  if (name !== "market-weekly-crawl" && name !== "market-somon-incremental") return false;
  const { isSomonSourceStopped } = await import("./somonLeads/sourceBudgetStore.js");
  return isSomonSourceStopped().catch(() => false);
}

type TickProblem = {
  name: string;
  kind: "silent" | "unfinished" | "failing";
  /** Пора звонить: по этому сбою ещё не тревожили или прошёл срок повтора. */
  due: boolean;
  message: string;
  title: string;
  body: string;
};

/**
 * Сторожевой проход: кто из зарегистрированных тиков молчит дольше положенного.
 * Вызывается своим тиком из cron.ts (тоже через scheduleTracked — сторож,
 * который молчит сам, увидит внешний мониторинг по отсутствию алертов… шутка:
 * его пульс виден в той же таблице).
 *
 * Первый запуск после деплоя: строк в базе ещё нет — тик, который ни разу не
 * запускался, начинает отсчёт от старта процесса, а не алертит сразу.
 */
const processStartedAt = new Date();

/**
 * Что сторож ждёт: свой реестр плюс тики процесса api (№171 ночной проверки
 * 24.09). Сторож живёт в worker, а live-calls-sweep и робозвонки — в api; их
 * пульс лежит в той же таблице, только реестр не тот. Когда процесс один
 * (ENABLE_BACKGROUND не выключен), тики api уже в своём реестре — с его
 * часовым поясом, второй раз не добавляются.
 */
function expectedTicks(): Map<string, TickMeta> {
  const expected = new Map(registry);
  for (const [name, expr] of Object.entries(API_PROCESS_TICKS)) {
    if (expected.has(name)) continue;
    expected.set(name, { expr, intervalMs: cronIntervalMs(expr), lowFrequency: isLowFrequency(expr) });
  }
  return expected;
}

/** Таймаут тика: заданный при регистрации, иначе то же умолчание, что у scheduleTracked. */
function tickTimeoutMs(meta: TickMeta): number {
  return meta.timeoutMs ?? Math.min(meta.intervalMs * 2, MAX_TICK_TIMEOUT_MS);
}

/**
 * ПАДАЕТ КАЖДЫЙ РАЗ, А ТРЕВОГИ НЕТ (25.12.2026, аудит CRM часть 5, №4). До этого сторож видел две беды: тик не
 * запускается и тик не закончился. Третью, самую частую, не видел: запускается по часам и каждый раз кончается
 * ошибкой. Живой случай: `market-weekly-crawl` последний раз удался 14.11, упал 19.12, и об этом не узнал никто.
 *
 * Правило: ошибка свежее последнего успеха, и успеха нет дольше max(3 промежутка, сутки); у редкой задачи хватает
 * одного падения. Выключенный модуль (lastSkipReason) и рестарт при выкате (старт без ошибки) падением не считаются.
 *
 * ЧТОБЫ НЕ ЗАВАЛИТЬ: одна тревога на задачу в сутки; больше трёх сломанных сразу = одна сводная (она же защищает от
 * залпа в первый проход после выкладки); починилось = тревога закрывается молча.
 */
export async function checkCronHeartbeats(): Promise<number> {
  const expected = expectedTicks();
  const rows = await prisma.cronHeartbeat.findMany({
    where: { name: { in: [...expected.keys()] } },
  });
  const byName = new Map(rows.map((r) => [r.name, r]));
  const now = Date.now();
  const problems: TickProblem[] = [];
  let resolved = 0;
  for (const [name, meta] of expected) {
    const row = byName.get(name);
    // Пропуск из-за выключенного модуля — тоже признак жизни тика, а не молчание.
    const lastSeen =
      Math.max(row?.lastRunAt?.getTime() ?? 0, row?.lastSkippedAt?.getTime() ?? 0) || processStartedAt.getTime();
    // Недельные/месячные тики (26.08 → 17.09 баг): «молчит дольше 2×интервала»
    // для них считало интервал неделей ДАЖЕ для месячных — тик, который ждёт
    // 1-го числа, «молчал» 3 недели и будил директора ложной тревогой каждое
    // утро. Честно: следующий ожидаемый запуск по самому cron-выражению
    // (после последнего пульса), а не грубый множитель интервала.
    const expectedNextRun = nextCronRun(meta.expr, new Date(lastSeen), meta.timezone);
    const startedAt = row?.lastRunAt?.getTime() ?? 0;
    const okAt = row?.lastOkAt?.getTime() ?? 0;
    // Проход начался и не закончился: пока он жив, новые запуски ждут его (№11). Молчанием это становится не раньше,
    // чем проход признан зависшим.
    const hungLimit = startedAt > okAt ? startedAt + Math.max(HANG_ALARM_MS, tickTimeoutMs(meta)) + SLACK_MS : 0;
    const limit = Math.max(
      hungLimit,
      meta.lowFrequency ? expectedNextRun.getTime() + SLACK_MS : lastSeen + meta.intervalMs * SILENCE_FACTOR + SLACK_MS
    );
    const silent = now > limit;
    /**
     * «ТИК НАЧАЛСЯ И НЕ ЗАКОНЧИЛСЯ» (14.11.2026, №8). Перезапуск посреди тика
     * оставляет `lastRunAt` свежее `lastOkAt` без `lastError` и без таймаута:
     * по молчанию он «жив» (запуск был), а работа оборвана (месячный отчёт
     * 05.11 стартовал и не дошёл, lastOk стоял на 01.10). Догон такой тик
     * повторно не запускает (так задумано), значит, увидеть его должен сторож.
     */
    const unfinished =
      !silent &&
      startedAt > okAt &&
      !row?.lastError &&
      now - startedAt > tickTimeoutMs(meta) + SLACK_MS;
    let failing = false;
    let rare = false;
    if (!silent && !unfinished && row?.lastError && startedAt > okAt && !row.lastSkipReason) {
      const gap = scheduleGapMs(meta, new Date(startedAt));
      rare = gap >= RARE_GAP_MS;
      const brokenSince = okAt || row.failingSince?.getTime() || startedAt;
      failing = rare || now - brokenSince > Math.max(3 * gap, DAY);
    }
    const alertedAt = row?.alertedAt?.getTime() ?? 0;
    if (!silent && !unfinished && !failing) {
      // Починилось после тревоги: закрываем её молча.
      if (alertedAt && okAt > alertedAt) {
        await resolveCriticalAlarm(cronAlarmTag(name));
        await prisma.cronHeartbeat.updateMany({ where: { name }, data: { alertedAt: null } }).catch(() => {});
        resolved++;
      }
      continue;
    }
    if (failing && (await coveredByOwnAlarm(name))) continue;
    // Молчание и постоянные падения: раз в сутки. Оборванный запуск и падение редкой задачи: одна тревога на запуск.
    const due = silent
      ? !(alertedAt > lastSeen && now - alertedAt < REALERT_MS)
      : unfinished
        ? alertedAt <= startedAt
        : rare
          ? alertedAt <= startedAt || now - alertedAt >= RARE_REALERT_MS
          : now - alertedAt >= REALERT_MS;
    const silentMin = Math.round((now - lastSeen) / MINUTE);
    const plain = cronPlainText(name);
    const since = okAt ? `с ${dushanbeDateString(new Date(okAt)).split("-").reverse().join(".")}` : "давно";
    problems.push({
      name,
      kind: silent ? "silent" : unfinished ? "unfinished" : "failing",
      due,
      message: silent
        ? `Крон-тик «${name}» молчит ${silentMin} мин (расписание ${meta.expr}, ` +
          `следующий ожидался: ${expectedNextRun.toISOString()}; последний запуск: ` +
          `${row?.lastRunAt?.toISOString() ?? "ни разу с этого деплоя"}` +
          (row?.lastError ? `; последняя ошибка: ${row.lastError}` : "") +
          ")"
        : unfinished
          ? `Крон-тик «${name}» начался ${row!.lastRunAt!.toISOString()} и не закончился: ` +
            `нет ни успеха, ни ошибки, прошло ${Math.round((now - startedAt) / MINUTE)} мин ` +
            `(расписание ${meta.expr}). Вероятно, его оборвал перезапуск; проверьте, что работа за ` +
            `этот период сделана, и при необходимости запустите её заново.`
          : `Крон-тик «${name}» запускается и падает: последний успех ${row?.lastOkAt?.toISOString() ?? "не было"}, ` +
            `последняя ошибка: ${row!.lastError} (расписание ${meta.expr})`,
      title: silent ? "Фоновая задача замолчала" : unfinished ? "Фоновая задача не закончилась" : "Фоновая задача не работает",
      body: silent
        ? `Не запускается ${plain.title}. ${plain.harm} Подробности: Настройки, Система (${name}).`
        : unfinished
          ? `Оборвалась на середине: ${plain.title}. Проверьте, что работа сделана. Подробности: Настройки, Система (${name}).`
          : `Не работает ${plain.title}, ${okAt ? `без успеха ${since}` : "ни одного успеха"}. ${plain.harm} Подробности: Настройки, Система (${name}).`,
    });
  }

  const due = problems.filter((p) => p.due);
  // Закрытые крон-задачи расследований наружу не светим: только журнал.
  const open = problems.filter((p) => !isPrivateCron(p.name));
  const openDue = open.filter((p) => p.due);
  let told = due.filter((p) => isPrivateCron(p.name));
  if (open.length > SUMMARY_OVER) {
    if (openDue.length > 0) {
      const urgentNew = openDue.filter((p) => cronPlainText(p.name).important);
      if (await raiseCronSummary(open)) told = [...told, ...open];
      // Сводная недавно была, а следом встала важная (ответы клиентам, звонки, деньги): шесть часов она не ждёт.
      else if (urgentNew.length > 0 && (await raiseCronSummary(urgentNew, { tag: CRON_SUMMARY_NEW_ALARM_TAG, everyMs: HOUR, title: "Перестало работать важное" }))) told = [...told, ...urgentNew];
    }
  } else {
    for (const p of openDue) await raiseCriticalAlarm({ tag: cronAlarmTag(p.name), title: p.title, body: p.body, everyMs: REALERT_MS });
    told = [...told, ...openDue];
  }
  // В журнал пишем вместе с тревогой: пока сводная ждёт своего срока, строка не повторяется каждый проход.
  for (const p of told) if (p.due) await logSystemError(isPrivateCron(p.name) ? "investigation" : "cron", p.message);
  if (told.length > 0) {
    await prisma.cronHeartbeat.updateMany({ where: { name: { in: told.map((p) => p.name) } }, data: { alertedAt: new Date() } }).catch(() => {});
  }
  if (resolved > 0 && open.length === 0) {
    await resolveCriticalAlarm(CRON_SUMMARY_ALARM_TAG);
    await resolveCriticalAlarm(CRON_SUMMARY_NEW_ALARM_TAG);
  }
  return due.length;
}

/** Одна тревога на все сломанные задачи: сколько, какие (важные первыми) и где посмотреть остальные. */
async function raiseCronSummary(open: TickProblem[], own?: { tag: string; everyMs: number; title: string }): Promise<boolean> {
  const texts = open.map((p) => cronPlainText(p.name)).sort((a, b) => Number(b.important ?? false) - Number(a.important ?? false));
  const tail = " Все: Настройки, Система.";
  const named: string[] = [];
  for (const t of texts) {
    if (named.length === 4 || [...named, t.title].join(", ").length > 150) break;
    named.push(t.title);
  }
  const rest = open.length - named.length;
  const { alerted } = await raiseCriticalAlarm({
    tag: own?.tag ?? CRON_SUMMARY_ALARM_TAG,
    title: own?.title ?? `Не работают фоновые задачи: ${open.length}`,
    body: `${named.join(", ")}${rest > 0 ? ` и ещё ${rest}` : ""}.${tail}`,
    everyMs: own?.everyMs ?? SUMMARY_EVERY_MS,
  });
  return alerted;
}
