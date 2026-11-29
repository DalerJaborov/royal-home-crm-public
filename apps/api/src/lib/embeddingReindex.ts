import { createHash } from "node:crypto";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { EMBEDDING_MODEL_V2, EMBEDDING_SELECT, embedTextsBatch, propertyEmbeddingText } from "../ai/embeddings.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { dushanbeStartOfToday } from "./dushanbeTime.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";

/**
 * ФОНОВЫЙ ПЕРЕСЧЁТ ВЕКТОРОВ ОБЪЕКТОВ НА gemini-embedding-2 (29.11.2026, журнал 2026-11-29-embeddings-stage1).
 *
 * Рубильник embeddingReindexEnabled (ВКЛ). Новые векторы считаются в фоне ВСЕГДА, даже пока поиск идёт по
 * прежней модели (рубильник embeddingModelV2Enabled ВЫКЛ до замера качества): тогда после замера переключение
 * мгновенное, а не через час пересчёта. Раз в минуту (cron.ts) берётся до EMBEDDING_REINDEX_SCAN объектов, у
 * которых нового вектора нет или карточка менялась после него, и ОДНИМ запросом :batchEmbedContents
 * пересчитываются не больше EMBEDDING_REINDEX_BATCH, у которых текст действительно изменился (сверка по хэшу,
 * Property.embeddingV2TextHash). Остальным — только отметка «проверено», без вызова Google.
 *
 * Деньги: каталог в 1000 объектов по ~300 токенов — 0,3 млн токенов ≈ $0,06 разово; дальше — только правки.
 * Дневной предел фона EMBEDDING_BACKGROUND_DAILY_USD — страховка от петли (сумма AiLog фоновых пачек за сутки
 * по Душанбе); упёрлись — до полуночи фон молчит, поиск работает на том, что уже посчитано.
 *
 * Запись — сырым UPDATE: он не трогает Property.updatedAt (@updatedAt Prisma), иначе каждая запись вектора
 * делала бы объект снова «изменённым» и пересчёт шёл бы по кругу. Поздний ответ не затирает свежую правку:
 * перед записью текст карточки сверяется заново.
 */
export const EMBEDDING_REINDEX_SCAN = 60;
export const EMBEDDING_REINDEX_BATCH = 20;
/** Потолок фоновых трат на векторы за сутки (Душанбе), USD. Обычный день — центы. */
export const EMBEDDING_BACKGROUND_DAILY_USD = 0.5;
/** Префикс журнала AiLog у фоновых пачек — по нему считается дневной предел. */
export const EMBEDDING_BACKGROUND_ENDPOINT_PREFIX = "embeddings-batch";

export function embeddingTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** Сколько фон уже потратил сегодня (по Душанбе). */
export async function embeddingBackgroundSpentTodayUsd(now: Date = new Date()): Promise<number> {
  const agg = await prisma.aiLog.aggregate({
    where: { endpoint: { startsWith: EMBEDDING_BACKGROUND_ENDPOINT_PREFIX }, createdAt: { gte: dushanbeStartOfToday(now) } },
    _sum: { costUsd: true },
  });
  return Number(agg._sum.costUsd ?? 0);
}

/** Можно ли фону тратить дальше: рубильник включён и дневной предел не выбран. */
export async function embeddingBackgroundAllowed(): Promise<boolean> {
  if (!(await automationSwitchOn("embeddingReindexEnabled"))) return false;
  return (await embeddingBackgroundSpentTodayUsd()) < EMBEDDING_BACKGROUND_DAILY_USD;
}

export interface ReindexResult {
  scanned: number;
  embedded: number;
  unchanged: number;
  failed: number;
}

export async function reindexPropertyEmbeddingsV2Tick(): Promise<ReindexResult> {
  const result: ReindexResult = { scanned: 0, embedded: 0, unchanged: 0, failed: 0 };
  if (!(await embeddingBackgroundAllowed())) return result;
  try {
    const due = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "Property"
      WHERE "deletedAt" IS NULL AND ("embeddingV2UpdatedAt" IS NULL OR "embeddingV2UpdatedAt" < "updatedAt")
      ORDER BY ("embeddingV2UpdatedAt" IS NULL) DESC, "updatedAt" DESC, "id" ASC
      LIMIT ${EMBEDDING_REINDEX_SCAN}
    `);
    if (due.length === 0) return result;
    const rows = await prisma.property.findMany({
      where: { id: { in: due.map((r) => r.id) } },
      select: { id: true, embeddingV2TextHash: true, ...EMBEDDING_SELECT },
    });
    result.scanned = rows.length;
    const prepared = rows.map((row) => {
      const text = propertyEmbeddingText(row);
      return { id: row.id, text, hash: embeddingTextHash(text), storedHash: row.embeddingV2TextHash };
    });
    const unchanged = prepared.filter((row) => row.storedHash === row.hash);
    const changed = prepared.filter((row) => row.storedHash !== row.hash).slice(0, EMBEDDING_REINDEX_BATCH);
    if (unchanged.length > 0) {
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "Property" SET "embeddingV2UpdatedAt" = now()
        WHERE "id" IN (${Prisma.join(unchanged.map((row) => row.id))})
      `);
      result.unchanged = unchanged.length;
    }
    if (changed.length === 0) return result;
    const vectors = await embedTextsBatch(changed.map((row) => row.text), "RETRIEVAL_DOCUMENT", { model: EMBEDDING_MODEL_V2 });
    // Один запрос на всю пачку (не N+1): текущие тексты для сверки «не поменялось ли, пока ждали Google».
    const currentRows = await prisma.property.findMany({ where: { id: { in: changed.map((row) => row.id) } }, select: { id: true, ...EMBEDDING_SELECT } });
    const currentText = new Map(currentRows.map((row) => [row.id, propertyEmbeddingText(row)]));
    for (const [i, row] of changed.entries()) {
      const vector = vectors[i];
      if (!vector) { result.failed++; continue; }
      if (currentText.get(row.id) !== row.text) continue;
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "Property" SET "embeddingV2" = ${vector}::double precision[], "embeddingV2TextHash" = ${row.hash},
          "embeddingV2UpdatedAt" = now()
        WHERE "id" = ${row.id}
      `);
      result.embedded++;
    }
  } catch (err) {
    void logSystemError("ai", `Фоновый пересчёт векторов объектов (gemini-embedding-2) не прошёл: ${describeError(err)}`);
  }
  return result;
}
