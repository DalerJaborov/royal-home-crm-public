-- Additive only (28.11.2026): язык последнего сообщения чата, клон голоса сотрудника, отметка предложения клона.
CREATE TABLE "TelegramChatLanguage" (
  "chatId" TEXT NOT NULL,
  "lang" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TelegramChatLanguage_pkey" PRIMARY KEY ("chatId")
);
CREATE TABLE "AgentVoiceClone" (
  "id" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "voiceId" TEXT,
  "name" TEXT NOT NULL DEFAULT 'Ваш голос',
  "lang" TEXT,
  "samplePath" TEXT,
  "sampleSec" INTEGER,
  "consentAt" TIMESTAMP(3),
  "lastUsedAt" TIMESTAMP(3),
  "errorCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AgentVoiceClone_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AgentVoiceClone_agentId_key" ON "AgentVoiceClone"("agentId");
CREATE INDEX "AgentVoiceClone_status_lastUsedAt_idx" ON "AgentVoiceClone"("status", "lastUsedAt");
CREATE TABLE "VoiceCloneOffer" (
  "agentId" TEXT NOT NULL,
  "offeredAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VoiceCloneOffer_pkey" PRIMARY KEY ("agentId")
);
