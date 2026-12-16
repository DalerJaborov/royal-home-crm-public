import { createHash } from "node:crypto";
import { z } from "zod";
import type { TxClient } from "../db.js";
import { decryptSecretSafe } from "../crypto.js";
import { GRAPH_VERSION, instagramApiUrl, instagramRequest } from "../messengers/metaGraph.js";
import { instagramPageConversationRequest, instagramUsernameFromPageConversation } from "./metaEternalTokens.js";

/** Exact DB token, never env/global default, another account or a profile cache. */
export async function readRecoveryInstagramCredential(db: Pick<TxClient, "$queryRaw">, accountId: string, externalId: string) {
  const rows = await db.$queryRaw<Array<{ token: string; enabled: boolean }>>`SELECT "token","enabled" FROM "MessengerAccount"
    WHERE "id"=${accountId} AND "channel"='INSTAGRAM' AND ("externalId"=${externalId} OR "messagingId"=${externalId} OR ${externalId}=ANY("extraExternalIds"))`;
  const row = rows.length === 1 ? rows[0] : null;
  const token = row?.enabled ? decryptSecretSafe(row.token) : null;
  if (!row || !token) return null;
  return { token, fingerprint: createHash("sha256").update(JSON.stringify(["customer-sender-token-v1", accountId, row.token, token])).digest("hex") };
}

const ATTEMPT_MS = 2500;
const BODY_LIMIT = 16_384;
const ORIGINAL_WINDOW_MS = 15 * 60_000;

/** One GET with the size/time/redirect limits of this module. JSON or null; never throws, never logs. */
async function boundedJsonGet(request: { url: string; headers: Record<string, string> }, deadline: number): Promise<unknown | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, Math.min(ATTEMPT_MS, remaining)); });
  const read = async (): Promise<unknown | null> => {
    try {
      const response = await fetch(request.url, { method: "GET", headers: request.headers, signal: controller.signal, redirect: "error" });
      if (!response.ok || controller.signal.aborted) return null;
      if (Number(response.headers.get("content-length") ?? 0) > BODY_LIMIT || !response.body) return null;
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > BODY_LIMIT || controller.signal.aborted) {
          controller.abort(); void reader.cancel().catch(() => {}); return null;
        }
        chunks.push(item.value);
      }
      if (Date.now() >= deadline || controller.signal.aborted) return null;
      return JSON.parse(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString("utf8")) as unknown;
    } catch { return null; }
  };
  // Even a faulty/custom fetch that ignores AbortSignal cannot hang the worker.
  // A late GET result is consumed, never accepted after the original deadline.
  try { return await Promise.race([read(), timeout]); }
  finally { clearTimeout(timer!); }
}

/** Instagram username of the sender, read by the account's own key path. No cache, no model/paid inference and no
 * log containing a URL/token/name. A failure never means "not our account" (null = unknown, the caller holds).
 *
 * TWO READS AT MOST, each bounded (16.12.2026, prod: @royal.home.tj passed a Meta checkpoint, its personal key died
 * 401/190 and every DM was held `sender_read_unavailable` although the Page route of the company key was alive):
 *  1. the account answers through its Page (lib/metaEternalTokens.ts) — the Page's conversation list filtered by this
 *     sender (`/{page}/conversations?user_id=…&fields=participants`): the profile GET through the Page needs the
 *     person's consent without App Review (403 code 230), the conversation list does not;
 *  2. otherwise, or when (1) gives nothing — the previous exact GET `/{igsid}?fields=username` with the account key.
 * The identity check is the same for both: only the participant/record with exactly this id. */
export async function readRecoveryInstagramUsername(peer: string, token: string, originalReceivedAt: number): Promise<string | null> {
  if (!peer || peer.length > 512 || !token || !Number.isSafeInteger(originalReceivedAt)) return null;
  const deadline = originalReceivedAt + ORIGINAL_WINDOW_MS;
  if (deadline - Date.now() <= 0 || Date.now() < originalReceivedAt) return null;
  const page = await instagramPageConversationRequest(peer, token);
  if (page) {
    const viaPage = instagramUsernameFromPageConversation(await boundedJsonGet(page, deadline), peer);
    if (viaPage) return viaPage;
  }
  const body = await boundedJsonGet(instagramRequest(instagramApiUrl(`/${GRAPH_VERSION}/${encodeURIComponent(peer)}?fields=username`), token), deadline);
  const parsed = z.object({ id: z.string().optional(), username: z.string().regex(/^[A-Za-z0-9._]{1,30}$/) }).strip().safeParse(body);
  if (!parsed.success || parsed.data.id !== undefined && parsed.data.id !== peer) return null;
  return parsed.data.username;
}
