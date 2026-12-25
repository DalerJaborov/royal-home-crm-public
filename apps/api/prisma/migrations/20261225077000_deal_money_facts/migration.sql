-- Деньги сделки: курс закрытия и сумма выплаты (25.12.2026, аудит CRM часть 3, №3 и №4).
-- Только новые пустые колонки: ни одна существующая строка не меняется.
-- exchangeRate пуст у старых сделок: сомони считаются как раньше, доллары без курса отчёт называет отдельно.
-- realtorPayoutAmount пуст у старых выплат: экран говорит «сумма не записана».
ALTER TABLE "Deal" ADD COLUMN "exchangeRate" DECIMAL(65,30);
ALTER TABLE "Deal" ADD COLUMN "realtorPayoutAmount" DECIMAL(65,30);
ALTER TABLE "Deal" ADD COLUMN "realtorPayoutCurrency" "Currency";
ALTER TABLE "Deal" ADD COLUMN "realtorPayoutToId" TEXT;
