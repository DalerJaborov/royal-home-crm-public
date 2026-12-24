-- Additive only (24.12.2026): the "Academy" step of the newcomer chain (lib/academyInvite.ts, lib/newcomerChain.ts).
-- The switch is ON by default; academySentAt is NULL for everyone, so a newcomer who is past the step already only gets
-- the Academy link if the director asks for it (send_academy_invite) or the chain runs again for them.
ALTER TABLE "Settings" ADD COLUMN "newcomerAcademyStepEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "NewcomerOnboarding" ADD COLUMN "academySentAt" TIMESTAMP(3);
