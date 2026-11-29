-- РЕЖИМ «СТАЖЁР» (29.11.2026, docs/trainee-mode-design-2026-11-29.md).
--
-- Только добавляет: флаг стажёра у сотрудника, флаг учебного клиента, два рубильника и таблицу тренировок.
-- Существующие данные не меняются (у всех isTrainee = false, isTraining = false). ADD COLUMN с константным
-- DEFAULT — мгновенный в PostgreSQL 11+, таблица не переписывается.

ALTER TABLE "Agent" ADD COLUMN "isTrainee" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Agent" ADD COLUMN "traineeSince" TIMESTAMP(3);

ALTER TABLE "Client" ADD COLUMN "isTraining" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Settings" ADD COLUMN "traineeModeEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "traineeVoiceCallsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Settings" ADD COLUMN "traineeConfig" JSONB;

CREATE TABLE "TraineeSession" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "personaId" TEXT NOT NULL,
    "persona" JSONB NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'text',
    "status" TEXT NOT NULL DEFAULT 'active',
    "outcome" TEXT,
    "transcript" JSONB NOT NULL DEFAULT '[]',
    "turns" INTEGER NOT NULL DEFAULT 0,
    "score" INTEGER,
    "scoreDetails" JSONB,
    "ttsChars" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastTurnAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "TraineeSession_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TraineeSession_agentId_startedAt_idx" ON "TraineeSession"("agentId", "startedAt");
CREATE INDEX "TraineeSession_chatId_status_idx" ON "TraineeSession"("chatId", "status");

ALTER TABLE "TraineeSession" ADD CONSTRAINT "TraineeSession_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
