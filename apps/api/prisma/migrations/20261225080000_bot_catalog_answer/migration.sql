-- Рубильник «Бот отвечает, что есть в продаже» (24.12.2026, журнал 2026-12-24-bot-answers-questions). ВКЛ по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "botCatalogAnswerEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Номера знакомых, переданные в переписке (ревью #653, п.2, lib/referralLead.ts): сторож номеров их пропускает.
ALTER TABLE "BotConversation" ADD COLUMN "referralPhones" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
