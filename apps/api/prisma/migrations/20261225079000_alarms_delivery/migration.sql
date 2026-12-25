-- Тревоги доходят, упавшая задача не молчит (25.12.2026, аудит CRM часть 5, №3, 4, 7, 8, 19).
-- Только новые колонки: пустые или со значением по умолчанию. Ни одна существующая строка не переписывается.
ALTER TABLE "PendingDirectorAlert" ADD COLUMN "pushAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "PendingDirectorAlert" ADD COLUMN "nextPushAt" TIMESTAMP(3);
ALTER TABLE "PendingDirectorAlert" ADD COLUMN "deliveredVia" TEXT;
ALTER TABLE "CronHeartbeat" ADD COLUMN "failingSince" TIMESTAMP(3);
ALTER TABLE "CallbackRequest" ADD COLUMN "lastDialAt" TIMESTAMP(3);
ALTER TABLE "CallbackRequest" ADD COLUMN "dialAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SomonMonitor" ADD COLUMN "sourceStoppedAt" TIMESTAMP(3);
ALTER TABLE "SomonMonitor" ADD COLUMN "sourceStopReason" TEXT;
ALTER TABLE "Client" ADD COLUMN "reactivationAttemptAt" TIMESTAMP(3);
