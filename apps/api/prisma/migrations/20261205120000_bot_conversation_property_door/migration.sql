-- Объект разговора — одна дверь (05.12.2026, lib/conversationProperty.ts, lib/leadPropertyCorrection.ts).
-- Срок годности рекламы для объекта разговора: 7 дней после остановки объявления.
ALTER TABLE "Settings" ADD COLUMN "botStaleAdPropertyDays" INTEGER NOT NULL DEFAULT 7;
-- Клиент уточнил объект после заявки — заявка хозяину уточнённого объекта (ВКЛ).
ALTER TABLE "Settings" ADD COLUMN "botLeadOwnerCorrectionEnabled" BOOLEAN NOT NULL DEFAULT true;
