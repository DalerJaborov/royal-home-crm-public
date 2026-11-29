-- Защищённая учётка владельца (29.11.2026): флаг ставится только скриптом mark-owner-account.ts.
ALTER TABLE "Agent" ADD COLUMN "isOwner" BOOLEAN NOT NULL DEFAULT false;
