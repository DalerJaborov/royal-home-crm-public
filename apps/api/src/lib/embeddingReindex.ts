import { createHash } from "node:crypto";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { EMBEDDING_MODEL_V2, EMBEDDING_SELECT, embedTextsBatch, propertyEmbeddingText } from "../ai/embeddings.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { dushanbeStartOfToday } from "./dushanbeTime.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { clearEmbeddingFailures, embedResilient, pruneEmbeddingFailures, recordEmbeddingFailures, type EmbeddingFailureKind } from "./embeddingFailures.js";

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
 * С 30.11.2026 у каждого вида записей своя доля предела (EMBEDDING_KIND_SHARE): раньше общий предел съедали первые
 * виды очереди (объекты, профили), и до звонков, фото и базы знаний дело не доходило никогда.
 *
 * Отказ Google по записи (30.11.2026): пачка делится пополам до одной плохой записи, та получает отсрочку
 * (lib/embeddingFailures.ts) и больше не стоит первой в очереди; «Google недоступен» записи не портит.
 *
 * Запись — сырым UPDATE: он не трогает Property.updatedAt (@updatedAt Prisma), иначе каждая запись вектора
 * делала бы объект снова «изменённым» и пересчёт шёл бы по кругу. Поздний ответ не затирает свежую правку:
 * перед записью текст карточки сверяется заново. Время пишется параметром (new Date() — UTC), а не now():
 * now() положил бы в колонку без часового пояса местное время сервера.
 */
export const EMBEDDING_REINDEX_SCAN = 60;
export const EMBEDDING_REINDEX_BATCH = 20;
/** Потолок фоновых трат на векторы за сутки (Душанбе), USD. Обычный день — центы. */
export const EMBEDDING_BACKGROUND_DAILY_USD = 0.5;
/** Префикс журнала AiLog у фоновых пачек — по нему считается дневной предел. */
export const EMBEDDING_BACKGROUND_ENDPOINT_PREFIX = "embeddings-batch";

/** Статьи расходов фона: endpoint журнала — `embeddings-batch:<вид>`. */
export type EmbeddingLedgerKind = EmbeddingFailureKind;
/**
 * Доля дневного предела на вид (сумма — 1). База знаний — первой по очереди и с гарантированной долей: она мала,
 * но без неё Шабнам теряет правила компании. Остальные виды не вытесняют друг друга.
 */
export const EMBEDDING_KIND_SHARE: Record<EmbeddingLedgerKind, number> = {
  knowledge: 0.1,
  property: 0.25,
  client_profile: 0.15,
  conversation: 0.15,
  call: 0.15,
  property_photo: 0.2,
};

/** Предел выбран посреди пачки (beforeAttempt): не поломка, в журнал ошибок не пишется. */
export class EmbeddingBudgetExhausted extends Error {}

export function embeddingTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

export interface EmbeddingSpend {
  total: number;
  byKind: Map<string, number>;
}

/** Сколько фон уже потратил сегодня (по Душанбе): всего и по статьям. */
export async function embeddingBackgroundSpend(now: Date = new Date()): Promise<EmbeddingSpend> {
  const rows = await prisma.aiLog.groupBy({
    by: ["endpoint"],
    where: { endpoint: { startsWith: EMBEDDING_BACKGROUND_ENDPOINT_PREFIX }, createdAt: { gte: dushanbeStartOfToday(now) } },
    _sum: { costUsd: true },
  });
  const byKind = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    const cost = Number(row._sum.costUsd ?? 0);
    total += cost;
    const kind = row.endpoint.slice(EMBEDDING_BACKGROUND_ENDPOINT_PREFIX.length + 1);
    byKind.set(kind, (byKind.get(kind) ?? 0) + cost);
  }
  return { total, byKind };
}

export async function embeddingBackgroundSpentTodayUsd(now: Date = new Date()): Promise<number> {
  return (await embeddingBackgroundSpend(now)).total;
}

/** Можно ли виду тратить дальше: общий предел не выбран и своя доля вида тоже. */
export function embeddingKindAllowed(spend: EmbeddingSpend, kind?: EmbeddingLedgerKind): boolean {
  if (spend.total >= EMBEDDING_BACKGROUND_DAILY_USD) return false;
  if (!kind) return true;
  return (spend.byKind.get(kind) ?? 0) < EMBEDDING_BACKGROUND_DAILY_USD * EMBEDDING_KIND_SHARE[kind];
}

/** Можно ли фону тратить дальше: рубильник включён, дневной предел не выбран, доля вида не выбрана. */
export async function embeddingBackgroundAllowed(kind?: EmbeddingLedgerKind): Promise<boolean> {
  if (!(await automationSwitchOn("embeddingReindexEnabled"))) return false;
  return embeddingKindAllowed(await embeddingBackgroundSpend(), kind);
}

export interface ReindexResult {
  scanned: number;
  embedded: number;
  unchanged: number;
  failed: number;
  /** Отвергнуто Google и отложено (повтор позже). */
  deferred: number;
}

export async function reindexPropertyEmbeddingsV2Tick(): Promise<ReindexResult> {
  const result: ReindexResult = { scanned: 0, embedded: 0, unchanged: 0, failed: 0, deferred: 0 };
  if (!(await embeddingBackgroundAllowed("property"))) return result;
  try {
    const now = new Date();
    // Отказанные Google объекты ждут своей отсрочки (retryAfter) или правки карточки — иначе они вечно первые в очереди.
    const due = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT p."id" FROM "Property" p
      LEFT JOIN "EmbeddingFailure" f ON f."kind" = 'property' AND f."refId" = p."id" AND f."model" = ${EMBEDDING_MODEL_V2}
      WHERE p."deletedAt" IS NULL AND (p."embeddingV2UpdatedAt" IS NULL OR p."embeddingV2UpdatedAt" < p."updatedAt")
        AND (f."refId" IS NULL OR f."retryAfter" <= ${now} OR f."updatedAt" < p."updatedAt")
      ORDER BY (p."embeddingV2UpdatedAt" IS NULL) DESC, p."updatedAt" DESC, p."id" ASC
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
        UPDATE "Property" SET "embeddingV2UpdatedAt" = ${now}
        WHERE "id" IN (${Prisma.join(unchanged.map((row) => row.id))})
      `);
      result.unchanged = unchanged.length;
    }
    if (changed.length === 0) return result;
    const embedded = await embedResilient(changed.length, (indices, report) =>
      embedTextsBatch(indices.map((i) => changed[i].text), "RETRIEVAL_DOCUMENT", { model: EMBEDDING_MODEL_V2, ledger: "property", report, quiet: true })
    );
    if (embedded.transient) {
      result.failed += changed.length;
      void logSystemError("ai", `Фоновый пересчёт векторов объектов: Google недоступен, повтор через минуту — ${embedded.error ?? "причина не названа"}`, { dedupKey: "embeddings-reindex-transient" });
      return result;
    }
    if (embedded.rejected.length > 0) {
      const ids = embedded.rejected.map((i) => changed[i].id);
      await recordEmbeddingFailures("property", EMBEDDING_MODEL_V2, ids, embedded.error ?? "Google отверг запись", now);
      result.deferred = ids.length;
      void logSystemError("ai", `Google отверг ${ids.length} объект(ов) при расчёте вектора (отложено, повтор через час и позже): ${ids.slice(0, 5).join(", ")} — ${embedded.error ?? ""}`, { dedupKey: "embeddings-reindex-rejected" });
    }
    // Один запрос на всю пачку (не N+1): текущие тексты для сверки «не поменялось ли, пока ждали Google».
    const currentRows = await prisma.property.findMany({ where: { id: { in: changed.map((row) => row.id) } }, select: { id: true, ...EMBEDDING_SELECT } });
    const currentText = new Map(currentRows.map((row) => [row.id, propertyEmbeddingText(row)]));
    const stored: string[] = [];
    const writtenAt = new Date();
    for (const [i, row] of changed.entries()) {
      const vector = embedded.vectors[i];
      if (!vector) continue;
      if (currentText.get(row.id) !== row.text) continue;
      await prisma.$executeRaw(Prisma.sql`
        UPDATE "Property" SET "embeddingV2" = ${vector}::double precision[], "embeddingV2TextHash" = ${row.hash},
          "embeddingV2UpdatedAt" = ${writtenAt}
        WHERE "id" = ${row.id}
      `);
      stored.push(row.id);
      result.embedded++;
    }
    await clearEmbeddingFailures("property", EMBEDDING_MODEL_V2, stored);
    // Раз в сутки примерно (по минуте часа) — убрать забытые записи об отказах.
    if (now.getUTCMinutes() === 0 && now.getUTCHours() === 3) await pruneEmbeddingFailures(now);
  } catch (err) {
    void logSystemError("ai", `Фоновый пересчёт векторов объектов (gemini-embedding-2) не прошёл: ${describeError(err)}`);
  }
  return result;
}
