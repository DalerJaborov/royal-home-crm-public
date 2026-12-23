-- Бесплатный гайд в WhatsApp и Facebook Messenger сразу, без подписки (решение владельца 23.12.2026).
-- Только добавляет: два рубильника кампании (ВКЛ по умолчанию) и канал выдачи. Все прежние выдачи — Instagram,
-- им и ставится умолчание; ни одна строка не теряется и не переписывается.
-- Без простоя: ADD COLUMN с постоянным умолчанием в Postgres 11+ — правка только каталога, таблица не переписывается.
-- Таблица выдач маленькая (сотни строк), поэтому обычный CREATE UNIQUE INDEX в транзакции миграции — доли секунды.
-- Старый код во время выката совместим: его вставки получают channel='INSTAGRAM', а ON CONFLICT без цели
-- (createMany skipDuplicates) работает с новым ключом так же.
ALTER TABLE "LeadMagnetCampaign"
  ADD COLUMN "deliverInWhatsapp" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "deliverInFacebook" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "LeadMagnetDelivery" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'INSTAGRAM';

-- Один человек в одной кампании — теперь в своём канале: номер WhatsApp и IGSID не одно и то же.
CREATE UNIQUE INDEX "LeadMagnetDelivery_campaignId_channel_igUserId_key" ON "LeadMagnetDelivery"("campaignId", "channel", "igUserId");
DROP INDEX "LeadMagnetDelivery_campaignId_igUserId_key";
