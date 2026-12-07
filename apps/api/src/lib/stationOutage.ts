import { prisma } from "../db.js";
import { loadAriCredentials, testAriConnection } from "./telephony/ariClient.js";
import { isWithinDushanbeWindow } from "./dushanbeTime.js";
import { isAlarmDayOff, type DaysOffCalendar } from "./alarmCalendar.js";
import { logSystemError } from "./systemError.js";
import { logSystemAudit } from "./audit.js";
import { describeError } from "./describeError.js";

/**
 * ПРОСТОЙ ТЕЛЕФОНИИ НЕ ДОЛЖЕН ВЫГЛЯДЕТЬ КАК ЛЕНЬ АГЕНТОВ (дыра 4.2 из
 * docs/karta-resheniy-i-dyr-09-09-2026.md, владелец 09.09.2026).
 *
 * Счётчик тишины («агент не пытался N рабочих дней», lib/clientWorkStalled.ts)
 * считает попытки по ДОКАЗАННЫМ следам, и главный след — звонок через АТС. Станция
 * лежит день: звонков нет ни у кого, попытки не отмечаются, и наутро владелец
 * получает тревогу СРАЗУ ПО ВСЕМ агентам, которые работали как обычно. Одна такая
 * рассылка стоит доверия ко всей системе контроля — а доверие здесь и есть продукт.
 *
 * ТРИ РЕШЕНИЯ, КОТОРЫЕ СТОИТ ЗНАТЬ.
 *
 * 1. ЗОНД, А НЕ ПРИЗНАК В ПАМЯТИ. `isStationConnected()` (lib/telephony/ariEvents.ts)
 *    знает про сокет ТОГО процесса, где живёт. Тревога считает задним числом и из
 *    другого процесса — ей нужна история, поэтому простои пишутся в таблицу.
 *
 * 2. НЕДОСТУПНА = ПРОСТОЙ, ЧЬЯ БЫ ВИНА НИ БЫЛА. Отказ зонда из-за сети контейнера —
 *    для CRM то же самое, что упавшая станция: звонки всё равно не записываются, и
 *    наказывать за них агента нельзя.
 *
 * 3. ЗАЧЁТ ТОЛЬКО В РАБОЧИЕ ЧАСЫ. Ночной простой не отнимает у агента ни одной
 *    возможности позвонить — зачесть его значило бы подарить полдня отсрочки всякому,
 *    включая того, кто правда забросил клиента. Воскресенье и так не идёт в счёт
 *    (календарь тревог), поэтому из зачёта оно тоже исключено.
 */

/** Шаг прохода по простою при подсчёте рабочих минут. 15 минут — это и точность
 *  порядка «четверть часа на сутки», и заведомо дешёвый цикл: простой измеряется
 *  часами, а не месяцами. */
const STEP_MS = 15 * 60 * 1000;

/** Предел прохода — защита от бесконечного цикла на испорченной строке
 *  (startedAt из далёкого прошлого). 60 суток заведомо больше любого реального простоя. */
const MAX_SPAN_MS = 60 * 24 * 3600_000;

export interface OutageWindow {
  startedAt: Date;
  endedAt: Date | null;
}

/**
 * ОДИН ОТКАЗ ЗОНДА — ЕЩЁ НЕ ПРОСТОЙ (07.12.2026).
 *
 * Разбор 25 окон StationOutage за 60 дней: 17 из 21 начались через 3–28 секунд
 * после того, как CRM начала качать свежую запись разговора (WAV 1,5–10,5 МБ) по
 * ТОМУ ЖЕ ssh-туннелю, по которому идут ARI/AMI. Туннель на полминуты-минуту
 * занят файлом, зонд ждёт пять секунд и получает таймаут — а станция при этом
 * жива. Каждое такое окно будило директора пушем (`logSystemError` на переходе)
 * и вычиталось из счётчиков тишины агентов как настоящий простой.
 *
 * Теперь окно открывается только после ДВУХ отказов подряд (два тика по пять
 * минут). Начало окна — момент ПЕРВОГО отказа: если станция правда легла, она
 * легла тогда, и поправка счётчиков тишины не теряет пять минут.
 *
 * Одиночный отказ не теряется: строка в журнале действий (STATION_PROBE_BLIP,
 * без пуша) и в консоли контейнера — по ним видно, как часто туннель «моргает».
 *
 * Состояние «был один отказ» живёт в памяти процесса (зонд крутится в одном
 * процессе, worker). Рестарт между двумя отказами съедает один тик: окно откроется
 * на тик позже. Это сознательная цена — ради неё не заводится ни колонка, ни
 * таблица, а ошибка в эту сторону (простой на пять минут короче) безопасна.
 */
export const STATION_OUTAGE_CONFIRM_FAILURES = 2;
let pendingFailure: { at: Date; error: string; count: number } | null = null;

/** Только для тестов: забыть одиночный отказ, оставшийся от прошлого теста. */
export function resetStationOutageProbeState(): void {
  pendingFailure = null;
}

/**
 * Зонд станции: один дешёвый GET /ari/asterisk/info.
 *
 * Открывает простой на втором отказе подряд (см. выше) и закрывает на первом
 * успехе. Идемпотентен: третий отказ подряд не заводит вторую строку, второй успех
 * подряд ничего не пишет.
 *
 * Никогда не бросает: это служебное измерение, и уронить крон-тик из-за него было бы
 * обменом ценного на служебное.
 */
export async function runStationOutageProbeTick(now: Date = new Date()): Promise<{ down: boolean; suspect?: boolean }> {
  let reachable: boolean;
  let error: string | null = null;
  try {
    const creds = await loadAriCredentials();
    if (!creds) {
      // Телефония не настроена вовсе — это не простой, а другой способ работы.
      // Открытый простой в таком случае закрываем: считать его дальше не по чему.
      pendingFailure = null;
      await closeOpenOutage(now);
      return { down: false };
    }
    const result = await testAriConnection(creds);
    reachable = result.ok;
    error = result.ok ? null : result.error ?? "неизвестный отказ";
  } catch (err) {
    reachable = false;
    error = describeError(err);
  }

  if (reachable) {
    pendingFailure = null;
    await closeOpenOutage(now);
    return { down: false };
  }

  const failure = error ?? "неизвестный отказ";
  const open = await prisma.stationOutage.findFirst({ where: { endedAt: null }, orderBy: { startedAt: "desc" } });
  if (open) {
    pendingFailure = null;
    // Текст отказа обновляем: в разборе важно, чем простой КОНЧИЛСЯ, а не чем начался.
    await prisma.stationOutage.update({ where: { id: open.id }, data: { lastError: failure } });
    return { down: true };
  }

  const streak = (pendingFailure?.count ?? 0) + 1;
  if (streak < STATION_OUTAGE_CONFIRM_FAILURES) {
    pendingFailure = { at: now, error: failure, count: streak };
    console.warn(`[станция] ${now.toISOString()} зонд не ответил (${failure}) — пока одиночный отказ, простой не открыт`);
    logSystemAudit("STATION_PROBE_BLIP", "StationOutage", null, { at: now.toISOString(), error: failure.slice(0, 500) });
    return { down: false, suspect: true };
  }

  const startedAt = pendingFailure?.at ?? now;
  pendingFailure = null;
  await prisma.stationOutage.create({ data: { startedAt, lastError: failure } });
  // В журнал — один раз, на переходе. Дедуп внутри logSystemError не даст
  // повторяться каждым тиком, но и заводить запись на каждом тике незачем.
  void logSystemError("telephony", `Станция недоступна: ${failure}`);
  return { down: true };
}

async function closeOpenOutage(at: Date): Promise<void> {
  await prisma.stationOutage.updateMany({ where: { endedAt: null }, data: { endedAt: at } });
}

/**
 * Простои, пересекающиеся с окном [from, to]. Незакрытый простой считается идущим
 * до `to` — станция может лежать прямо сейчас, и ждать её возвращения, чтобы
 * перестать обвинять агентов, поздно.
 */
export async function outagesBetween(from: Date, to: Date): Promise<OutageWindow[]> {
  if (to <= from) return [];
  const rows = await prisma.stationOutage.findMany({
    where: { startedAt: { lt: to }, OR: [{ endedAt: null }, { endedAt: { gt: from } }] },
    select: { startedAt: true, endedAt: true },
    orderBy: { startedAt: "asc" },
  });
  /**
   * НЕПОДТВЕРЖДЁННЫЙ ОТКАЗ — ТОЖЕ ПАУЗА, ПОКА ОН НЕ РАЗРЕШИЛСЯ (07.12.2026).
   *
   * Окно в базе теперь открывается на втором отказе подряд, то есть на пять минут
   * позже прежнего. Срок первого звонка (services/leads/firstCall.ts) за эти пять
   * минут мог бы истечь у агента, который жмёт «Позвонить» и видит «Нет связи» —
   * ровно случай 23.09.2026. Поэтому в процессе зонда (worker, там же крутятся
   * сроки) одиночный отказ считается идущим простоем, пока следующий тик его не
   * разрешит: подтвердился — окно уже в базе с тем же началом, прошёл — пропал и
   * отсюда. Цена ложной тревоги — не больше пяти минут отсрочки, только пока она идёт.
   */
  if (pendingFailure && pendingFailure.at < to && !rows.some((row) => row.endedAt === null)) {
    return [...rows, { startedAt: pendingFailure.at, endedAt: null }];
  }
  return rows;
}

/**
 * Сколько РАБОЧИХ миллисекунд окна [from, to] пришлось на простой станции.
 *
 * Чистая функция — простои передаются снаружи, в базу не ходит: её зовут и крон по
 * списку клиентов (один запрос на весь тик, а не по клиенту — то же правило, что у
 * money в propertyMatchFilter), и тесты.
 */
export function workingOutageMs(
  from: Date,
  to: Date,
  outages: readonly OutageWindow[],
  window: { start: string; end: string },
  /** Выходные (общие и агента) — те же, что у счётчика, к которому идёт поправка
   *  (11.10.2026). Не передан — выходных нет. */
  cal?: DaysOffCalendar
): number {
  if (to <= from || outages.length === 0) return 0;
  let total = 0;
  for (const outage of outages) {
    const start = outage.startedAt > from ? outage.startedAt : from;
    const end = (outage.endedAt ?? to) < to ? (outage.endedAt ?? to) : to;
    if (end <= start) continue;
    if (end.getTime() - start.getTime() > MAX_SPAN_MS) continue;
    for (let t = start.getTime(); t < end.getTime(); t += STEP_MS) {
      // Шаг засчитывается по СЕРЕДИНЕ: так граница рабочего дня не даёт ни лишней
      // четверти часа, ни потерянной, и результат не зависит от того, с какой
      // минуты простой начался.
      const mid = new Date(Math.min(t + STEP_MS / 2, end.getTime()));
      if (isAlarmDayOff(mid, cal)) continue;
      if (!isWithinDushanbeWindow(window.start, window.end, mid)) continue;
      total += Math.min(STEP_MS, end.getTime() - t);
    }
  }
  return total;
}

/**
 * Сколько миллисекунд окна [from, to] станция лежала — по часам, без рабочего окна.
 *
 * Для коротких сроков, которые тикают в реальном времени («первый звонок за 15
 * минут», firstCall.ts): 23.09.2026 станция лежала 11:57–13:06, агенты жали
 * «Позвонить» и получали «Нет связи», а срок шёл — и в 12:50 крон снял у двух
 * агентов клиентов «за то, что не позвонили». Срок обязан стоять, пока звонить
 * физически нельзя: к нему прибавляется ровно время простоя.
 *
 * Чистая функция — простои передаются снаружи (один запрос на тик).
 */
export function outageOverlapMs(from: Date, to: Date, outages: readonly OutageWindow[]): number {
  if (to <= from) return 0;
  let total = 0;
  for (const outage of outages) {
    const start = Math.max(outage.startedAt.getTime(), from.getTime());
    const end = Math.min((outage.endedAt ?? to).getTime(), to.getTime());
    if (end > start) total += end - start;
  }
  return total;
}

/** Рабочее окно из Настроек — одним запросом на тик, а не на клиента. */
export async function loadWorkWindow(): Promise<{ start: string; end: string }> {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: "singleton" },
      select: { workHoursStart: true, workHoursEnd: true },
    });
    return { start: settings?.workHoursStart ?? "09:30", end: settings?.workHoursEnd ?? "18:00" };
  } catch {
    return { start: "09:30", end: "18:00" };
  }
}
