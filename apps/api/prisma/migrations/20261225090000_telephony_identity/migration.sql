-- 25.12.2026. Без переписывания истории и сканирования старых звонков.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "CallbackRequest" ADD COLUMN "lastInteractionId" TEXT;
ALTER TABLE "IncomingCall" ADD COLUMN "answeredAgentId" TEXT;
ALTER TABLE "IncomingCall" ADD CONSTRAINT "IncomingCall_interactionId_fkey"
  FOREIGN KEY ("interactionId") REFERENCES "Interaction"("id")
  ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
COMMIT;
