-- Разбор звонков от Шабнам: по умолчанию одной сводкой раз в день.
ALTER TABLE "Settings" ADD COLUMN "shabnamCallCoachMode" TEXT NOT NULL DEFAULT 'daily';
