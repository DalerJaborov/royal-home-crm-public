-- Рубильник «Бот отвечает, что есть в продаже» (24.12.2026, журнал 2026-12-24-bot-answers-questions). ВКЛ по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "botCatalogAnswerEnabled" BOOLEAN NOT NULL DEFAULT true;
