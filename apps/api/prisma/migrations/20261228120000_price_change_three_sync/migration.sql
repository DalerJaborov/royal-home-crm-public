-- Смена цены: цена на обложке и два рубильника (28.12.2026). Только добавление колонок, без перезаписи строк.
ALTER TABLE "Property" ADD COLUMN "socialCoverPriceTjs" INTEGER;
ALTER TABLE "Settings" ADD COLUMN "priceChangeCoverRefreshEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "priceChangeCheckEnabled" BOOLEAN NOT NULL DEFAULT true;
-- Цена на картинке ролика — по кадрам самого ролика, кэш на путь ролика.
ALTER TABLE "Property" ADD COLUMN "clipFramePriceFor" TEXT;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceStatus" TEXT;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceAmount" INTEGER;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceCurrency" TEXT;
ALTER TABLE "Property" ADD COLUMN "clipFramePriceCheckedAt" TIMESTAMP(3);
ALTER TABLE "Settings" ADD COLUMN "priceChangeAutoRemakeEnabled" BOOLEAN NOT NULL DEFAULT true;
-- Ревью #678: цена обложки в валюте объекта, кому ушло задание без файлов, суточный предел автоперемонтажей,
-- перемонтаж и история цены без сотрудника (сама CRM, сайт).
ALTER TABLE "Property" ADD COLUMN "socialCoverPriceSource" TEXT;
ALTER TABLE "Property" ADD COLUMN "videoHandoffTextTaskToId" TEXT;
ALTER TABLE "Settings" ADD COLUMN "priceChangeAutoRemakeDailyLimit" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "VideoRemakeRequest" ALTER COLUMN "requestedById" DROP NOT NULL;
ALTER TABLE "PriceChange" ALTER COLUMN "changedById" DROP NOT NULL;
ALTER TABLE "PriceChange" ADD COLUMN "source" TEXT;
