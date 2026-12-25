import { prisma } from "../../db.js";
import { raiseCriticalAlarm, resolveCriticalAlarm } from "../channelKeyAlarm.js";

/**
 * SOMON ОСТАНОВИЛСЯ: ВЛАДЕЛЕЦ УЗНАЁТ СРАЗУ (25.12.2026, №19).
 *
 * Источник Somon один на всех: минутный парсер заявок, сбор рынка и кнопка «показать номер». Отказ сайта (403) или
 * пять сбоев подряд останавливают его до решения человека, и это правильно: сам он остановку не снимает. Плохо было
 * другое: об остановке знал только журнал ошибок, а сторож тишины (silenceAlarm.ts) молчал при выключенных заявках.
 * Сбор объявлений стоял больше месяца, цены рынка на экране считались по старым данным, и никто не узнал.
 *
 * Одна срочная тревога на одну остановку: метка несёт её время, поэтому новая остановка звонит снова, а та же нет.
 * Забытая остановка напоминает о себе раз в неделю (подстраховка в тике market-somon-incremental).
 */
export const SOMON_STOP_ALARM_PREFIX = "somon-source-stopped:";
const REMIND_EVERY_MS = 7 * 24 * 60 * 60_000;
/** Настройки → Заявки → «Кому назначать клиентов», блок «Очередь Somon.tj» с кнопкой «Возобновить доступ к Somon». */
export const SOMON_SETTINGS_URL = "/settings?tab=leads&task=distribution";

/** Причина остановки словами. `status` 0: сайт не ответил вовсе. */
export function somonStopReason(status: number, failures: number): string {
  if (status === 403) return "сайт закрыл нам доступ (отказ 403)";
  if (failures >= 5) return `пять сбоев подряд (${status === 0 ? "сайт не отвечает" : status === 429 ? "сайт просит сбавить темп" : `ошибка сайта ${status}`})`;
  return "сайт попросил слишком долгую паузу";
}

/** Кому-то нужен этот источник: включён сбор рынка или заявки собственников. Иначе остановка никому не мешает. */
function sourceNeeded(leadsEnabled: boolean): boolean {
  return process.env.MARKET_CRAWL_ENABLED === "1" || leadsEnabled;
}

export async function loadSomonStop(): Promise<{ at: Date | null; reason: string } | null> {
  const s = await prisma.somonMonitor.findUnique({ where: { id: "singleton" }, select: { sourceStopped: true, sourceStoppedAt: true, sourceStopReason: true } });
  return s?.sourceStopped ? { at: s.sourceStoppedAt, reason: s.sourceStopReason ?? "сайт отказал или пять раз подряд не ответил" } : null;
}

/** Остановлен ли источник и когда остановку сняли: сторож фоновых задач не звонит о падениях до этой минуты. */
export async function loadSomonStopState(): Promise<{ stopped: boolean; resumedAt: Date | null } | null> {
  const s = await prisma.somonMonitor.findUnique({ where: { id: "singleton" }, select: { sourceStopped: true, sourceResumedAt: true } });
  return s ? { stopped: s.sourceStopped, resumedAt: s.sourceResumedAt } : null;
}

/** Источник остановлен и нужен: тревога стоит в очереди (или уже стояла). Никогда не бросает. */
export async function alarmSomonStopped(now: Date = new Date()): Promise<void> {
  try {
    const state = await prisma.somonMonitor.findUnique({ where: { id: "singleton" }, select: { enabled: true, sourceStopped: true } });
    const stop = state?.sourceStopped ? await loadSomonStop() : null;
    if (!state || !stop || !sourceNeeded(state.enabled)) return;
    const lost = process.env.MARKET_CRAWL_ENABLED === "1" ? "Новые объявления не собираются, цены рынка устаревают." : "Заявки собственников не приходят.";
    await raiseCriticalAlarm({
      tag: `${SOMON_STOP_ALARM_PREFIX}${stop.at?.toISOString() ?? "unknown"}`,
      title: "Сбор объявлений Somon остановился",
      body: `${stop.reason[0].toUpperCase()}${stop.reason.slice(1)}. ${lost} Возобновить: Настройки, «Кому назначать клиентов», «Очередь Somon.tj».`,
      url: SOMON_SETTINGS_URL,
      everyMs: REMIND_EVERY_MS,
      now,
    });
  } catch (err) {
    console.error("[somon] тревога об остановке источника не поставлена:", err instanceof Error ? err.message : String(err));
  }
}

/** Человек снял остановку: её тревога закрывается молча. */
export async function resolveSomonStop(stoppedAt: Date | null): Promise<void> {
  await resolveCriticalAlarm(`${SOMON_STOP_ALARM_PREFIX}${stoppedAt?.toISOString() ?? "unknown"}`);
}
