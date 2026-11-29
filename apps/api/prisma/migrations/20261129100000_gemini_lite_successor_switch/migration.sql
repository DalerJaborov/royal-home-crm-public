-- ДЕШЁВАЯ МОДЕЛЬ-ПРЕЕМНИК (29.11.2026, журнал docs/journal/2026-11-29-embeddings-stage0.md).
--
-- Только рубильник (реестр packages/shared/src/automationSwitches.ts). ADD COLUMN с константным DEFAULT —
-- мгновенный в PostgreSQL 11+, таблица не переписывается. false = как раньше (gemini-3.1-flash-lite)
-- до проверки качества преемника gemini-3.5-flash-lite.

ALTER TABLE "Settings" ADD COLUMN "geminiLiteSuccessorEnabled" BOOLEAN NOT NULL DEFAULT false;
