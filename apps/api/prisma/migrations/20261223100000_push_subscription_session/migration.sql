-- Подписка на уведомления привязана к сеансу устройства (nullable: старые строки остаются,
-- их привязывает следующее открытие CRM). Только добавление колонки и индекса, без простоя.
ALTER TABLE "PushSubscription" ADD COLUMN "sessionId" TEXT;
CREATE INDEX "PushSubscription_sessionId_idx" ON "PushSubscription"("sessionId");
