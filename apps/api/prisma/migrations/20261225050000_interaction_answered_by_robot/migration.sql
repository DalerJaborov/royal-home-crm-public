-- Additive (24.12.2026): a call answered by a robot (a call-screening assistant or voicemail) is not a conversation.
-- "answeredByRobot" is set once by lib/telephony/robotAnsweredSettle.ts from the transcript; NULL = a person answered (or
-- unknown, as for every call before this change, or an agent recorded a real conversation afterwards). 'client' = the
-- client's robot (station facts rule out the agent's side), 'unknown' = the side cannot be told, 'agent' = reserved.
-- "agentLeg" is the station fact the side is decided by: where the station rang the agent ('mobile' | 'extension').
ALTER TABLE "Interaction" ADD COLUMN "answeredByRobot" TEXT;
ALTER TABLE "Interaction" ADD COLUMN "agentLeg" TEXT;
-- NOT VALID + VALIDATE: no full-table scan under ACCESS EXCLUSIVE; the new columns are NULL everywhere.
ALTER TABLE "Interaction" ADD CONSTRAINT "Interaction_answeredByRobot_check"
  CHECK ("answeredByRobot" IS NULL OR "answeredByRobot" IN ('agent', 'client', 'unknown')) NOT VALID;
ALTER TABLE "Interaction" VALIDATE CONSTRAINT "Interaction_answeredByRobot_check";
ALTER TABLE "Interaction" ADD CONSTRAINT "Interaction_agentLeg_check"
  CHECK ("agentLeg" IS NULL OR "agentLeg" IN ('mobile', 'extension')) NOT VALID;
ALTER TABLE "Interaction" VALIDATE CONSTRAINT "Interaction_agentLeg_check";
