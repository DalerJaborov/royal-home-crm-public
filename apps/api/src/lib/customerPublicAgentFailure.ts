// Terminal accounting for a failed, unsent public plan. Never a send, staff
// handover, permission factory or successful-reply projection. The only
// non-terminal path is requeueUnsentPublicAgentPlan: same origin, same deadline.
import { prisma } from "../db.js";
import { readPublicSourceRow, publicCommentOrigin } from "./customerPublicCommentStore.js";
import { publicCommentSourceDigest } from "./publicCommentSourceIdentity.js";
import type { PublicSourceRef } from "@royal-home/shared";
import { customerPublicModerationPlan, loadCustomerPublicModerationSwitches, PUBLIC_MODERATION_WINDOW_MS } from "./customerPublicModerationPolicy.js";

/** The ONE list of technical (non-semantic) reasons a public plan failed. lib/commentWaitingAlert.ts reads it too. */
export const PUBLIC_AGENT_TECHNICAL_FAILURES: ReadonlySet<string> = new Set([
  "invalid_model_turn", "mixed_model_protocol", "missing_model_parts", "duplicate_call_id", "invalid_model_call",
  "invalid_call_id", "call_id_reused", "invalid_model_decision", "duplicate_tool_definition", "round_limit",
  "tool_limit", "output_limit", "unsupported_decision_evidence", "turn_unavailable", "turn_deadline", "public_core_unavailable", "expired",
  // 09.12.2026: a deterministic hide/delete could not be applied inside its own 15-minute
  // window (token refused, Meta unreachable). The comment is still visible: a human acts.
  "moderation_expired",
]);
const FIRST_REASON_SEPARATOR = ";first=", NOTE_MAX = 200;
/** Mirror of the SQL note above, for tests and diagnostics. */
export function publicAgentFailureNote(reason: string, previousNote: string | null): string {
  const base = `managed_core:failed:${reason}`;
  if (reason !== "expired" || !previousNote || previousNote.startsWith("managed_core:failed:expired")) return base.slice(0, NOTE_MAX);
  return `${base}${FIRST_REASON_SEPARATOR}${previousNote}`.slice(0, NOTE_MAX);
}

export async function finishUnsentPublicAgentFailure(ref: PublicSourceRef, reason: string): Promise<boolean> {
  if (ref.table !== "meta" || !PUBLIC_AGENT_TECHNICAL_FAILURES.has(reason)) return false;
  const switches = reason === "expired" ? await loadCustomerPublicModerationSwitches() : null;
  return prisma.$transaction(async tx => {
    const source = await readPublicSourceRow(ref, tx, true);
    if (!source || !["PENDING", "WORKING", "ERROR"].includes(source.status)) return false;
    let origin;
    try { origin = publicCommentOrigin(source); } catch { return false; }
    const { target, proof } = origin;
    if (proof.source.table !== ref.table || proof.source.id !== ref.id || proof.sourceRevision !== source.sourceRevision ||
        target.channel !== source.channel || target.accountExternalId !== source.targetResource || target.publicationId !== source.publicationId ||
        target.commentId !== source.commentId || target.parentId !== source.parentId ||
        publicCommentSourceDigest({ source: ref, target, text: source.text }) !== proof.digest ||
        (reason === "expired" && Date.now() < origin.agentPin.providerDeadlineAt)) return false;
    // Moderation has its own window (customerPublicModeration.ts): not expired before it ends,
    // and named for what it is after: the comment stayed visible, a person must hide it.
    const plan = switches ? customerPublicModerationPlan(source.text ?? "", switches) : null;
    if (plan) {
      if (Date.now() - origin.originalReceivedAt <= PUBLIC_MODERATION_WINDOW_MS) return false;
      // The hide already reached Meta (only a later step, e.g. delete, ran out of window): the comment is
      // NOT visible, so no "hide it by hand" push (review 09.12). Recorded as hidden, as the executor would.
      const [hid] = await tx.$queryRaw<Array<{ present: boolean }>>`SELECT EXISTS(SELECT 1 FROM "CustomerPublicEffect"
        WHERE "sourceId"=${ref.id} AND "kind"='hide' AND "status"='ACCEPTED') AS present`;
      if (hid?.present) {
        const at = new Date();
        const hidden = await tx.$executeRaw`UPDATE "InstagramComment" SET "status"='HIDDEN',
          "note"=${`managed_core:${plan.category};hide:accepted;moderation_window_expired`},
          "hiddenAt"=COALESCE("hiddenAt",${at}),"updatedAt"=${at}
          WHERE "id"=${ref.id} AND "publicSourceRevision"=${BigInt(source.sourceRevision)} AND "status"=${source.status}`;
        return hidden === 1;
      }
      reason = "moderation_expired";
    }
    // Source-first lock order matches all planners/dispatchers. Any existing
    // part (including UNKNOWN/ACCEPTED/staff) owns reconciliation forever.
    const [out] = await tx.$queryRaw<Array<{ present: boolean }>>`SELECT EXISTS(SELECT 1 FROM "CustomerOutboxPart"
      WHERE "sourceKey"=${`meta:${ref.id}`} AND "sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY')) AS present`;
    if (out?.present) return false;
    // `expired` is bookkeeping, not a cause: the first hold/failure reason already
    // on the row stays readable after it (same note column, no migration).
    const count = await tx.$executeRaw`UPDATE "InstagramComment" SET "status"='FAILED',
      "note"=left(${`managed_core:failed:${reason}`} || CASE WHEN ${reason === "expired"} AND "note" IS NOT NULL AND "note"<>''
        AND "note" NOT LIKE 'managed_core:failed:expired%' THEN ${FIRST_REASON_SEPARATOR} || "note" ELSE '' END, ${NOTE_MAX}),"updatedAt"=now()
      WHERE "id"=${ref.id} AND "publicSourceRevision"=${BigInt(source.sourceRevision)} AND "status"=${source.status}`;
    return count === 1;
  });
}

/**
 * ВРЕМЕННЫЙ ОТКАЗ ПОСТАВЩИКА — ЕЩЁ ОДИН ПРОХОД В ТОМ ЖЕ СРОКЕ, А НЕ FAILED (прод 16.12.2026: Gemini 429/5xx/таймаут закрывал
 * публичный комментарий `turn_unavailable` сразу, хотя личные в той же беде повторяются). Повтор НИЧЕГО не продлевает: тот же
 * зашифрованный origin, тот же providerOperationId и тот же срок providerDeadlineAt (customerAgentTurnDeadline) — запись просто
 * возвращается в очередь (PENDING) и следующий тик повторяет ход, пока срок жив. Не успела — её закроет обычный
 * expireUnsentPublicAgentPlans, и первая причина останется в note (`;first=`).
 * Ограничения: только транзиентная причина (одна дверь customerCoreFailureTransient), не больше
 * PUBLIC_TRANSIENT_MAX_ATTEMPTS захватов строки, запас времени до срока и ни одной части отправки в outbox.
 */
export const PUBLIC_TRANSIENT_MAX_ATTEMPTS = 3;
export const PUBLIC_TRANSIENT_MIN_HEADROOM_MS = 45_000;
export const PUBLIC_RETRY_NOTE_PREFIX = "managed_core:retry:";
export async function requeueUnsentPublicAgentPlan(ref: PublicSourceRef, reason: string, providerDeadlineAt: number | undefined): Promise<boolean> {
  if (ref.table !== "meta" || providerDeadlineAt === undefined || Date.now() + PUBLIC_TRANSIENT_MIN_HEADROOM_MS >= providerDeadlineAt) return false;
  // Время — параметром из приложения, а не now() базы: колонка без часового пояса, now() дал бы местное время сервера БД.
  const at = new Date();
  const count = await prisma.$executeRaw`UPDATE "InstagramComment" c SET "status"='PENDING', "replyDueAt"=${at},
      "note"=${`${PUBLIC_RETRY_NOTE_PREFIX}${reason}`.slice(0, NOTE_MAX)}, "updatedAt"=${at}
    WHERE c."id"=${ref.id} AND c."status"='WORKING' AND c."attempts" < ${PUBLIC_TRANSIENT_MAX_ATTEMPTS}
      AND c."publicOriginCiphertext" IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"='meta:' || c."id"
        AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY'))`;
  return count === 1;
}

const EXPIRY_PAGE = 25, EXPIRY_MAX_PAGES = 8;
/** Bounded queue maintenance also runs when the agent is OFF. It only closes
 * expired original plans with no delivery part; it never refreshes an origin.
 * The provider deadline lives inside the encrypted origin, so SQL cannot filter
 * "not yet due" rows: page through the queue by (capturedAt, id) instead of letting
 * 25 not-yet-due old rows starve every row behind them. Scan and work are bounded. */
export async function expireUnsentPublicAgentPlans(): Promise<number> {
  const cutoff = new Date(Date.now() - 120_000);
  let count = 0, after: { at: Date; id: string } | null = null;
  for (let page = 0; page < EXPIRY_MAX_PAGES; page++) {
    const rows: Array<{ id: string; at: Date }> = await prisma.$queryRaw`SELECT c."id", c."publicOriginCapturedAt" AS "at" FROM "InstagramComment" c
      WHERE c."publicOriginCiphertext" IS NOT NULL AND c."status" IN ('PENDING','WORKING','ERROR')
        AND c."publicOriginCapturedAt" < ${cutoff}
        AND (${after?.at ?? null}::timestamptz IS NULL OR (c."publicOriginCapturedAt", c."id") > (${after?.at ?? null}::timestamptz, ${after?.id ?? ""}))
        AND NOT EXISTS(SELECT 1 FROM "CustomerOutboxPart" p WHERE p."sourceKey"='meta:' || c."id"
          AND p."sourceKind" IN ('PUBLIC_COMMENT_REPLY','STAFF_PUBLIC_COMMENT_REPLY'))
      ORDER BY c."publicOriginCapturedAt", c."id" LIMIT ${EXPIRY_PAGE}`;
    for (const row of rows) if (await finishUnsentPublicAgentFailure({ table: "meta", id: row.id }, "expired")) count++;
    if (rows.length < EXPIRY_PAGE || count >= EXPIRY_PAGE) break;
    after = { at: rows[rows.length - 1].at, id: rows[rows.length - 1].id };
  }
  return count;
}
