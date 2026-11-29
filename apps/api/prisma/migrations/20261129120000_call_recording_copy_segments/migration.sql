-- Записи звонков (29.11.2026): своя копия аудио, время фраз расшифровки, выключатели. Только новые таблицы и колонки
-- со значениями по умолчанию: существующие строки не меняются.
ALTER TABLE "Settings" ADD COLUMN "callRecordingLocalCopyEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "callRecordingBackfillEnabled" BOOLEAN NOT NULL DEFAULT false;
-- Время фраз — выключено до живой проверки на ключе стенда (ревью PR #551, решение владельца).
ALTER TABLE "Settings" ADD COLUMN "callTranscriptTimestampsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Settings" ADD COLUMN "callSegmentsDailyPerAgent" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "Settings" ADD COLUMN "callSegmentsDailyTotal" INTEGER NOT NULL DEFAULT 100;
ALTER TABLE "Settings" ADD COLUMN "shabnamCallRecordsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamExplainPropertyEnabled" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "CallRecordingCopy" (
    "id" TEXT NOT NULL,
    "interactionId" TEXT NOT NULL,
    "storagePath" TEXT,
    "sourcePath" TEXT NOT NULL,
    "format" TEXT,
    "bytes" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "failedAt" TIMESTAMP(3),
    "failReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CallRecordingCopy_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CallRecordingCopy_interactionId_key" ON "CallRecordingCopy"("interactionId");
CREATE INDEX "CallRecordingCopy_createdAt_idx" ON "CallRecordingCopy"("createdAt");
ALTER TABLE "CallRecordingCopy" ADD CONSTRAINT "CallRecordingCopy_interactionId_fkey" FOREIGN KEY ("interactionId") REFERENCES "Interaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CallTranscriptSegments" (
    "id" TEXT NOT NULL,
    "interactionId" TEXT NOT NULL,
    "segments" JSONB NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CallTranscriptSegments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CallTranscriptSegments_interactionId_key" ON "CallTranscriptSegments"("interactionId");
ALTER TABLE "CallTranscriptSegments" ADD CONSTRAINT "CallTranscriptSegments_interactionId_fkey" FOREIGN KEY ("interactionId") REFERENCES "Interaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CallSegmentsRequest" (
    "id" TEXT NOT NULL,
    "interactionId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CallSegmentsRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CallSegmentsRequest_createdAt_idx" ON "CallSegmentsRequest"("createdAt");
CREATE INDEX "CallSegmentsRequest_agentId_createdAt_idx" ON "CallSegmentsRequest"("agentId", "createdAt");
