-- Эмбеддинги 2, этап 1 (29.11.2026, журнал 2026-11-29-embeddings-stage1).
-- Второй вектор объекта (gemini-embedding-2) рядом с прежним: пространства моделей несовместимы.
-- Только добавление колонок с умолчанием — без переписывания таблицы и без блокировки на заметное время.
ALTER TABLE "Property" ADD COLUMN "embeddingV2" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
ALTER TABLE "Property" ADD COLUMN "embeddingV2UpdatedAt" TIMESTAMP(3);
ALTER TABLE "Property" ADD COLUMN "embeddingV2TextHash" TEXT;

-- Рубильники (реестр packages/shared/src/automationSwitches.ts).
ALTER TABLE "Settings" ADD COLUMN "embeddingModelV2Enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Settings" ADD COLUMN "embeddingReindexEnabled" BOOLEAN NOT NULL DEFAULT true;
