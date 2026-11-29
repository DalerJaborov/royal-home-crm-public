-- Полное отключение сотрудника: журнал шагов и повтор недоделанного (lib/staffAccessRevocation.ts).
CREATE TABLE "StaffAccessRevocation" (
    "agentId" TEXT NOT NULL,
    "agentName" TEXT NOT NULL,
    "telegramUserId" TEXT,
    "sipExtension" TEXT,
    "permanentBan" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "steps" JSONB NOT NULL DEFAULT '{}',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "actorId" TEXT,
    "directorNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StaffAccessRevocation_pkey" PRIMARY KEY ("agentId")
);
CREATE INDEX "StaffAccessRevocation_status_nextRetryAt_idx" ON "StaffAccessRevocation"("status", "nextRetryAt");

-- Группы цепочки новичка по порядку (первая — Академия): lib/newcomerChain.ts, lib/telegramWorkGroups.ts.
ALTER TABLE "Settings" ADD COLUMN "newcomerGroupChatIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
