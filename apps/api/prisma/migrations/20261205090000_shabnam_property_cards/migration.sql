-- Шабнам присылает объекты карточками (29.11 и 05.12.2026). Только добавляет: две настройки-рубильника, число
-- карточек за раз и таблицу очереди «ещё».
ALTER TABLE "Settings" ADD COLUMN "shabnamPropertyCardsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamPropertyCardsCount" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "Settings" ADD COLUMN "shabnamPropertyVoiceIntroEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "ShabnamPropertyPage" (
    "id" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "threadId" INTEGER,
    "groupRegisteredAt" TIMESTAMP(3),
    "lang" TEXT NOT NULL,
    "portion" INTEGER NOT NULL,
    "rest" JSONB NOT NULL,
    "filters" JSONB,
    "capped" BOOLEAN NOT NULL DEFAULT false,
    "shownIds" TEXT[],
    "step" INTEGER NOT NULL DEFAULT 0,
    "claimedAt" TIMESTAMP(3),
    "requestMessageId" INTEGER,
    "verbalUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShabnamPropertyPage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ShabnamPropertyPage_scopeKey_createdAt_idx" ON "ShabnamPropertyPage"("scopeKey", "createdAt");
