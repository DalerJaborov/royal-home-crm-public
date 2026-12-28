/**
 * ДВЕРЬ ДЛЯ ПРАВКИ ОБЪЕКТА, В КОТОРОЙ МОЖЕТ БЫТЬ ЦЕНА (28.12.2026).
 *
 * Правка карточки (routes/properties/crud.ts) и заявки (routes/properties/changeRequestExecutor.ts) зовут дверь смены
 * цены сами — у них своя история, свои тексты и свой порядок. Пути, которые пишут «какие-то поля, среди которых бывает
 * цена» (правка с сайта и её «Принять»), зовут этот модуль вместо голого `property.update`:
 *   1. `updatePropertyThroughPriceDoor(tx, …)` — в транзакции: замок строки, запись, а если цена или валюта сдвинулись —
 *      версия объекта +1 (по ней очередь правки постов отличает новую цену от повтора), история цен (если известно,
 *      кто менял) и `stagePropertyPriceDelivery`;
 *   2. `afterPriceDoor(write, …)` — после фиксации: `runPostUpdateEffects` (озвучка, обложка, цена на картинке ролика,
 *      проверка через 15 минут — lib/priceChangeFollowUp.ts).
 * Сторож `npm run audit:price-door` требует: файл, зовущий шаг 1, зовёт и шаг 2.
 */
import type { Prisma } from "../generated/prisma/client.js";
import type { PropertyRecord, TxClient } from "../db.js";
import { changedPropertyFields } from "./propertyChanges.js";
import { stagePropertyPriceDelivery, type PropertyPriceDelivery } from "./propertyPriceDelivery.js";
import { runPostUpdateEffects } from "./propertyUpdateEffects.js";
import { logSystemError } from "./systemError.js";

export interface PriceDoorWrite {
  before: PropertyRecord;
  after: PropertyRecord;
  changedFields: string[];
  /** null — цена и валюта не сдвинулись, дверь цены не нужна. */
  delivery: PropertyPriceDelivery | null;
}

export async function updatePropertyThroughPriceDoor(
  tx: TxClient,
  propertyId: string,
  data: Prisma.PropertyUncheckedUpdateInput,
  context: string,
  /** historySource — откуда цена, для истории цен: SITE — правка на сайте (тогда история пишется и без сотрудника). */
  options: { actorId?: string | null; resyncSite?: boolean; historySource?: "SITE" } = {},
): Promise<PriceDoorWrite> {
  await tx.$queryRaw`SELECT id FROM "Property" WHERE id = ${propertyId} FOR UPDATE`;
  const before = await tx.property.findUniqueOrThrow({ where: { id: propertyId } });
  const changedFields = changedPropertyFields(data as Record<string, unknown>, before as unknown as Record<string, unknown>);
  const priceMoves = changedFields.includes("price") || changedFields.includes("currency");
  const after = await tx.property.update({ where: { id: propertyId }, data: priceMoves ? { ...data, version: { increment: 1 } } : data });
  if (!priceMoves) return { before, after, changedFields, delivery: null };
  if (options.actorId || options.historySource) {
    await tx.priceChange.create({ data: { propertyId, oldPrice: before.price, oldCurrency: before.currency, newPrice: after.price, newCurrency: after.currency,
      changedById: options.actorId ?? null, source: options.historySource ?? null } });
  }
  const delivery = await stagePropertyPriceDelivery(tx, before, after, changedFields, context, { resyncSite: options.resyncSite });
  return { before, after, changedFields, delivery };
}

/** Шаг после фиксации. Не бросает: сбой — в журнал, запись уже сделана. */
export async function afterPriceDoor(write: PriceDoorWrite, options: { actorId?: string; reason: string }): Promise<void> {
  if (!write.delivery) return;
  try {
    await runPostUpdateEffects({
      existing: write.before,
      updated: write.after,
      changedFields: write.changedFields,
      priceActuallyChanged: true,
      staysAvailable: write.before.status === "AVAILABLE" && write.after.status === "AVAILABLE",
      // Сайт уже поставлен в очередь шагом 1 (или это сам сайт прислал цену) — второй досылки не нужно.
      resyncSite: false,
      resyncReason: options.reason,
      awaitPriceSync: false,
      priceCaptionStage: write.delivery.caption,
      ...(options.actorId ? { actorId: options.actorId } : {}),
    });
  } catch (err) {
    await logSystemError("api", `Объект ${write.after.id}: шаги после смены цены (${options.reason}) — ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "price-door-after" });
  }
}
