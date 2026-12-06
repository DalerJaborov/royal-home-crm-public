-- «Живой голос Шабнам» (29.11.2026): рубильник, по умолчанию ВКЛ. Только ADD COLUMN с DEFAULT.
ALTER TABLE "Settings" ADD COLUMN "shabnamWarmVoiceEnabled" BOOLEAN NOT NULL DEFAULT true;
