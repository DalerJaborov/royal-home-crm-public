-- Шабнам «живая коллега», этап 1 (28.11.2026): шесть рубильников, все ВКЛ по умолчанию.
-- Только новые колонки, существующие данные не меняются.
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupPrivacyStrictEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamKnowledgeLeadersOnlyEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupQuietSmartEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupMentionReplyEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamPersonaEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamHumanTextEnabled" BOOLEAN NOT NULL DEFAULT true;
