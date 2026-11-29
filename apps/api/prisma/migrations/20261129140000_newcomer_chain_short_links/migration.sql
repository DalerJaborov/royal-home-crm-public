-- Цепочка новичка и укоротитель ссылок (director-control, этап 2, 29.11.2026).
ALTER TABLE "Settings" ADD COLUMN "welcomeChainEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "smsShortLinksEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "ShortLink" (
    "code" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "agentId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "lastClickAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShortLink_pkey" PRIMARY KEY ("code")
);
CREATE INDEX "ShortLink_expiresAt_idx" ON "ShortLink"("expiresAt");

CREATE TABLE "NewcomerOnboarding" (
    "agentId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "groupIndex" INTEGER NOT NULL DEFAULT 0,
    "smsCount" INTEGER NOT NULL DEFAULT 0,
    "smsSentAt" TIMESTAMP(3),
    "shortUrl" TEXT,
    "linkedAt" TIMESTAMP(3),
    "stepAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reminderSentAt" TIMESTAMP(3),
    "doneAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "NewcomerOnboarding_pkey" PRIMARY KEY ("agentId")
);
CREATE INDEX "NewcomerOnboarding_status_stepAt_idx" ON "NewcomerOnboarding"("status", "stepAt");
