-- Записи разговоров забирать после сжатия станцией в mp3 (07.12.2026, журнал 2026-12-07-recordings-mp3-probe). ВКЛ по умолчанию.
ALTER TABLE "Settings" ADD COLUMN "recordingsWaitMp3Enabled" BOOLEAN NOT NULL DEFAULT true;
