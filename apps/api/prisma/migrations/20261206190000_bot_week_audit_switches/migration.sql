-- Аудит недели бота и звонков (06.12.2026, журнал 2026-12-06-bot-week-audit): два рубильника, оба ВКЛ по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "missedCallDutyTaskEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "callSummaryWithoutAgentEnabled" BOOLEAN NOT NULL DEFAULT true;
