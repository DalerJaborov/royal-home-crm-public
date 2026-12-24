-- Additive (24.12.2026, stream N2, lib/conversationDossier.ts): contact dossier for chats of the customer core.
-- ON by default: a new chat gets its dossier at creation (INSERT, no binding revision change), an old chat after the turn.
ALTER TABLE "Settings" ADD COLUMN "chatDossierEnabled" BOOLEAN NOT NULL DEFAULT true;
