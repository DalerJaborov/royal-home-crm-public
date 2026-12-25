import { formatPropertyCode } from "@royal-home/shared";
import type { TxClient } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";

/**
 * КЛИЕНТ С ДЕНЬГАМИ НАВСЕГДА НЕ УДАЛЯЕТСЯ (25.12.2026).
 *
 * Стирание карточки стирает и её отменённые сделки. А «отменённая» бывает и аннулированной: по ней уже были
 * комиссия, выплата агенту, договор, расписка. Вместе с карточкой пропадали и доказательства, и долг агента.
 *
 * Держит карточку сделка, у которой есть хоть одно из: закрытие, аннулирование, цена продажи, доли, выплата,
 * договор или расписка. Просто отменённая (переговоры ничем не кончились) не мешает: комиссию у неё CRM
 * проставляет сама по проценту, это ещё не деньги.
 */
export const DEAL_KEEPS_CLIENT_WHERE = {
  OR: [
    { closedAt: { not: null } },
    { annulledAt: { not: null } },
    { soldPrice: { not: null } },
    { commissionRealtorAmount: { not: null } },
    { commissionCompanyAmount: { not: null } },
    { realtorPayoutAt: { not: null } },
    { realtorPayoutAmount: { not: null } },
    { documents: { some: { kind: { in: ["CONTRACT", "RECEIPT"] } } } },
  ],
} satisfies Prisma.DealWhereInput;

export class ClientPurgeBlockedError extends Error {}

/**
 * Проверка перед стиранием, под замком карточки и её сделок: пока он держится, нельзя ни завести сделку, ни
 * отметить выплату, ни приложить договор. Возвращает id сделок, которые можно стирать.
 */
export async function assertClientPurgeable(tx: TxClient, clientId: string): Promise<string[]> {
  await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${clientId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "Deal" WHERE "clientId" = ${clientId} ORDER BY "id" FOR UPDATE`;
  const kept = await tx.deal.findFirst({
    where: { clientId, ...DEAL_KEEPS_CLIENT_WHERE },
    select: { property: { select: { shortId: true } } },
    orderBy: { startedAt: "asc" },
  });
  if (kept) {
    throw new ClientPurgeBlockedError(
      `Удалить навсегда нельзя: по клиенту есть сделка с деньгами, выплатой или договором (объект ${formatPropertyCode(kept.property.shortId)}). Карточка останется в архиве.`,
    );
  }
  const deals = await tx.deal.findMany({ where: { clientId }, select: { id: true, stage: true } });
  if (deals.some((d) => d.stage !== "CANCELLED")) {
    throw new ClientPurgeBlockedError("У клиента есть незавершённая сделка: удалить навсегда нельзя. Карточка останется в архиве.");
  }
  return deals.map((d) => d.id);
}
