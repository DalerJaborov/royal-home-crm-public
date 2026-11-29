-- «ЖИЗНЬ ШАБНАМ» (29.11.2026, docs/journal/2026-11-29-shabnam-life.md). Только новые таблицы и колонки-рубильники
-- с константным DEFAULT: мгновенно в PostgreSQL 11+, существующие данные не трогаются.

ALTER TABLE "Settings" ADD COLUMN "shabnamLifeEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeRehearsalEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeMemoryEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeMatchmakerEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifeStickersEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLifePerceptionEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "ShabnamMind" (
    "chatId" TEXT NOT NULL,
    "mood" TEXT NOT NULL DEFAULT '',
    "onMyMind" JSONB NOT NULL DEFAULT '[]',
    "notesForLater" JSONB NOT NULL DEFAULT '[]',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShabnamMind_pkey" PRIMARY KEY ("chatId")
);

CREATE TABLE "ShabnamImpulse" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "action" TEXT NOT NULL,
    "form" TEXT,
    "text" TEXT NOT NULL DEFAULT '',
    "why" TEXT NOT NULL DEFAULT '',
    "topic" TEXT NOT NULL DEFAULT '',
    "blockedReason" TEXT,
    "groupPostId" TEXT,
    "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
    "model" TEXT,
    CONSTRAINT "ShabnamImpulse_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ShabnamImpulse_chatId_createdAt_idx" ON "ShabnamImpulse"("chatId", "createdAt");
CREATE INDEX "ShabnamImpulse_action_createdAt_idx" ON "ShabnamImpulse"("action", "createdAt");

CREATE TABLE "ShabnamMemory" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "quote" TEXT,
    "authorAgentId" TEXT,
    "authorTelegramId" TEXT,
    "aboutAgentId" TEXT,
    "aboutTelegramId" TEXT,
    "propertyNumber" INTEGER,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "useCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
    "embeddingModel" TEXT,
    CONSTRAINT "ShabnamMemory_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ShabnamMemory_chatId_kind_createdAt_idx" ON "ShabnamMemory"("chatId", "kind", "createdAt");
CREATE INDEX "ShabnamMemory_authorTelegramId_idx" ON "ShabnamMemory"("authorTelegramId");
CREATE INDEX "ShabnamMemory_aboutTelegramId_idx" ON "ShabnamMemory"("aboutTelegramId");
CREATE INDEX "ShabnamMemory_aboutAgentId_idx" ON "ShabnamMemory"("aboutAgentId");
CREATE INDEX "ShabnamMemory_expiresAt_idx" ON "ShabnamMemory"("expiresAt");

CREATE TABLE "ShabnamSticker" (
    "fileId" TEXT NOT NULL,
    "emoji" TEXT NOT NULL DEFAULT '',
    "mood" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL DEFAULT 'director',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    CONSTRAINT "ShabnamSticker_pkey" PRIMARY KEY ("fileId")
);

CREATE TABLE "AssistantGroupReaction" (
    "chatId" TEXT NOT NULL,
    "messageId" INTEGER NOT NULL,
    "telegramUserId" TEXT NOT NULL,
    "emojis" TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AssistantGroupReaction_pkey" PRIMARY KEY ("chatId","messageId","telegramUserId")
);
CREATE INDEX "AssistantGroupReaction_chatId_updatedAt_idx" ON "AssistantGroupReaction"("chatId", "updatedAt");
