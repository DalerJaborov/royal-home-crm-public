-- Owner 10.12.2026: «bot stopped answering every client» rings at night too.
ALTER TABLE "PendingDirectorAlert" ADD COLUMN "realtime" BOOLEAN NOT NULL DEFAULT false;
