-- Additive only (17.12.2026): auto redial of agents' outgoing calls the client did not answer. Switches OFF by default.
ALTER TABLE "Settings" ADD COLUMN "outboundRedialEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Settings" ADD COLUMN "outboundRedialClientFirst" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Settings" ADD COLUMN "outboundRedialDailyMax" INTEGER NOT NULL DEFAULT 3;

CREATE TABLE "OutboundRedial" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'NOANSWER',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "agentNoPickups" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "lastAttemptAt" TIMESTAMP(3),
    "lastInteractionId" TEXT,
    "mode" TEXT,
    "lastOutcome" TEXT,
    "settledAt" TIMESTAMP(3),
    "dayKey" TEXT,
    "dayCalls" INTEGER NOT NULL DEFAULT 0,
    "closedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OutboundRedial_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OutboundRedial_status_nextAttemptAt_idx" ON "OutboundRedial"("status", "nextAttemptAt");
CREATE INDEX "OutboundRedial_clientId_idx" ON "OutboundRedial"("clientId");
-- One live queue row per client.
CREATE UNIQUE INDEX "OutboundRedial_client_pending_key" ON "OutboundRedial"("clientId") WHERE "status" = 'pending';
