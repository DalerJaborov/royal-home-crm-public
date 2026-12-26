import { prisma, type TxClient } from "../db.js";

/**
 * Закрыть незакрытые просьбы о звонке по карточке, ушедшей в Корзину
 * (27.08.2026, тот же класс, что и cancelClientSummaries в pendingSummaries.ts).
 *
 * Без этого запрос продолжал висеть в баннере оператора — «клиент ждёт звонка»
 * по человеку, которого агентство уже удалило, — а автопрозвон (callbackConnect.ts)
 * рано или поздно до него дозвонился бы.
 *
 * В СВОЁМ файле, а не в callbackRequests.ts (07.09.2026): та зовёт
 * callbackConnect.ts → callTracker.ts → callRecordings.ts → autoLeadFromCall.ts →
 * qualifyIncoming.ts, а этой функции нужно быть доступной именно из
 * qualifyIncoming.ts (через clientSatellites.ts) — импорт из callbackRequests.ts
 * замкнул бы цикл (поймано `depcruise` на CI: `no-circular`). Здесь зависимость
 * ровно одна — prisma, лист без исходящих связей на телефонию.
 */
export async function cancelClientCallbackRequests(clientId: string, db: Pick<TxClient, "callbackRequest"> = prisma): Promise<number> {
  const { count } = await db.callbackRequest.updateMany({
    // Managed resources have their own scoped lifecycle/revision contract.
    where: { clientId, doneAt: null, customerActionId: null },
    data: { doneAt: new Date() },
  });
  return count;
}

/**
 * Закрыть просьбы, чьей карточки среди живых больше нет, — ОДНИМ запросом, который сам всё перепроверяет (26.12.2026).
 *
 * Читатели (очередь оператора, автодозвон) сначала прочли просьбу, потом не нашли карточку. Между этими шагами карточки
 * могли объединить: просьба уже перенесена на основную, а закрытие по одному id гасило её — клиенту никто не звонил.
 * Поэтому закрываем, только если просьба всё ещё у ТОЙ ЖЕ карточки, не закрыта и живой карточки действительно нет.
 * Возвращает id закрытых; остальные остаются в очереди.
 */
export async function closeOrphanCallbackRequests(rows: readonly { id: string; clientId: string | null }[]): Promise<string[]> {
  const bound = rows.filter((r): r is { id: string; clientId: string } => !!r.clientId);
  if (bound.length === 0) return [];
  const closed = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "CallbackRequest" AS r SET "doneAt" = ${new Date()}
    FROM unnest(${bound.map((r) => r.id)}::text[], ${bound.map((r) => r.clientId)}::text[]) AS seen(id, "clientId")
    WHERE r."id" = seen.id AND r."clientId" = seen."clientId" AND r."doneAt" IS NULL AND r."customerActionId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "Client" AS c WHERE c."id" = r."clientId" AND c."deletedAt" IS NULL)
    RETURNING r."id"`;
  return closed.map((r) => r.id);
}
