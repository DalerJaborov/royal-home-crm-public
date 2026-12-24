-- Additive (24.12.2026): "press one" for the agent in the outbound redial (lib/telephony/redialPressOne.ts).
-- Settings: mode off | pilot | all (default off = no behaviour change) and the pilot staff list.
ALTER TABLE "Settings" ADD COLUMN "outboundRedialPressOne" TEXT NOT NULL DEFAULT 'off';
ALTER TABLE "Settings" ADD COLUMN "outboundRedialPressOneAgentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
-- Settings has a single row: a plain CHECK is cheap here.
ALTER TABLE "Settings" ADD CONSTRAINT "Settings_outboundRedialPressOne_check"
  CHECK ("outboundRedialPressOne" IN ('off', 'pilot', 'all'));
-- Interaction: station fact "the agent pressed 1" (true) / "did not press, the client was not dialled" (false);
-- NULL for every call without the prompt. Nullable without default: metadata-only, no table rewrite.
ALTER TABLE "Interaction" ADD COLUMN "agentConfirmed" BOOLEAN;
