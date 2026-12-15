-- Свободные ролики: потолок в сутки на аккаунт, наборы адресов, автопауза аккаунта (15.12.2026).
ALTER TABLE "Settings" ADD COLUMN "socialVideoDailyCapEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "socialVideoDailyCapPerAccount" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "Settings" ADD COLUMN "socialVideoDestinationSets" JSONB;
ALTER TABLE "Settings" ADD COLUMN "socialVideoAccountPauses" JSONB;
