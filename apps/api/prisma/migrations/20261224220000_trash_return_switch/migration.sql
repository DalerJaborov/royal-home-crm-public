-- Additive (24.12.2026, stream P2, lib/trashReturn.ts): a client whose card is in the Trash writes again into the same chat.
-- ON by default: after the bot's reply the card comes back by itself through the one restore door (lib/restoreClient.ts).
ALTER TABLE "Settings" ADD COLUMN "trashReturnOnMessageEnabled" BOOLEAN NOT NULL DEFAULT true;
