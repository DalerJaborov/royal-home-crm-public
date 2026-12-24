-- Additive only (24.12.2026): one "reach the client" duty per new inquiry (lib/mustReach.ts).
-- The switch is ON by default; "since" is the moment this migration runs, so cards created
-- before it (about 700 on prod) are never touched (owner 24.12: "old ones are not needed").
ALTER TABLE "Settings" ADD COLUMN "mustReachEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "mustReachSince" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "MustReachDuty" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "cause" TEXT NOT NULL,
    "triggerAt" TIMESTAMP(3) NOT NULL,
    "interactionId" TEXT,
    "agentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "deadlineAt" TIMESTAMP(3) NOT NULL,
    "missedDays" INTEGER NOT NULL DEFAULT 0,
    "lastRolledAt" TIMESTAMP(3),
    "proposedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "closeReason" TEXT,
    "closedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MustReachDuty_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MustReachDuty_cause_check" CHECK ("cause" IN ('new_lead', 'returning')),
    CONSTRAINT "MustReachDuty_status_check" CHECK ("status" IN ('open', 'proposed', 'closed')),
    -- A duty is closed exactly when it has a closing time, and never without a reason.
    CONSTRAINT "MustReachDuty_closed_check" CHECK (("status" = 'closed') = ("closedAt" IS NOT NULL)),
    CONSTRAINT "MustReachDuty_reason_check" CHECK ("closedAt" IS NULL OR "closeReason" IS NOT NULL AND "closeReason" IN
      ('talked', 'chat_reply', 'showing', 'refused', 'trash', 'personal_phone', 'work_done', 'client_gone'))
);
CREATE UNIQUE INDEX "MustReachDuty_interactionId_key" ON "MustReachDuty"("interactionId");
CREATE INDEX "MustReachDuty_status_deadlineAt_idx" ON "MustReachDuty"("status", "deadlineAt");
CREATE INDEX "MustReachDuty_clientId_createdAt_idx" ON "MustReachDuty"("clientId", "createdAt");
CREATE INDEX "MustReachDuty_createdAt_idx" ON "MustReachDuty"("createdAt");
-- One live duty per client.
CREATE UNIQUE INDEX "MustReachDuty_client_live_key" ON "MustReachDuty"("clientId") WHERE "status" <> 'closed';

-- Guard (bug class of 17.12.2026: 40 "call back" tasks were closed in one UPDATE and 18 clients were
-- never called again). A task of kind 'must_reach' cannot be closed, cancelled or re-tagged by any
-- generic writer (closeStaleNextActions, refusal, merge, a hand-written SQL): only after its duty row
-- has been closed with a reason by lib/mustReach.ts. Other columns (text, date, owner) stay writable.
CREATE OR REPLACE FUNCTION must_reach_task_guard() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."interactionId" = OLD."id" AND d."status" = 'closed') THEN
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

CREATE TRIGGER must_reach_task_guard
  BEFORE UPDATE ON "Interaction"
  FOR EACH ROW
  WHEN (OLD."autoTaskKind" = 'must_reach')
  EXECUTE FUNCTION must_reach_task_guard();
