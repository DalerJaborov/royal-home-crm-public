import { normalizeRedialPressOneMode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { logSystemError } from "../systemError.js";

/**
 * ТРЕВОГА «СТАНЦИЯ НЕ СЛЫШИТ КНОПКУ 1» (ревью 24.12.2026, автодозвон «нажмите один», redialPressOne.ts).
 *
 * Если нажатие с мобильного не доходит до станции (DTMF транка), КАЖДЫЙ автодозвон кончается «агент не подтвердил»,
 * и клиентам не звонят вовсе — тихо. Признак: за сутки ни одного нажатия, а «не подтвердил» подряд уже
 * PRESS_ONE_ALARM_STREAK у двух и больше агентов. Звонили одному — он может быть просто занят: в пробе хватает
 * PRESS_ONE_ALARM_STREAK_SOLO (сравнивать не с кем), в режиме «у всех» ждём PRESS_ONE_ALARM_STREAK_ONE_AGENT.
 * Только журнал ошибок; сам рубильник не выключаем.
 *
 * Считаем по базе (Interaction.agentConfirmed), а не в памяти процесса: перезапуск CRM не обнуляет счёт.
 */
export const PRESS_ONE_ALARM_STREAK = 5;
export const PRESS_ONE_ALARM_STREAK_SOLO = 3;
export const PRESS_ONE_ALARM_STREAK_ONE_AGENT = 8;
const DAY_MS = 24 * 60 * 60 * 1000;
export const PRESS_ONE_ALARM_DEDUP_KEY = "redial-press-one-no-dtmf";

export async function checkPressOneAlarm(now: Date = new Date()): Promise<boolean> {
  const recent = await prisma.interaction.findMany({
    // auto-match-history: только звонки автодозвона (agentConfirmed задан), не история клиента.
    where: { agentConfirmed: { not: null }, createdAt: { gte: new Date(now.getTime() - DAY_MS) } },
    orderBy: { createdAt: "desc" },
    select: { agentConfirmed: true, agentId: true },
    take: 50,
  });
  if (recent.some((r) => r.agentConfirmed === true)) return false;
  const misses = recent.length;
  const agents = new Set(recent.map((r) => r.agentId)).size;
  const s = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { outboundRedialPressOne: true },
  });
  // Один агент — это «звонили одному», а не «в пробе записан один»: в пробе из двоих звонки могли идти только одному.
  const pilot = normalizeRedialPressOneMode(s?.outboundRedialPressOne) === "pilot";
  const need = agents >= 2 ? PRESS_ONE_ALARM_STREAK : pilot ? PRESS_ONE_ALARM_STREAK_SOLO : PRESS_ONE_ALARM_STREAK_ONE_AGENT;
  const fire = misses >= need;
  if (!fire) return false;
  await logSystemError(
    "telephony",
    `Кнопка 1 в автодозвоне: ${misses} звонков подряд агенты не нажали 1, за сутки ни одного нажатия. Похоже, станция не слышит кнопку с мобильного: проверьте настройку кнопок транка (ops/asterisk/README.md, «Кнопка 1 агенту») или выключите «Агент подтверждает автодозвон кнопкой 1». Пока так, клиентам автодозвон не звонит.`,
    { dedupKey: PRESS_ONE_ALARM_DEDUP_KEY }
  );
  return true;
}
