-- Постоянные фразы станции (19.12.2026, автодозвон «сначала клиент»): только новая таблица.
CREATE TABLE "StationPrompt" (
    "key" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "stationDigest" TEXT,
    "stationFetchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StationPrompt_pkey" PRIMARY KEY ("key")
);

CREATE UNIQUE INDEX "StationPrompt_fileName_key" ON "StationPrompt"("fileName");
