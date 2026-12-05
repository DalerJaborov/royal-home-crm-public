-- Человеческий темп Шабнам (30.11.2026): рубильник и границы пауз. Константные DEFAULT: мгновенно, данные не трогаются.
ALTER TABLE "Settings" ADD COLUMN "shabnamHumanPacingEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamPacingReactionMinSec" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "Settings" ADD COLUMN "shabnamPacingReactionMaxSec" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "Settings" ADD COLUMN "shabnamPacingPauseMinSec" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "Settings" ADD COLUMN "shabnamPacingPauseMaxSec" INTEGER NOT NULL DEFAULT 7;
ALTER TABLE "Settings" ADD COLUMN "shabnamPacingPauseCapSec" INTEGER NOT NULL DEFAULT 9;
