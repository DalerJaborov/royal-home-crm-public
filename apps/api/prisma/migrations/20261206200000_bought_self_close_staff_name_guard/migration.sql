-- Разбор заявки 03.12.2026, вторая часть (06.12.2026): два рубильника, оба ВКЛ (это починка).
-- Имя сотрудника из разговора не пишется клиенту (ai/staffNameGuard.ts).
ALTER TABLE "Settings" ADD COLUMN "cardFillStaffNameGuardEnabled" BOOLEAN NOT NULL DEFAULT true;
-- «Клиент купил сам»: отказ до показа, подсказка со звонка, автоподбор молчит (lib/clientRefuse.ts, lib/explicitRefusalDetector.ts, lib/matchPolicy.ts).
ALTER TABLE "Settings" ADD COLUMN "boughtSelfCloseEnabled" BOOLEAN NOT NULL DEFAULT true;
