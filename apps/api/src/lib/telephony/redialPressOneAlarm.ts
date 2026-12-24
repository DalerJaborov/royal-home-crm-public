import { normalizeRedialPressOneMode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { logSystemError } from "../systemError.js";

/**
 * ТРЕВОГА «СТАНЦИЯ НЕ СЛЫШИТ КНОПКУ 1» (ревью 24.12.2026, автодозвон «нажмите один», redialPressOne.ts).
 *
 * Если нажатие с мобильного не доходит до станции (DTMF транка), КАЖДЫЙ автодозвон кончается «агент не подтвердил»,
 * и клиентам не звонят вовсе — тихо. Признак: за сутки ни одного нажатия, а «не подтвердил» подряд уже
 * PRESS_ONE_ALARM_STREAK от двух и больше агентов (один агент может быть просто занят). В пробе с одним сотрудником
 * сравнивать не с кем: хватает PRESS_ONE_ALARM_STREAK_SOLO. Только журнал ошибок; сам рубильник не выключаем.
 *
 * Считаем по базе (Interaction.agentConfirmed), а не в памяти процесса: перезапуск CRM не обнуляет счёт.
 */
export const PRESS_ONE_ALARM_STREAK = 5;
export const PRESS_ONE_ALARM_STREAK_SOLO = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
export const PRESS_ONE_ALARM_DEDUP_KEY = "redial-press-one-no-dtmf";

export async function checkPressOneAlarm(now: Date = new Date()): Promise<boolean> {
  const recent = await prisma.interaction.findMany({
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
    select: { outboundRedialPressOne: true, outboundRedialPressOneAgentIds: true },
  });
  const soloPilot = normalizeRedialPressOneMode(s?.outboundRedialPressOne) === "pilot" && (s?.outboundRedialPressOneAgentIds.length ?? 0) === 1;
  const fire = soloPilot ? misses >= PRESS_ONE_ALARM_STREAK_SOLO : misses >= PRESS_ONE_ALARM_STREAK && agents >= 2;
  if (!fire) return false;
  await logSystemError(
    "telephony",
    `Кнопка 1 в автодозвоне: ${misses} звонков подряд агенты не нажали 1, за сутки ни одного нажатия. Похоже, станция не слышит кнопку с мобильного: проверьте настройку кнопок транка (ops/asterisk/README.md, «Кнопка 1 агенту») или выключите «Агент подтверждает автодозвон кнопкой 1». Пока так, клиентам автодозвон не звонит.`,
    { dedupKey: PRESS_ONE_ALARM_DEDUP_KEY }
  );
  return true;
}
