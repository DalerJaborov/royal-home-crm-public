-- Переписка Шабнам как у обычного человека (06.12.2026): только рубильник, данные не трогаются.
ALTER TABLE "Settings" ADD COLUMN "shabnamCasualChatEnabled" BOOLEAN NOT NULL DEFAULT true;
