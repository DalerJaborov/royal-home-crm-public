-- Решение владельца 16.12.2026: потолок роликов в сутки на аккаунт не нужен. Выключаем, рубильник в настройках остаётся.
ALTER TABLE "Settings" ALTER COLUMN "socialVideoDailyCapEnabled" SET DEFAULT false;
UPDATE "Settings" SET "socialVideoDailyCapEnabled" = false;
