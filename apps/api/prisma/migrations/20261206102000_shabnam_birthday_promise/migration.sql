-- День рождения: отметка о смене даты. Шабнам: проверка обещаний.
ALTER TABLE "Agent" ADD COLUMN "birthDateChangedAt" TIMESTAMP(3);
ALTER TABLE "Settings" ADD COLUMN "shabnamPromiseGuardEnabled" BOOLEAN NOT NULL DEFAULT true;
