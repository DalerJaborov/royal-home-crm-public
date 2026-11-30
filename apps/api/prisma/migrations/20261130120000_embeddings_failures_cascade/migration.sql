-- Эмбеддинги, ревью 30.11.2026: отказы Google по записям (повторы с задержкой) и внешние ключи с каскадом у векторов.
CREATE TABLE "EmbeddingFailure" (
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "retryAfter" TIMESTAMP(3) NOT NULL,
    "lastError" TEXT NOT NULL DEFAULT '',
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmbeddingFailure_pkey" PRIMARY KEY ("kind", "refId", "model")
);
CREATE INDEX "EmbeddingFailure_retryAfter_idx" ON "EmbeddingFailure"("retryAfter");

-- Сироты (клиент/объект уже удалены окончательно) — убрать до внешнего ключа.
DELETE FROM "SemanticEmbedding" WHERE "clientId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Client" c WHERE c."id" = "SemanticEmbedding"."clientId");
DELETE FROM "SemanticEmbedding" WHERE "propertyId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Property" p WHERE p."id" = "SemanticEmbedding"."propertyId");
ALTER TABLE "SemanticEmbedding" ADD CONSTRAINT "SemanticEmbedding_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SemanticEmbedding" ADD CONSTRAINT "SemanticEmbedding_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE CASCADE ON UPDATE CASCADE;
