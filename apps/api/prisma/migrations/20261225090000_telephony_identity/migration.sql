-- 25.12.2026. Автор ответа хранится у звонка. Старым звонкам он ставится, только когда доказан записью разговора в хронологии.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "CallbackRequest" ADD COLUMN "lastInteractionId" TEXT;
ALTER TABLE "IncomingCall" ADD COLUMN "answeredAgentId" TEXT;
ALTER TABLE "IncomingCall" ADD CONSTRAINT "IncomingCall_interactionId_fkey"
  FOREIGN KEY ("interactionId") REFERENCES "Interaction"("id")
  ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
CREATE INDEX "IncomingCall_interactionId_idx" ON "IncomingCall"("interactionId");
UPDATE "IncomingCall" c SET "answeredAgentId" = i."agentId"
  FROM "Interaction" i JOIN "Agent" a ON a."id" = i."agentId"
  WHERE i."id" = c."interactionId" AND c."answeredBy" IS NOT NULL AND a."sipExtension" = c."answeredBy";
COMMIT;
