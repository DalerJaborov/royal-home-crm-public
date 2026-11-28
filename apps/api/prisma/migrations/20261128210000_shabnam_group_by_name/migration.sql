-- Шабнам отзывается на имя в любом месте фразы (28.11.2026): рубильник, ВКЛ по умолчанию.
-- Только новая колонка, существующие данные не меняются.
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupByNameEnabled" BOOLEAN NOT NULL DEFAULT true;
