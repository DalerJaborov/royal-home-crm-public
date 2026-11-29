-- «Голосовые Шабнам на таджикском как из жизни» (29.11.2026): рубильник, по умолчанию ВКЛ. Только ADD COLUMN с DEFAULT.
ALTER TABLE "Settings" ADD COLUMN "shabnamAmbientVoiceEnabled" BOOLEAN NOT NULL DEFAULT true;
