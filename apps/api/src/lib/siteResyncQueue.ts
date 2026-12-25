import type { TxClient } from "../db.js";
import { enqueueLatest } from "../jobs/enqueueLatest.js";

const SITE_RESYNC_MAX_ATTEMPTS = 5;

/**
 * A property has one active site job. A write replaces the desired revision,
 * leaving an in-flight lease alone so the worker can hand off to its successor.
 */
export async function enqueueSiteResyncInTransaction(
  tx: TxClient,
  propertyId: string,
  context: string,
): Promise<void> {
  await enqueueLatest(tx, {
    type: "site-resync",
    payload: { propertyId, context },
    dedupeKey: `site-resync:${propertyId}`,
    maxAttempts: SITE_RESYNC_MAX_ATTEMPTS,
  });
}
