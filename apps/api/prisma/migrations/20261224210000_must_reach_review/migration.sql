-- Additive (24.12.2026, review of the "reach the new client" rule, lib/mustReach.ts).
-- 1) lastCheckedAt: the 5-minute check walks live duties in a circle (oldest check first), so duty #501 is not starved.
-- 2) signalledAt: one "client was promised a call" signal per duty and per passed working day (bot reminder, item E).
ALTER TABLE "MustReachDuty" ADD COLUMN "lastCheckedAt" TIMESTAMP(3);
ALTER TABLE "MustReachDuty" ADD COLUMN "signalledAt" TIMESTAMP(3);
CREATE INDEX "MustReachDuty_status_lastCheckedAt_idx" ON "MustReachDuty"("status", "lastCheckedAt");

-- 3) Switch turned off: live duties close with reason 'switched_off' and their tasks become ordinary tasks again.
ALTER TABLE "MustReachDuty" DROP CONSTRAINT "MustReachDuty_reason_check";
ALTER TABLE "MustReachDuty" ADD CONSTRAINT "MustReachDuty_reason_check" CHECK ("closedAt" IS NULL OR "closeReason" IS NOT NULL AND "closeReason" IN
  ('talked', 'chat_reply', 'showing', 'refused', 'trash', 'personal_phone', 'work_done', 'client_gone', 'switched_off'));

-- 4) The task guard works only while the switch is on: switched off, other writers close the task as before.
CREATE OR REPLACE FUNCTION must_reach_task_guard() RETURNS trigger AS $$
BEGIN
  IF COALESCE((SELECT s."mustReachEnabled" FROM "Settings" s WHERE s."id" = 'singleton'), true)
     AND NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."interactionId" = OLD."id" AND d."status" = 'closed') THEN
    NEW."autoTaskKind" := OLD."autoTaskKind";
    IF OLD."nextAction" IS NOT NULL AND NEW."nextAction" IS NULL THEN
      NEW."nextAction" := OLD."nextAction";
      NEW."nextActionDate" := OLD."nextActionDate";
    END IF;
    IF OLD."completedAt" IS NULL THEN NEW."completedAt" := NULL; END IF;
    IF OLD."taskCancelledAt" IS NULL THEN NEW."taskCancelledAt" := NULL; END IF;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;
