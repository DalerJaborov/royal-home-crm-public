-- Prod 09–10.12.2026: two InstagramComment rows stayed WORKING (attempts=12, no
-- retry left) from 09.12, the idle check counted them as in-flight for ever, so
-- the post-deploy auto refresh could not advance the revision and the core was
-- silent in WhatsApp/Instagram/Facebook from 01:22 to 11:32 Dushanbe (49 messages).
-- Same class as 26.11 (orphaned CLAIMED ticket, migration 20261126210000), but in
-- the comment and delivery blockers, which had NO time bound at all: a PENDING
-- comment of an account whose Meta access was lost waits up to three days, an
-- ERROR row waits until someone looks, a READY/IN_FLIGHT outbox part whose
-- transport keeps failing waits as long as its retries.
--
-- Rule (owner 10.12.2026): a comment captured more than 30 minutes ago is not
-- "in flight" (measured from the immutable "publicOriginCapturedAt", NOT
-- "updatedAt": the comment queue re-claims a held row every 10 minutes and would
-- keep it "fresh" for ~2 hours; the core pin of a public turn lives 120 s). A
-- reply actually being delivered is still held by the 'delivery' blocker. A
-- delivery part older than 30 minutes without a live lease no longer holds the
-- switch either; after the switch its fence (policyRevision) is stale, so it is
-- never sent twice — it is not sent at all, and the client is answered by a
-- person (accepted trade-off: one lost reply instead of a silent bot everywhere).
-- Live work still blocks as before. ONE DOOR stays customer_agent_core_idle_blockers();
-- the advance trigger, the owner publication check and the alert all read it.
-- No data updates here.
BEGIN;
CREATE OR REPLACE FUNCTION customer_agent_delivery_requires_idle() RETURNS boolean LANGUAGE sql VOLATILE AS $$
  SELECT EXISTS (
    SELECT 1 FROM "CustomerOutboxPart" p WHERE p."agentRevisionId" IS NOT NULL AND (
      (p."status" IN ('READY','IN_FLIGHT') AND (p."createdAt" >= clock_timestamp()-interval '30 minutes'
        OR (p."leaseUntil" IS NOT NULL AND p."leaseUntil" >= clock_timestamp()-interval '5 minutes'))) OR
      (p."status"='UNKNOWN' AND p."createdAt" >= clock_timestamp()-interval '30 minutes' AND NOT (
        p."leaseOwner" IS NULL AND p."leaseUntil" IS NULL AND
        EXISTS (SELECT 1 FROM "CustomerDeliveryAttempt" a WHERE a."partId"=p."id"
          AND a."outcome"='UNKNOWN' AND a."finishedAt" < clock_timestamp()-interval '5 minutes') AND
        NOT EXISTS (SELECT 1 FROM "CustomerDeliveryAttempt" a WHERE a."partId"=p."id"
          AND (a."outcome"='IN_FLIGHT' OR a."finishedAt" IS NULL OR a."finishedAt">=clock_timestamp()-interval '5 minutes'))
      ))
    )
  )
$$;
CREATE OR REPLACE FUNCTION customer_agent_core_idle_blockers() RETURNS text[] LANGUAGE sql VOLATILE AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN EXISTS(SELECT 1 FROM "CustomerPropertyIngressTicket" t WHERE t."intakeAgentRevisionId" IS NOT NULL
      AND t."processingState" IN ('RECEIVED','CLAIMED')
      AND NOT customer_agent_ticket_orphaned(t."eventKey",t."processingState",t."receivedAt",t."leaseUntil",t."providerDeadlineAt",t."providerOperationId")) THEN 'customer_turn' END,
    CASE WHEN EXISTS(SELECT 1 FROM "InstagramComment" WHERE "publicOriginCiphertext" IS NOT NULL
      AND "status" IN ('PENDING','WORKING','WORKING_STAFF','ERROR')
      AND "publicOriginCapturedAt" >= clock_timestamp()-interval '30 minutes') THEN 'instagram_comment' END,
    CASE WHEN EXISTS(SELECT 1 FROM "TelegramGroupComment" WHERE "publicOriginCiphertext" IS NOT NULL
      AND "status" IN ('PENDING','WORKING','WORKING_STAFF','ERROR')
      AND "publicOriginCapturedAt" >= clock_timestamp()-interval '30 minutes') THEN 'telegram_comment' END,
    CASE WHEN customer_agent_delivery_requires_idle() THEN 'delivery' END,
    CASE WHEN EXISTS(SELECT 1 FROM "CustomerPublicEffect" WHERE "status"='IN_FLIGHT'
      AND "createdAt">clock_timestamp()-interval '5 minutes') THEN 'public_effect' END,
    CASE WHEN EXISTS(SELECT 1 FROM "AiProviderOperation" WHERE "policyKey"='royal-customer-gemini' AND "reservedUsd">0
      AND "status"='OPEN' AND "deadlineAt">clock_timestamp()) THEN 'provider_operation' END
  ]::text[], NULL)
$$;
COMMIT;
