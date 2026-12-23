-- Удалять объявление продавца, если Meta отказала его скрыть (охота 22.12.2026, lib/customerPublicModeration.ts).
-- Удаление необратимо, поэтому рубильник по умолчанию ВЫКЛЮЧЕН.
ALTER TABLE "Settings" ADD COLUMN "commentDeleteAfterRefusedHideEnabled" BOOLEAN NOT NULL DEFAULT false;
