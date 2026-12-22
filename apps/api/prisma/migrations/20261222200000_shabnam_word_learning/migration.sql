-- Шабнам запоминает поправки слов от коллег (22.12.2026): только рубильник, данные не трогаются.
ALTER TABLE "Settings" ADD COLUMN "shabnamWordLearningEnabled" BOOLEAN NOT NULL DEFAULT true;
