-- Поправки директора к фразам бота (28.11.2026, docs/bot-director-control.md).
-- Только новая таблица и новая колонка с умолчанием ВКЛ: существующие строки не меняются.
CREATE TABLE "BotDirectorRule" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "stepKey" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "textRu" TEXT,
    "textTg" TEXT,
    "status" TEXT NOT NULL,
    "replacesId" TEXT,
    "reason" TEXT NOT NULL,
    "sourceConversationId" TEXT,
    "controls" JSONB NOT NULL DEFAULT '[]',
    "createdById" TEXT NOT NULL,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "disabledAt" TIMESTAMP(3),
    "disabledById" TEXT,
    "disabledByName" TEXT,
    CONSTRAINT "BotDirectorRule_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BotDirectorRule_number_key" ON "BotDirectorRule"("number");
CREATE INDEX "BotDirectorRule_status_stepKey_idx" ON "BotDirectorRule"("status", "stepKey");
-- На один шаг — не больше одной действующей поправки (гонка двух включений).
CREATE UNIQUE INDEX "BotDirectorRule_one_active_per_step" ON "BotDirectorRule"("stepKey") WHERE "status" = 'ACTIVE';

ALTER TABLE "Settings" ADD COLUMN "botDirectorRulesEnabled" BOOLEAN NOT NULL DEFAULT true;
