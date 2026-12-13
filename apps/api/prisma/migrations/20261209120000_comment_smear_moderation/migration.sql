-- Клевета и чужая реклама под постами (09.12.2026, lib/publicCommentAbuse.ts).
-- 1) Рубильник, по умолчанию включён.
ALTER TABLE "Settings" ADD COLUMN "commentSmearModerationEnabled" BOOLEAN NOT NULL DEFAULT true;
-- 2) Две новые категории модерации в журнале действий ядра. Ограничение заменяется
--    расширенным; существующие строки ему уже удовлетворяют.
ALTER TABLE "CustomerPublicEffect" DROP CONSTRAINT "CustomerPublicEffect_category_check";
ALTER TABLE "CustomerPublicEffect" ADD CONSTRAINT "CustomerPublicEffect_category_check"
  CHECK ("category" IN ('spam','abuse','agency_ad','seller_ad','smear','foreign_ad'));
