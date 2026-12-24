-- Только добавление колонки со значением по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "marketBuyerAgenciesBelow" BOOLEAN NOT NULL DEFAULT true;
