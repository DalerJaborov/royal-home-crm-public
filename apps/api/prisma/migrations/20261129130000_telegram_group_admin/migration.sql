-- Группы Telegram через Шабнам (director-control, 29.11.2026): приглашения на одного человека,
-- номера своих сообщений в группах (удалить, закрепить), права бота по последней проверке.
CREATE TABLE "TelegramGroupInvite" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "expectedUserId" TEXT NOT NULL,
    "inviteLink" TEXT NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'manual',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdById" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "joinedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TelegramGroupInvite_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TelegramGroupInvite_inviteLink_key" ON "TelegramGroupInvite"("inviteLink");
CREATE INDEX "TelegramGroupInvite_chatId_status_idx" ON "TelegramGroupInvite"("chatId", "status");
CREATE INDEX "TelegramGroupInvite_agentId_status_idx" ON "TelegramGroupInvite"("agentId", "status");

CREATE TABLE "TelegramGroupBotMessage" (
    "chatId" TEXT NOT NULL,
    "messageId" INTEGER NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TelegramGroupBotMessage_pkey" PRIMARY KEY ("chatId", "messageId")
);
CREATE INDEX "TelegramGroupBotMessage_sentAt_idx" ON "TelegramGroupBotMessage"("sentAt");

CREATE TABLE "TelegramGroupBotRights" (
    "chatId" TEXT NOT NULL,
    "title" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "isAdmin" BOOLEAN NOT NULL DEFAULT false,
    "canInvite" BOOLEAN NOT NULL DEFAULT false,
    "canRestrict" BOOLEAN NOT NULL DEFAULT false,
    "canDelete" BOOLEAN NOT NULL DEFAULT false,
    "canPin" BOOLEAN NOT NULL DEFAULT false,
    "missing" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "error" TEXT,
    "notifiedKey" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TelegramGroupBotRights_pkey" PRIMARY KEY ("chatId")
);
