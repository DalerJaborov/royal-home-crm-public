-- «Голосовые Шабнам на русском как из жизни» (29.11.2026): рубильник, по умолчанию ВЫКЛ (владелец 06.12.2026: включить после прослушивания образцов). Только ADD COLUMN с DEFAULT.
ALTER TABLE "Settings" ADD COLUMN "shabnamAmbientVoiceRuEnabled" BOOLEAN NOT NULL DEFAULT false;
