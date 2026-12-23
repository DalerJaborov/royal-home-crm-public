-- Источник запроса кода входа: пределы выдачи и попыток считаются раздельно для знакомого
-- устройства и незнакомого. Только колонка (nullable) и индекс, без простоя.
ALTER TABLE "LoginSmsCode" ADD COLUMN "source" TEXT;
CREATE INDEX "LoginSmsCode_agentId_source_createdAt_idx" ON "LoginSmsCode"("agentId", "source", "createdAt");
