import type { PropertyRecord, TxClient } from "../db.js";
import { stagePublishedPriceChange, type PriceCaptionStage } from "./publishedListingSync.js";
import { enqueueSiteResyncInTransaction } from "./siteResyncQueue.js";
import { isSiteListedStatus } from "./siteSync.js";

export interface PropertyPriceDelivery {
  caption: PriceCaptionStage;
  siteQueued: boolean;
}

export async function stagePropertyPriceDelivery(
  tx: TxClient,
  before: PropertyRecord,
  after: PropertyRecord,
  changedFields: readonly string[],
  context: string,
  /** resyncSite: false — цену прислал сам сайт (вебхук): назад на сайт её не шлём, иначе петля. */
  options: { resyncSite?: boolean } = {},
): Promise<PropertyPriceDelivery> {
  const caption = await stagePublishedPriceChange(tx, before, after, changedFields);
  const siteQueued = options.resyncSite !== false && after.publishedOnSite && !after.offSite && !after.deletedAt && isSiteListedStatus(after.status);
  if (siteQueued) await enqueueSiteResyncInTransaction(tx, after.id, context);
  return { caption, siteQueued };
}
