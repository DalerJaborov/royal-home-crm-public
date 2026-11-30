import type { prisma as appPrisma } from "../../src/db.js";

/**
 * Очередь фонового пересчёта векторов объектов — общая на всю базу процесса: объекты, оставленные ДРУГИМИ
 * файлами (updatedAt «из будущего», вектора нет), стоят в ней раньше наших, а тик берёт не больше
 * EMBEDDING_REINDEX_BATCH. Тогда наш объект до Google не доходил: «expected +0 to be 1» (CI 30.11.2026);
 * на пустой локальной базе зелено — класс «зелено у меня, красно в CI». Чужие объекты помечаются посчитанными
 * (updatedAt не трогаем), в очереди остаются только переданные.
 */
export async function leaveOnlyOwnInEmbeddingQueue(prisma: typeof appPrisma, ownIds: string[]): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "Property" SET "embeddingV2UpdatedAt" = GREATEST("updatedAt", now())
    WHERE "deletedAt" IS NULL AND ("embeddingV2UpdatedAt" IS NULL OR "embeddingV2UpdatedAt" < "updatedAt")
      AND "id" <> ALL(${ownIds}::text[])`;
}
