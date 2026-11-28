-- Шабнам «живая коллега», этап 2 (28.11.2026): слышит и видит всё в группе. ВКЛ по умолчанию, данные не меняются.
ALTER TABLE "Settings" ADD COLUMN "shabnamGroupHearSeeEnabled" BOOLEAN NOT NULL DEFAULT true;
