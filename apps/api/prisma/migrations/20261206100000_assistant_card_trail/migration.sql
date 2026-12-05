-- Карточки Шабнам: где карточка в Telegram и отметка «о сроке уже сказано».
ALTER TABLE "AssistantAction" ADD COLUMN "cardChatId" TEXT;
ALTER TABLE "AssistantAction" ADD COLUMN "cardMessageId" INTEGER;
ALTER TABLE "AssistantAction" ADD COLUMN "cardIsPhoto" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AssistantAction" ADD COLUMN "cardExpiryNotedAt" TIMESTAMP(3);
