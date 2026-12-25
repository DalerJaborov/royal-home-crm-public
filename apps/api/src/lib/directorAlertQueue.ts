import { isPrivateNotification, investigationRecipients } from "./investigationNotifications.js";
import {
  isPushKind,
  notificationLevelOf,
  type NotificationLevel,
  type PermissionId,
  type Role,
} from "@royal-home/shared";
import { prisma } from "../db.js";
import { sendDevicePushToAgents, sendPushToAgents } from "../push.js";
import { createNotifications } from "./notifications.js";
import { isQuietHour, quietDecision, quietHoursDisabledByEnv, quietHoursEndAfter } from "./pushQuietHours.js";
import { isWithinAlarmHours, isWithinWorkingHours } from "./workingHours.js";
import { findAgentsWithPermission } from "./recipients.js";
import { logSystemError } from "./systemError.js";

/**
 * ОЧЕРЕДЬ АЛАРМОВ РУКОВОДСТВУ (владелец 07.09.2026) — см. doc-comment у модели
 * PendingDirectorAlert в schema.prisma за полным объяснением, зачем это вообще
 * понадобилось (аудит нашёл больше 20 мест, слающих пуш директору/руководству
 * напрямую, в любой час).
 *
 * ИСПОЛЬЗОВАНИЕ: там, где раньше стояло что-то вроде
 *   await createNotifications(recipients, payload);
 *   void sendPushToAgents(recipients, payload);
 * теперь:
 *   await enqueueDirectorAlert({ ...payload, recipientPermission: "clients.assign" });
 * Само событие (клик агента, крон-тик, звонок) остаётся мгновенным и ничего
 * не ждёт — enqueueDirectorAlert только пишет строку в БД. Доставка происходит
 * позже, отдельным сборщиком flushDirectorAlertQueue.
 */

interface EnqueueParams {
  title: string;
  body: string;
  url?: string | null;
  kind?: string;
  /** Важность (владелец 09.09.2026). Не задана — выводится из kind при доставке.
   *  Задавать явно нужно только там, где умолчание врёт: «агент бросил клиента» и
   *  еженедельная сводка о дублях не одного веса, хотя kind у них один. */
  level?: NotificationLevel;
  tag?: string | null;
  /** Ровно один из этих двух: право (findAgentsWithPermission) или роли (Agent.role). */
  recipientPermission?: PermissionId;
  recipientRoles?: Role[];
  /** Лично этим сотрудникам; право/роли выше — запасной круг, если никто из них уже не действует. */
  recipientAgentIds?: string[];
  /** Не слать этому агенту, даже если он входит в право/роли выше (например,
   *  директор не должен получить дубль о своём же новом устройстве). */
  excludeAgentId?: string;
  /**
   * СРОЧНОСТЬ ДОСТАВКИ (14.11.2026, аудит скрытых механизмов №1) — не то же, что
   * `level`. `level` решает, в каком разделе колокольчика лежит запись; `severity`
   * решает, КОГДА звонит телефон.
   *
   *   "critical" — пуш сразу, мимо часов алармов: ключ канала умер, щит остановил
   *                бота, бот молчит, кончились минуты робота, сообщение на
   *                автоответчике. Через час такая тревога бесполезна.
   *   "info"     — по умолчанию: пуш ждёт часов алармов (Settings.alarmHoursStart/End).
   *
   * Колокольчик пишется сразу в ОБОИХ случаях. Ночные тихие часы пушей
   * (lib/pushQuietHours.ts) действуют и на срочные: ночью — только колокольчик,
   * звонок в начале утра (правило владельца 12.09 «ночью пуши запрещены всем»).
   *
   * Почему не выводится из `level: "CRITICAL"`: тем же уровнем помечены антифрод и
   * сторож номеров в переписке, которые владелец 07.09 сам отправил в окно.
   * Срочность — отдельное решение, и место ему — в вызывающем коде; список срочных
   * сторожит tests/director-alert-urgent.test.ts.
   */
  severity?: DirectorAlertSeverity;
  /**
   * Звонить и в тихие часы ночью (владелец 10.12.2026). Только для «бот перестал
   * отвечать всем клиентам» (lib/customerAgentRevisionAlert.ts, lib/botSilenceWatch.ts):
   * список сторожит tests/director-alert-urgent.test.ts. Подразумевает "critical".
   */
  realtime?: boolean;
}

export type DirectorAlertSeverity = "critical" | "info";

/** true — строка в очереди; false — не встала (ошибка уже в журнале). */
export async function enqueueDirectorAlert(
  params: EnqueueParams,
  /** Своя транзакция вызывающего (например, под замком дедупа, lib/channelKeyAlarm.ts). */
  db: Pick<typeof prisma, "pendingDirectorAlert"> = prisma
): Promise<boolean> {
  try {
    await db.pendingDirectorAlert.create({
      data: {
        title: params.title,
        body: params.body,
        url: params.url ?? null,
        kind: params.kind ?? null,
        level: params.level ?? null,
        tag: params.tag ?? null,
        recipientPermission: params.recipientPermission ?? null,
        recipientRoles: params.recipientRoles ?? [],
        recipientAgentIds: params.recipientAgentIds ?? [],
        excludeAgentId: params.excludeAgentId ?? null,
        urgent: params.severity === "critical" || params.realtime === true,
        realtime: params.realtime === true,
      },
    });
    return true;
  } catch (err) {
    console.error("[directorAlertQueue] не удалось поставить аларм в очередь:", err);
    // И в журнал ошибок (07.10.2026): аларм руководству, который не встал в очередь,
    // раньше исчезал только строкой в консоли — самого сигнала о потере не было.
    void logSystemError(
      "api",
      `Не удалось поставить аларм руководству в очередь («${params.title}»): ${err instanceof Error ? err.message : String(err)}`,
      { dedupKey: `director-alert-enqueue-failed:${params.tag ?? params.title}` }
    );
    return false;
  }
}

/**
 * Сколько строка может пролежать в очереди, постоянно падая при доставке, прежде чем
 * её закроют как проваленную. Короткий сбой (БД, поиск получателей) должен переждаться и
 * доставиться на следующем проходе (CHANNEL-NEW-03), но по-настоящему битая строка
 * (например неожиданное значение в recipientRoles) не должна копиться вечно.
 */
const FAILED_ROW_GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** Запасные получатели алармов, когда у права/ролей не осталось никого. */
const FALLBACK_ROLES: Role[] = ["DIRECTOR", "ADMIN"];
const FALLBACK_CACHE_KEY = "fallback:director-admin";

/**
 * ДОСТАВКА СРОЧНОЙ ТРЕВОГИ ДОВОДИТСЯ ДО КОНЦА (25.12.2026, аудит CRM часть 5, №3).
 *
 * Раньше пуш уходил без ожидания итога (`void … .catch`), а строка тут же закрывалась `sentAt`: ноль доставленных
 * устройств (сервис пушей лёг, подписки умерли, ключ не настроен) выглядел как «отправлено», и тревогу никто не
 * получал. Теперь строку закрывает только доставка (директору, если он среди получателей; иначе любому). Ноль = повтор
 * с растущей паузой; после трёх неудач тот же текст идёт в Telegram дверью сотрудников (telegram/alarmTelegram.ts).
 * Не вышло и там: запись в журнал ошибок и строка в «Состоянии функций», а повторы идут ещё сутки.
 *
 * Дубля человеку нет: доставленная строка закрыта и больше не звонит; повтор после неудачи шлёт только устройство
 * (колокольчик уже записан); захват строки до отправки не даёт двум проходам послать её вместе; старая неотправленная
 * тревога с той же меткой уступает более новой.
 */
const TELEGRAM_AFTER_ATTEMPTS = 3;
/** Пауза перед повтором: 1, 2, 4, 8… минут, не больше часа. */
export function alertRetryDelayMs(attempts: number): number {
  return Math.min(2 ** Math.max(0, attempts - 1), 60) * 60_000;
}
/** На столько строка занята одним проходом: дольше самой долгой отправки (пуш 10 с, Telegram 20 с). */
const DELIVERY_CLAIM_MS = 2 * 60_000;
/** Бюджет срочных отправок за проход: тик раз в минуту не должен упираться в свой предел. Остаток берёт следующий. */
const DELIVERY_BUDGET_MS = 45_000;

type QueueRow = NonNullable<Awaited<ReturnType<typeof prisma.pendingDirectorAlert.findFirst>>>;

/** Есть более новая срочная тревога с той же меткой тем же людям: старый текст уже неверен. */
async function supersededByNewer(item: QueueRow): Promise<boolean> {
  if (!item.tag || (item.pushAttempts === 0 && !item.nextPushAt)) return false;
  const newer = await prisma.pendingDirectorAlert.findFirst({
    where: {
      tag: item.tag, urgent: true, createdAt: { gt: item.createdAt },
      recipientPermission: item.recipientPermission,
      recipientRoles: { equals: item.recipientRoles },
      recipientAgentIds: { equals: item.recipientAgentIds },
    },
    select: { id: true },
  });
  return newer !== null;
}

/**
 * Запасной канал приходит снаружи (cron.ts передаёт telegram/alarmTelegram.ts::sendAlarmTelegram): сама очередь его не
 * импортирует, потому что дверь Telegram пишет тревоги в эту же очередь, и вышел бы круг импортов.
 */
export type AlarmTelegramSender = (input: { agentIds: string[]; title: string; body: string; silent: boolean; dedupKey?: string }) => Promise<{ delivered: string[] }>;

/** Telegram по тревоге, которую пуш не доставил. Возвращает тех, у кого она теперь точно есть. */
async function deliverByTelegram(item: QueueRow, recipients: string[], sendTelegram: AlarmTelegramSender): Promise<string[]> {
  try {
    // Сторож «бот замолчал» шлёт в Telegram сам, тем же заголовком и без ключа повода: второй раз тот же текст не нужен.
    // Записи с ключом сюда не годятся: у тревог о разных задачах заголовок один, и вторая сочла бы себя доставленной.
    const own = await prisma.staffNotice.findMany({
      where: { agentId: { in: recipients }, kind: "oversight", dedupKey: null, subject: item.title, messageId: { not: null }, createdAt: { gte: new Date(item.createdAt.getTime() - 60_000) } },
      select: { agentId: true, messageId: true },
    });
    // Номер 0: Telegram тогда не ответил. Второй раз не шлём, но и доставкой не считаем.
    const had = own.filter((n) => n.messageId).map((n) => n.agentId);
    const rest = recipients.filter((id) => !own.some((n) => n.agentId === id));
    if (rest.length === 0) return had;
    const result = await sendTelegram({ agentIds: rest, title: item.title, body: item.body, silent: false, dedupKey: `director-alert:${item.id}` });
    return [...had, ...result.delivered];
  } catch (err) {
    console.error("[directorAlertQueue] telegram:", err);
    return [];
  }
}

/** Срочная строка: дойти до человека или честно остаться в очереди. true: дошла. */
async function deliverUrgent(item: QueueRow, recipients: string[], push: (agentId: string) => Promise<number>, now: Date, sendTelegram: AlarmTelegramSender | null): Promise<boolean> {
  // Захват: пока эта отправка идёт, второй проход (или второй процесс) строку не возьмёт.
  const claimed = await prisma.pendingDirectorAlert.updateMany({
    where: { id: item.id, sentAt: null, nextPushAt: item.nextPushAt },
    data: { nextPushAt: new Date(now.getTime() + DELIVERY_CLAIM_MS), feedAt: item.feedAt ?? now },
  });
  if (claimed.count === 0) return false;
  /**
   * КОМУ ДОШЛО (25.12.2026, ревью). Раньше хватало любого устройства: пуш принял телефон администратора, и тревога
   * закрывалась, а директор её не видел. Есть среди получателей действующий директор: ждём доставки ему. Кому уже
   * дошло, тех повтор не трогает.
   */
  const delivered = new Set(item.deliveredAgentIds);
  const waiting = () => recipients.filter((id) => !delivered.has(id));
  const directors = (await prisma.agent.findMany({ where: { id: { in: recipients }, role: "DIRECTOR", isActive: true }, select: { id: true } })).map((a) => a.id);
  const done = () => (directors.length > 0 ? directors : recipients).some((id) => delivered.has(id));
  const close = (deliveredVia: string) =>
    prisma.pendingDirectorAlert.update({ where: { id: item.id }, data: { sentAt: now, deliveredVia, deliveredAgentIds: [...delivered] } });

  await Promise.all(
    waiting().map(async (id) => {
      const devices = await push(id).catch((err) => {
        console.error("[directorAlertQueue] push:", err);
        return 0;
      });
      if (devices > 0) delivered.add(id);
    })
  );
  if (done()) {
    await close("push");
    return true;
  }
  const attempts = item.pushAttempts + 1;
  if (attempts >= TELEGRAM_AFTER_ATTEMPTS && sendTelegram) {
    for (const id of await deliverByTelegram(item, waiting(), sendTelegram)) delivered.add(id);
    if (done()) {
      await close("telegram");
      return true;
    }
  }
  if (attempts >= TELEGRAM_AFTER_ATTEMPTS) {
    await logSystemError(
      "api",
      `Срочная тревога «${item.title}» не дошла${directors.length > 0 && delivered.size > 0 ? " до директора" : ""}: пуш не принят ни одним устройством (${attempts} раз), Telegram не привязан или не ответил. Откройте CRM на телефоне и включите уведомления или привяжите Telegram.`,
      { dedupKey: "director-alert-undelivered" }
    );
  }
  const giveUp = now.getTime() - item.createdAt.getTime() > FAILED_ROW_GIVE_UP_MS;
  await prisma.pendingDirectorAlert.update({
    where: { id: item.id },
    data: {
      pushAttempts: attempts,
      deliveredAgentIds: [...delivered],
      nextPushAt: new Date(now.getTime() + alertRetryDelayMs(attempts)),
      ...(giveUp ? { sentAt: now, deliveredVia: "none" } : {}),
    },
  });
  return false;
}

/**
 * СБОРЩИК. Два шага на каждую строку (14.11.2026, аудит скрытых механизмов №1):
 *
 *   1. КОЛОКОЛЬЧИК — сразу, в любой час (`feedAt`). Раньше и запись в ленту ждала
 *      часов алармов: тревога в 15:00 появлялась у директора назавтра в 09:50 —
 *      115 из 415 тревог за 30 дней опоздали больше чем на 12 часов.
 *   2. ЗВОНОК ТЕЛЕФОНА (`sentAt`) — срочная (`urgent`) сразу, остальные только в
 *      часы алармов (Settings.alarmHoursStart/End): накопленное «к сведению»
 *      уходит одной пачкой, как только окно откроется. Срочная закрывается только
 *      доставкой (deliverUrgent выше); ночью она ждёт 08:00 здесь же, в очереди.
 *
 * Получателей ищем СЕЙЧАС, а не берём снапшот из момента постановки в очередь —
 * состав правообладателей/директоров мог измениться за время ожидания.
 * Возвращает число строк, по которым ушёл пуш.
 */
export async function flushDirectorAlertQueue(now: Date = new Date(), sendTelegram: AlarmTelegramSender | null = null): Promise<number> {
  const inWindow = await isWithinAlarmHours(now);

  const pending = await prisma.pendingDirectorAlert.findMany({
    // Вне окна — только то, что ещё есть сделать: срочный пуш или запись в колокольчик.
    // Срочная, ждущая повтора или утра, до своего срока не выбирается и мест в выборке не занимает.
    where: {
      sentAt: null,
      OR: [{ feedAt: null }, { urgent: true, OR: [{ nextPushAt: null }, { nextPushAt: { lte: now } }] }, ...(inWindow ? [{ urgent: false }] : [])],
    },
    orderBy: [{ urgent: "desc" }, { createdAt: "asc" }],
    take: 200,
  });
  if (pending.length === 0) return 0;

  // Кэш «право/роли → список агентов» на этот проход очереди: десятки строк в
  // очереди почти всегда бьют по одной и той же горстке прав — не спрашивать
  // БД по кругу на каждую строку. Исключение (excludeAgentId) применяется
  // ПОСЛЕ кэша — своё для каждой строки, в общий список получателей не входит.
  const recipientCache = new Map<string, string[]>();
  async function resolveRecipients(item: {
    title: string;
    tag?: string | null;
    body?: string | null;
    recipientPermission: string | null;
    recipientRoles: string[];
    recipientAgentIds?: string[];
    excludeAgentId: string | null;
  }): Promise<{ resolved: string[]; filtered: string[]; fallback: boolean }> {
    // ЛИЧНЫЕ ПОЛУЧАТЕЛИ (16.12.2026): кто из них ещё действует — тем и только тем.
    if (item.recipientAgentIds?.length) {
      const personal = (await prisma.agent.findMany({ where: { id: { in: item.recipientAgentIds }, isActive: true }, select: { id: true } })).map(a => a.id);
      if (personal.length) return { resolved: personal, filtered: item.excludeAgentId ? personal.filter(id => id !== item.excludeAgentId) : personal, fallback: false };
    }
    if (await isPrivateNotification(item)) {
      const resolved = await investigationRecipients();
      return { resolved, filtered: item.excludeAgentId ? resolved.filter((id) => id !== item.excludeAgentId) : resolved, fallback: false };
    }
    const cacheKey = item.recipientPermission ? `perm:${item.recipientPermission}` : `roles:${item.recipientRoles.slice().sort().join(",")}`;
    let resolved = recipientCache.get(cacheKey);
    if (!resolved) {
      resolved = item.recipientPermission
        ? await findAgentsWithPermission(item.recipientPermission as PermissionId)
        : (
            await prisma.agent.findMany({
              where: { role: { in: item.recipientRoles as Role[] }, isActive: true },
              select: { id: true },
            })
          ).map((a) => a.id);
      recipientCache.set(cacheKey, resolved);
    }
    let fallback = false;
    // НИКОМУ НЕ УШЛО — НЕ «ДОСТАВЛЕНО» (07.10.2026, класс «тихая потеря»). Раньше
    // строка без получателей помечалась отправленной «в никуда»: право отозвали
    // у всех или роль опустела — и аларм исчезал без следа. Теперь запасные
    // получатели — директор и администратор, а если нет и их, строка остаётся
    // в очереди (см. ниже), а в журнале ошибок появляется запись.
    if (resolved.length === 0) {
      let fallbackIds = recipientCache.get(FALLBACK_CACHE_KEY);
      if (!fallbackIds) {
        fallbackIds = (
          await prisma.agent.findMany({ where: { role: { in: [...FALLBACK_ROLES] }, isActive: true }, select: { id: true } })
        ).map((a) => a.id);
        recipientCache.set(FALLBACK_CACHE_KEY, fallbackIds);
      }
      void logSystemError(
        "api",
        `Аларм «${item.title}»: ${
          item.recipientPermission ? `у права ${item.recipientPermission}` : `у ролей ${item.recipientRoles.join(", ") || "—"}`
        } нет ни одного получателя${fallbackIds.length > 0 ? " — отправлено директору и администратору" : ", запасных получателей тоже нет"}`,
        { dedupKey: `director-alert-no-recipients:${item.recipientPermission ?? item.recipientRoles.join(",")}` }
      );
      resolved = fallbackIds;
      fallback = true;
    }
    return {
      resolved,
      filtered: item.excludeAgentId ? resolved.filter((id) => id !== item.excludeAgentId) : resolved,
      fallback,
    };
  }

  // Ночь (lib/pushQuietHours.ts): срочная не звонит и ждёт 08:00 в этой же очереди, а не отдельным заданием: иначе итог
  // утреннего звонка никто бы не проверил. Часы раздачи спрашиваем у базы только ночью, как и транспорт.
  const workdayOpen = !quietHoursDisabledByEnv() && isQuietHour(now) ? await isWithinWorkingHours(now) : false;
  const startedAt = Date.now();
  let sent = 0;
  for (const item of pending) {
    try {
      if (item.urgent && item.feedAt && Date.now() - startedAt > DELIVERY_BUDGET_MS) continue;
      if (item.urgent && (await supersededByNewer(item))) {
        await prisma.pendingDirectorAlert.update({ where: { id: item.id }, data: { sentAt: now, deliveredVia: "superseded" } });
        continue;
      }
      const { resolved, filtered: recipients } = await resolveRecipients(item);
      if (resolved.length === 0) {
        // Получателей нет совсем (даже запасных) — оставляем в очереди до появления
        // получателя, но не дольше FAILED_ROW_GIVE_UP_MS, иначе строки копились бы
        // и забивали выборку в 200 штук.
        if (now.getTime() - item.createdAt.getTime() > FAILED_ROW_GIVE_UP_MS) {
          await prisma.pendingDirectorAlert.update({ where: { id: item.id }, data: { sentAt: now, ...(item.urgent ? { deliveredVia: "none" } : {}) } });
        }
        continue;
      }
      let pushNow = item.urgent ? !item.nextPushAt || item.nextPushAt.getTime() <= now.getTime() : inWindow;
      let holdUntil: Date | null = null;
      if (recipients.length > 0) {
        // Лента (Notification.kind) принимает любую строку — исторически сюда
        // писали и то, что вообще не push-уведомление, а только запись в ленте
        // (например "finance" в lib/financeAutomation.ts). PushPayload.kind —
        // строгий PushKind (влияет на иконку и на личные настройки «отключить
        // этот вид» в приложении), поэтому для самого push подставляем
        // безопасный запасной вариант "oversight", если пришло что-то чужое —
        // это семейство алармов и так «контроль руководителя» по смыслу.
        const pushKind = isPushKind(item.kind) ? item.kind : "oversight";
        // ВАЖНО: sendPushToAgents САМА пишет в ленту тем же payload (см.
        // push.ts:212-221, void createNotifications внутри, ровно тот же приём,
        // что и у остальных алармов CRM: явный await ниже — чтобы тесты видели
        // Notification сразу, а вызов sendPushToAgents всё равно допишет её
        // же строку вторым проходом). БЕЗ TAG это было бы не «лишний count»,
        // а ДВЕ РАЗНЫЕ СТРОКИ (без tag createNotifications всегда вставляет
        // новую, upsertByTag не при делах) — часть исторических вызовов,
        // например lib/financeAutomation.ts, tag никогда не задавала. Поэтому
        // здесь ГАРАНТИРУЕМ tag сами (id строки очереди, если вызывающий код
        // свой не передал) — тогда оба прохода бьют в один и тот же
        // (agentId, tag) и upsertByTag схлопывает их в одну строку.
        const tag = item.tag ?? `director-alert-${item.id}`;
        if (!item.feedAt) {
          await createNotifications(recipients, {
            kind: item.kind ?? "oversight",
            // Уровень пролежал в очереди вместе с алармом: разбор ночного
            // накопления не имеет права понизить срочность до умолчания.
            level: notificationLevelOf(item.kind, item.level),
            title: item.title,
            body: item.body,
            url: item.url,
            tag,
          });
        }
        if (pushNow) {
          const payload = {
            kind: pushKind,
            // Тот же уровень и в проходе ленты, который делает сам sendPushToAgents.
            level: notificationLevelOf(item.kind, item.level),
            title: item.title,
            body: item.body,
            url: item.url ?? undefined,
            tag,
            ...(item.realtime ? { realtime: true } : {}),
          };
          // Колокольчик записан в ЭТОТ проход — прежний путь (лента + пуш одним вызовом).
          // Записан раньше, вне окна, — только звонок: иначе прочитанная вечером строка
          // утром снова стала бы непрочитанной с «повтором» (см. sendDevicePushToAgents).
          const push = (to: string[]) => (item.feedAt ? sendDevicePushToAgents(to, payload) : sendPushToAgents(to, payload));
          const quiet = item.urgent ? quietDecision(payload, now, workdayOpen) : "send";
          if (item.urgent && quiet === "send") {
            if (await deliverUrgent(item, recipients, (id) => push([id]), now, sendTelegram)) sent++;
            continue; // строку уже закрыл или отложил deliverUrgent
          }
          if (quiet === "drop") {
            // К утру теряет смысл: остаётся колокольчик (то же решение, что у транспорта).
            await prisma.pendingDirectorAlert.update({ where: { id: item.id }, data: { feedAt: item.feedAt ?? now, sentAt: now, deliveredVia: "bell" } });
            continue;
          }
          if (quiet === "defer") {
            pushNow = false;
            holdUntil = quietHoursEndAfter(now);
          } else {
            // «К сведению»: один звонок без повторов. Строку закрываем ДО отправки: проход, наложившийся на
            // зависший (overlapSafe в cron.ts), второй раз её не пошлёт.
            const own = await prisma.pendingDirectorAlert.updateMany({ where: { id: item.id, sentAt: null }, data: { feedAt: item.feedAt ?? now, sentAt: now } });
            if (own.count > 0) {
              void push(recipients).catch((err) => console.error("[directorAlertQueue] push:", err));
              sent++;
            }
            continue;
          }
        }
      }
      // Колокольчик записан (или писать некому, кроме исключённого) — второй раз не пишем.
      // Пуш ждёт окна — строка остаётся в очереди с sentAt: null.
      await prisma.pendingDirectorAlert.update({
        where: { id: item.id },
        data: pushNow ? { feedAt: item.feedAt ?? now, sentAt: now } : { feedAt: item.feedAt ?? now, ...(holdUntil ? { nextPushAt: holdUntil } : {}) },
      });
    } catch (err) {
      console.error("[directorAlertQueue] доставка строки очереди:", err);
      // Свежую строку оставляем в очереди: временный отказ БД не должен молча терять
      // аларм (аудит Codex 04.10, CHANNEL-NEW-03; следующие проходы читают только
      // sentAt: null). Закрываем, только когда она падает уже сутки, — иначе одна
      // поломанная запись (например неожиданное значение в recipientRoles)
      // блокировала бы себя же на каждом проходе очереди навсегда, засоряя журнал.
      if (now.getTime() - item.createdAt.getTime() > FAILED_ROW_GIVE_UP_MS) {
        await prisma.pendingDirectorAlert.update({ where: { id: item.id }, data: { sentAt: now, ...(item.urgent ? { deliveredVia: "none" } : {}) } }).catch(() => {});
      }
    }
  }
  return sent;
}
