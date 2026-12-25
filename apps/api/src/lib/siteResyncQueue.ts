import type { TxClient } from "../db.js";
import { enqueueLatest } from "../jobs/enqueueLatest.js";

const SITE_RESYNC_MAX_ATTEMPTS = 5;

export function enqueueLateSiteRemoval(tx: TxClient, property: { id: string; shortId: number; siteListingId: number | null }) {
  return enqueueSiteResyncInTransaction(tx, property.id, "Снятие после запоздалой публикации", {
    shortId: property.shortId, siteListingId: property.siteListingId,
  });
}

/**
 * A property has one active site job. A write replaces the desired revision,
 * leaving an in-flight lease alone so the worker can hand off to its successor.
 */
export async function enqueueSiteResyncInTransaction(
  tx: TxClient,
  propertyId: string,
  context: string,
  remove?: { shortId: number; siteListingId: number | null },
): Promise<void> {
  await enqueueLatest(tx, {
    type: "site-resync",
    payload: { propertyId, context, ...(remove ? { remove } : {}) },
    dedupeKey: `${remove ? "site-remove" : "site-resync"}:${propertyId}`,
    maxAttempts: SITE_RESYNC_MAX_ATTEMPTS,
  });
}
