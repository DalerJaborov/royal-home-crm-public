-- Additive (24.12.2026): a client edited a message in Instagram / Messenger / WhatsApp / Telegram (lib/messageEdits.ts).
-- One row per received edit: idempotency (Meta redelivers), out-of-order safety (an edit that arrives before its message
-- waits here and is applied by the sweep) and an audit trail. The raw text is cleared once the edit is applied.
CREATE TABLE "MessageEditEvent" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "mid" TEXT NOT NULL,
    "editKey" TEXT NOT NULL,
    "version" INTEGER,
    "senderId" TEXT NOT NULL,
    "accountExternalId" TEXT,
    "source" TEXT NOT NULL DEFAULT 'webhook',
    "text" TEXT NOT NULL,
    "editedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),
    "outcome" TEXT,
    "conversationId" TEXT,
    "clientId" TEXT,
    CONSTRAINT "MessageEditEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MessageEditEvent_channel_mid_editKey_key" ON "MessageEditEvent"("channel", "mid", "editKey");
CREATE INDEX "MessageEditEvent_appliedAt_receivedAt_idx" ON "MessageEditEvent"("appliedAt", "receivedAt");
