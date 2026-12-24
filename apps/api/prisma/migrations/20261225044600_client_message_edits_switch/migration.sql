-- Switch (24.12.2026): edit processing, the Graph reconcile of edits and the Meta subscription to edit fields stay OFF
-- until a manager turns this on (packages/shared/src/automationSwitches.ts).
ALTER TABLE "Settings" ADD COLUMN IF NOT EXISTS "clientMessageEditsEnabled" BOOLEAN NOT NULL DEFAULT false;
