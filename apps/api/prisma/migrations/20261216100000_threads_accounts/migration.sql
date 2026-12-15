-- Дополнительные аккаунты Threads для свободных роликов (16.12.2026).
CREATE TABLE "ThreadsAccount" (
    "id" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "username" TEXT,
    "avatarUrl" TEXT,
    "token" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3),
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ThreadsAccount_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ThreadsAccount_externalId_key" ON "ThreadsAccount"("externalId");
