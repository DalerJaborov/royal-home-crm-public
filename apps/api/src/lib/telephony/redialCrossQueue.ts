import { prisma } from "../../db.js";
import { hasSearchableTail, phoneTail } from "../clientPhones.js";

/**
 * ДВЕ ОЧЕРЕДИ ПОВТОРНЫХ ЗВОНКОВ НЕ ЗВОНЯТ ОДНОМУ КЛИЕНТУ (17.12.2026, находка 5 ревью). Автоперезвон пропущенным
 * (missedCallRedial.ts, звонит дежурный) и автодозвон агента (outboundRedial.ts, звонит агент клиента) смотрят
 * сюда перед набором. Порядок старшинства: клиент звонил нам сам, значит первой звонит очередь пропущенных, а
 * автодозвон агента ждёт её конца. Пропущенные со своей стороны не набирают, пока у клиента идёт или только что
 * прошёл звонок автодозвона. Только чтение базы, без телефонии: лист для обоих тиков.
 */

/** Звонок автодозвона агента был совсем недавно или ещё идёт: столько не звоним клиенту второй очередью. */
export const CROSS_QUEUE_QUIET_MS = 15 * 60 * 1000;

function phoneMatch(phone: string | null | undefined): { phone: { endsWith: string } } | null {
  return phone && hasSearchableTail(phone) ? { phone: { endsWith: phoneTail(phone) } } : null;
}

/** У клиента (по карточке или номеру) живая строка очереди пропущенных: автодозвону агента подождать. */
export async function missedRedialPendingFor(clientId: string, phone: string | null | undefined): Promise<boolean> {
  const byPhone = phoneMatch(phone);
  const n = await prisma.missedCallRedial.count({
    where: { status: "pending", OR: [{ clientId }, ...(byPhone ? [byPhone] : [])] },
  });
  return n > 0;
}

/** Автодозвон агента звонил этому клиенту за последние CROSS_QUEUE_QUIET_MS (или звонок ещё идёт): пропущенным подождать. */
export async function outboundRedialRecentlyDialed(clientId: string | null, phone: string | null | undefined, now: Date = new Date()): Promise<boolean> {
  const byPhone = phoneMatch(phone);
  const who = [...(clientId ? [{ clientId }] : []), ...(byPhone ? [byPhone] : [])];
  if (who.length === 0) return false;
  const n = await prisma.outboundRedial.count({
    where: {
      OR: who,
      lastAttemptAt: { gte: new Date(now.getTime() - CROSS_QUEUE_QUIET_MS) },
    },
  });
  return n > 0;
}
