-- Additive (24.12.2026): a call answered by a robot (the agent's call-screening assistant or the client's voicemail)
-- is not a conversation. Set once by lib/telephony/robotAnsweredSettle.ts from the transcript; NULL = a person answered
-- (or unknown, as for every call before this change). Values: 'agent' | 'client' | 'unknown' (which side's robot).
ALTER TABLE "Interaction" ADD COLUMN "answeredByRobot" TEXT;
ALTER TABLE "Interaction" ADD CONSTRAINT "Interaction_answeredByRobot_check" CHECK ("answeredByRobot" IS NULL OR "answeredByRobot" IN ('agent', 'client', 'unknown'));
