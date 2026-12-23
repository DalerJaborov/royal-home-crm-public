-- Google отказал в оплате ИИ (HTTP 402/403): клиенту одна короткая фраза без ИИ, людям сигнал. ВКЛ по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "botProviderRefusedLineEnabled" BOOLEAN NOT NULL DEFAULT true;
