import { formatPropertyCode } from "@royal-home/shared";
import type { TxClient } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";

/**
 * КЛИЕНТ С ДЕНЬГАМИ НАВСЕГДА НЕ УДАЛЯЕТСЯ (25.12.2026).
 *
 * Стирание карточки стирает и её отменённые сделки. А «отменённая» бывает и аннулированной: по ней уже были
 * комиссия, выплата агенту, договор, расписка. Вместе с карточкой пропадали и доказательства, и долг агента.
 *
 * Держит карточку сделка, у которой есть хоть одно из: закрытие, аннулирование, выплата, договор или расписка.
 * Просто отменённая не мешает, даже если агент успел вписать цену и доли, отправляя её на одобрение: по ней
 * никто ничего не получил.
 */
export const DEAL_KEEPS_CLIENT_WHERE = {
  OR: [
    { closedAt: { not: null } },
    { annulledAt: { not: null } },
    { realtorPayoutAt: { not: null } },
    { realtorPayoutAmount: { not: null } },
    { documents: { some: { kind: { in: ["CONTRACT", "RECEIPT"] } } } },
  ],
} satisfies Prisma.DealWhereInput;

export class ClientPurgeBlockedError extends Error {}

/**
 * Проверка перед стиранием, под замком карточки и её сделок: пока он держится, нельзя ни завести сделку, ни
 * отметить выплату, ни приложить договор. Возвращает id сделок, которые можно стирать.
 *
 * `seen` — карточка, какой её прочли в начале запроса. Под замком она должна остаться ТОЙ ЖЕ (26.12.2026): её могли
 * восстановить из Корзины, пока шла проверка, и стирание уносило живого клиента вместе с историей. Любое расхождение —
 * отказ: удаление необратимо, человек обновит страницу и решит заново.
 */
export async function assertClientPurgeable(
  tx: TxClient,
  seen: { id: string; deletedAt: Date | null; mutationRevision: number }
): Promise<string[]> {
  const clientId = seen.id;
  await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${clientId} FOR UPDATE`;
  const now = await tx.client.findUnique({ where: { id: clientId }, select: { deletedAt: true, mutationRevision: true } });
  if (!now?.deletedAt || !seen.deletedAt || now.deletedAt.getTime() !== seen.deletedAt.getTime() || now.mutationRevision !== seen.mutationRevision) {
    throw new ClientPurgeBlockedError("Карточку изменили или восстановили из Корзины. Обновите страницу: удалить навсегда можно только то, что лежит в Корзине.");
  }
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
