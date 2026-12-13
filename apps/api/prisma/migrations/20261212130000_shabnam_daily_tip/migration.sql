-- Совет и мысль дня от Шабнам в группу команды (12.12.2026): только рубильник, данные не трогаются.
ALTER TABLE "Settings" ADD COLUMN "shabnamDailyTipEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupPrivateMemoryEnabled" BOOLEAN NOT NULL DEFAULT false;
