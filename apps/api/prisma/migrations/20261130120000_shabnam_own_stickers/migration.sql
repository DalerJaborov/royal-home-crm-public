-- Свои стикеры Royal Home (30.11.2026): рубильник (константный DEFAULT, мгновенно) и две НОВЫЕ таблицы. Существующие
-- данные не трогаются.
ALTER TABLE "Settings" ADD COLUMN "shabnamOwnStickersEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "ShabnamStickerMeaning" (
    "id" TEXT NOT NULL,
    "setName" TEXT NOT NULL,
    "file" TEXT NOT NULL,
    "fileUniqueId" TEXT NOT NULL DEFAULT '',
    "fileId" TEXT NOT NULL DEFAULT '',
    "caption" TEXT NOT NULL DEFAULT '',
    "emoji" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "tagsRu" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "tagsTj" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "whenText" TEXT NOT NULL DEFAULT '',
    "tone" TEXT NOT NULL DEFAULT 'neutral',
    "rarity" INTEGER NOT NULL DEFAULT 3,
    "audience" TEXT NOT NULL DEFAULT 'any',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ShabnamStickerMeaning_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ShabnamStickerMeaning_setName_file_key" ON "ShabnamStickerMeaning"("setName", "file");
CREATE INDEX "ShabnamStickerMeaning_fileId_idx" ON "ShabnamStickerMeaning"("fileId");

CREATE TABLE "ShabnamStickerUse" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShabnamStickerUse_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ShabnamStickerUse_chatId_createdAt_idx" ON "ShabnamStickerUse"("chatId", "createdAt");
