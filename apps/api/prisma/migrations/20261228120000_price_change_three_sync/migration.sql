-- Смена цены: цена на обложке и два рубильника (28.12.2026). Только добавление колонок, без перезаписи строк.
ALTER TABLE "Property" ADD COLUMN "socialCoverPriceTjs" INTEGER;
ALTER TABLE "Settings" ADD COLUMN "priceChangeCoverRefreshEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "priceChangeCheckEnabled" BOOLEAN NOT NULL DEFAULT true;
-- Цена на картинке ролика — по кадрам самого ролика, кэш на путь ролика.
ALTER TABLE "Property" ADD COLUMN "clipFramePriceFor" TEXT;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceStatus" TEXT;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceTjs" INTEGER;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceCheckedAt" TIMESTAMP(3);
ALTER TABLE "Settings" ADD COLUMN "priceChangeAutoRemakeEnabled" BOOLEAN NOT NULL DEFAULT true;
