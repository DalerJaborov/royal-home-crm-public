-- Роли Шабнам «мозг компании» (28.11.2026): рубильники (все ВКЛ), стикеры, группа команды,
-- подписки словами, снимок просмотров роликов, журнал групповых сообщений. Только новое, данные не меняются.
ALTER TABLE "Settings" ADD COLUMN "shabnamBrainAccessEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamDailyRecapEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamCallCoachEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamPropertyWatchEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamAdBurnEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamCelebrateEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamVideoStatsSnapshotEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamMarketCardsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamMarketMatchEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamPromisesEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamShowingBriefEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamLostClientsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupVoiceEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamCelebrationStickers" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Settings" ADD COLUMN "shabnamTeamGroupChatId" TEXT;

CREATE TABLE "ShabnamSubscription" (
    "agentId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ShabnamSubscription_pkey" PRIMARY KEY ("agentId","topic")
);
CREATE INDEX "ShabnamSubscription_topic_enabled_idx" ON "ShabnamSubscription"("topic", "enabled");
ALTER TABLE "ShabnamSubscription" ADD CONSTRAINT "ShabnamSubscription_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "VideoStatsDaily" (
    "id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "postKey" TEXT NOT NULL,
    "propertyId" TEXT,
    "shortId" INTEGER,
    "title" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "views" INTEGER,
    "likes" INTEGER,
    "comments" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VideoStatsDaily_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "VideoStatsDaily_day_postKey_channel_key" ON "VideoStatsDaily"("day", "postKey", "channel");
CREATE INDEX "VideoStatsDaily_postKey_channel_day_idx" ON "VideoStatsDaily"("postKey", "channel", "day");
CREATE INDEX "VideoStatsDaily_day_idx" ON "VideoStatsDaily"("day");

CREATE TABLE "ShabnamGroupPost" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "messageId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShabnamGroupPost_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ShabnamGroupPost_dedupKey_key" ON "ShabnamGroupPost"("dedupKey");
CREATE INDEX "ShabnamGroupPost_kind_createdAt_idx" ON "ShabnamGroupPost"("kind", "createdAt");

CREATE TABLE "ShabnamPromise" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "messageId" INTEGER,
    "quote" TEXT NOT NULL,
    "what" TEXT NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "doneAt" TIMESTAMP(3),
    "remindedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShabnamPromise_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ShabnamPromise_chatId_messageId_key" ON "ShabnamPromise"("chatId", "messageId");
CREATE INDEX "ShabnamPromise_doneAt_remindedAt_dueAt_idx" ON "ShabnamPromise"("doneAt", "remindedAt", "dueAt");
CREATE INDEX "ShabnamPromise_agentId_createdAt_idx" ON "ShabnamPromise"("agentId", "createdAt");
ALTER TABLE "ShabnamPromise" ADD CONSTRAINT "ShabnamPromise_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ImageHashCache" (
    "key" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImageHashCache_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "ImageHashCache_createdAt_idx" ON "ImageHashCache"("createdAt");

ALTER TABLE "Settings" ADD COLUMN "shabnamPhotoAiEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PropertyMarketMatch" ADD COLUMN "aiCheckedAt" TIMESTAMP(3);
ALTER TABLE "PropertyMarketMatch" ADD COLUMN "aiVerdict" TEXT;
ALTER TABLE "PropertyMarketMatch" ADD COLUMN "aiConfidence" INTEGER;
CREATE INDEX "PropertyMarketMatch_aiCheckedAt_idx" ON "PropertyMarketMatch"("aiCheckedAt");
