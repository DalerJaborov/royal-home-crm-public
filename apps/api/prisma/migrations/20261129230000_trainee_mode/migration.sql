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
ALTER TABLE "Settings" ADD COLUMN "traineeReadFilterEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Частичный индекс по учебным карточкам: фильтр «NOT client.isTraining» в счётчиках заявок и сделок
-- проверяет только эти строки (их единицы), а не всю таблицу клиентов. Prisma его не объявляет.
CREATE INDEX "Client_isTraining_partial_idx" ON "Client"("id") WHERE "isTraining" = true;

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

-- Одна активная тренировка на чат: два «тренировка» подряд не заведут две сессии (гонка двух сообщений).
CREATE UNIQUE INDEX "TraineeSession_one_active_per_chat" ON "TraineeSession"("chatId") WHERE "status" = 'active';
