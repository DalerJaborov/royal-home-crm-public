-- Эмбеддинги, этап 2 (29.11.2026, журнал 2026-11-29-embeddings-stage2): общее хранилище векторов и рубильники.
CREATE TABLE "SemanticEmbedding" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "clientId" TEXT,
    "propertyId" TEXT,
    "model" TEXT NOT NULL,
    "textHash" TEXT NOT NULL,
    "embedding" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SemanticEmbedding_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SemanticEmbedding_kind_refId_model_key" ON "SemanticEmbedding"("kind", "refId", "model");
CREATE INDEX "SemanticEmbedding_kind_model_idx" ON "SemanticEmbedding"("kind", "model");
CREATE INDEX "SemanticEmbedding_clientId_idx" ON "SemanticEmbedding"("clientId");
CREATE INDEX "SemanticEmbedding_propertyId_idx" ON "SemanticEmbedding"("propertyId");

ALTER TABLE "Settings" ADD COLUMN "shabnamSemanticPropertiesEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "shabnamSemanticKnowledgeEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "botSemanticPropertiesEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "crmSemanticSearchEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "semanticConversationSearchEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "similarClientsHintEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "propertyPhotoEmbeddingsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Settings" ADD COLUMN "propertyBuyerMatchHintEnabled" BOOLEAN NOT NULL DEFAULT true;
