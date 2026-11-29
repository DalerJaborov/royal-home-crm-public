-- Шабнам «живая коллега», этап 3 (28.11.2026): сама подключает людей в группе. Только новые колонки и индекс.
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupSmartLinkEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AssistantTelegramLinkOffer" ADD COLUMN "groupCode" TEXT;
ALTER TABLE "AssistantTelegramLinkOffer" ADD COLUMN "groupCodeExpiresAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "AssistantTelegramLinkOffer_groupCode_key" ON "AssistantTelegramLinkOffer"("groupCode");
ALTER TABLE "AssistantGroupPerson" ADD COLUMN "hintMessageId" INTEGER;
ALTER TABLE "AssistantGroupPerson" ADD COLUMN "hintDeleteAt" TIMESTAMP(3);
