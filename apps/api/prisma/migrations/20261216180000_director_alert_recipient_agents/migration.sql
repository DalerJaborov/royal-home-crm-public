-- Personal recipients for a queued alert (owner 16.12.2026: candidate alerts go to Bahodur personally).
ALTER TABLE "PendingDirectorAlert" ADD COLUMN "recipientAgentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
