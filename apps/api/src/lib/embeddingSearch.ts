import type { PropertyStatus, Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import {
  EMBEDDING_MODEL_V2,
  cosineSimilarity,
  embedText,
  type EmbedReport,
  type EmbeddingRequestOptions,
} from "../ai/embeddings.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * ПОИСК ОБЪЕКТОВ ПО СМЫСЛУ ЗАПРОСА — семантический слой ПОВЕРХ структурного
 * подбора (routes/matching.ts), не вместо него. «Светлая двушка рядом со школой»
 * не бьётся ни в одно структурное поле, но может лежать в description/amenities.
 *
 * НЕ pgvector (архитектурное решение зафиксировано в комментарии к Property.embedding,
 * prisma/schema.prisma): полный линейный проход по каталогу — миллисекунды при
 * размере агентства (сотни-низкие тысячи объектов), считать в Node.js дешевле, чем
 * менять образ Postgres в проде ради индекса ANN, который на таком объёме не нужен.
 * Замер 29.11.2026 (tests/embeddings-v2.test.ts): 10 000 векторов по 768 — десятки
 * миллисекунд; предварительный фильтр (район/цена/комнаты) сокращает и это.
 */

export interface SemanticMatch {
  propertyId: string;
  score: number;
}

/** Пространство векторов: прежняя модель или новая. Векторы разных моделей несравнимы. */
export type PropertyEmbeddingSpace = "legacy" | "v2";

/**
 * Новая модель берётся для поиска, только когда она посчитана почти для всех объектов, у которых
 * есть прежний вектор: иначе свежие объекты без нового вектора выпали бы из поиска. До этого
 * поиск идёт по прежним векторам, а фон (lib/embeddingReindex.ts) досчитывает новые.
 */
export const V2_SEARCH_COVERAGE_MIN = 0.95;

export function chooseEmbeddingSpace(v2Enabled: boolean, legacyCount: number, v2Count: number): PropertyEmbeddingSpace {
  if (!v2Enabled || v2Count === 0) return "legacy";
  if (legacyCount === 0) return "v2";
  return v2Count / legacyCount >= V2_SEARCH_COVERAGE_MIN ? "v2" : "legacy";
}

/**
 * ПАМЯТЬ НА МИНУТУ (30.11.2026, ревью, п. 10): бот зовёт поиск на каждом ходе разговора. Без памяти каждый ход платил
 * два подсчёта по Property (выбор пространства) и, когда Google недоступен, до 2,5 с ожидания вектора. Теперь выбор
 * пространства помнится минуту, а после сбоя Google («лежит»: таймаут, 5xx, лимит, нет ключа) поиск по смыслу минуту
 * молча возвращает пусто — подбор идёт как до 29.11, без задержки. Цена: переключение рубильника «модель 2» заметно
 * не сразу, а в пределах минуты.
 */
export const EMBEDDING_SEARCH_MEMORY_MS = 60_000;
let spaceMemory: { space: PropertyEmbeddingSpace; at: number } | null = null;
let googleDownUntil = 0;

/** Забыть память (тесты, смена настроек в одном процессе). */
export function resetEmbeddingSearchMemory(): void {
  spaceMemory = null;
  googleDownUntil = 0;
}

/** Google недоступен по последнему вызову (до `googleDownUntil`)? */
export function embeddingProviderPaused(now: number = Date.now()): boolean {
  return now < googleDownUntil;
}

/** Сбой чтения настроек или счёта — прежнее пространство: поиск не должен падать из-за выбора модели. */
export async function propertyEmbeddingSpace(): Promise<PropertyEmbeddingSpace> {
  const now = Date.now();
  if (spaceMemory && now - spaceMemory.at < EMBEDDING_SEARCH_MEMORY_MS) return spaceMemory.space;
  try {
    let space: PropertyEmbeddingSpace = "legacy";
    if (await automationSwitchOn("embeddingModelV2Enabled")) {
      const [legacyCount, v2Count] = await Promise.all([
        prisma.property.count({ where: { deletedAt: null, embeddingUpdatedAt: { not: null } } }),
        prisma.property.count({ where: { deletedAt: null, embeddingV2UpdatedAt: { not: null } } }),
      ]);
      space = chooseEmbeddingSpace(true, legacyCount, v2Count);
    }
    spaceMemory = { space, at: now };
    return space;
  } catch {
    return "legacy";
  }
}

/** Лучшие `limit` по косинусу. Чистая функция: и поиск, и замер скорости зовут её. */
export function rankByCosine(
  query: readonly number[],
  candidates: readonly { id: string; vector: readonly number[] }[],
  limit: number
): SemanticMatch[] {
  return candidates
    .map((c) => ({ propertyId: c.id, score: cosineSimilarity(query as number[], c.vector as number[]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Жёсткие условия до косинуса (строка поиска CRM, подбор): район, цена, комнаты. */
export interface SemanticPrefilter {
  /** Только среди этих объектов (пул структурного подбора бота). */
  ids?: string[];
  districtIds?: string[];
  priceMin?: number;
  priceMax?: number;
  rooms?: number[];
}

function prefilterWhere(prefilter: SemanticPrefilter | undefined): Prisma.PropertyWhereInput {
  if (!prefilter) return {};
  const where: Prisma.PropertyWhereInput = {};
  if (prefilter.ids) where.id = { in: prefilter.ids };
  if (prefilter.districtIds?.length) where.districtId = { in: prefilter.districtIds };
  if (prefilter.rooms?.length) where.rooms = { in: prefilter.rooms };
  if (prefilter.priceMin != null || prefilter.priceMax != null) {
    where.price = {
      ...(prefilter.priceMin != null ? { gte: prefilter.priceMin } : {}),
      ...(prefilter.priceMax != null ? { lte: prefilter.priceMax } : {}),
    };
  }
  return where;
}

/**
 * ТЕ ЖЕ ГРАНИЦЫ ВИДИМОСТИ, ЧТО У СТРУКТУРНОГО ПОДБОРА (`{ status: "AVAILABLE",
 * deletedAt: null }`). Расхождение означало бы, что семантический поиск предлагает
 * то, что структурный подбор намеренно скрывает.
 *
 * Фильтр `offSite: false` снят 09.09.2026 (решение владельца): объект «только в
 * CRM» участвует в подборе наравне с остальными. Он и так виден всем агентам в
 * разделе «Объекты» и отправляется клиенту приватной ссылкой — прятать его от
 * подбора значило требовать, чтобы агент вспомнил про него сам. На сайт он
 * по-прежнему не идёт никогда.
 *
 * Объект из Корзины (deletedAt) не предлагается никому.
 */
export async function semanticPropertySearch(
  queryText: string,
  options: { statusFilter?: PropertyStatus; limit?: number; embedding?: EmbeddingRequestOptions; prefilter?: SemanticPrefilter } = {}
): Promise<SemanticMatch[]> {
  const trimmed = queryText.trim();
  if (!trimmed) return [];

  // Google «лежит» по последнему вызову — минуту не ждём его вовсе (см. EMBEDDING_SEARCH_MEMORY_MS).
  if (embeddingProviderPaused()) return [];

  const space = await propertyEmbeddingSpace();
  // Прежнее пространство — опции как есть (модель по умолчанию — прежняя), новое — с явной моделью.
  const report: EmbedReport = { state: "ok" };
  let queryVector: number[] | null;
  try {
    queryVector = await embedText(trimmed, "RETRIEVAL_QUERY", { ...options.embedding, report, ...(space === "v2" ? { model: EMBEDDING_MODEL_V2 } : {}) });
  } catch (err) {
    // Таймаут ожидания вектора (бот ждёт не дольше 2,5 с) — тоже «Google лежит»; отмену и отказ резервирования не считаем.
    if (err instanceof Error && err.name === "TimeoutError") googleDownUntil = Date.now() + EMBEDDING_SEARCH_MEMORY_MS;
    throw err;
  }
  // Эмбеддинг запроса не получен (ключ не настроен, сеть, лимит) — embedText уже
  // залогировал причину; здесь просто нет результата, а не ошибка поиска.
  if (!queryVector) {
    if (report.state === "transient") googleDownUntil = Date.now() + EMBEDDING_SEARCH_MEMORY_MS;
    return [];
  }

  const base: Prisma.PropertyWhereInput = {
    deletedAt: null,
    // Явный список id (пул бота, разрешённые фильтром CRM) уже несёт свои границы статуса — второй раз не режем.
    ...(options.statusFilter || !options.prefilter?.ids ? { status: options.statusFilter ?? "AVAILABLE" } : {}),
    ...prefilterWhere(options.prefilter),
  };
  const limit = options.limit ?? 20;
  // Признак «эмбеддинг есть» — *UpdatedAt, не длина массива (см. комментарий у
  // Property.embedding: Prisma не допускает необязательный список).
  if (space === "v2") {
    const rows = await prisma.property.findMany({
      where: { ...base, embeddingV2UpdatedAt: { not: null } },
      select: { id: true, embeddingV2: true },
    });
    return rankByCosine(queryVector, rows.map((r) => ({ id: r.id, vector: r.embeddingV2 })), limit);
  }
  const rows = await prisma.property.findMany({
    where: { ...base, embeddingUpdatedAt: { not: null } },
    select: { id: true, embedding: true },
  });
  return rankByCosine(queryVector, rows.map((r) => ({ id: r.id, vector: r.embedding })), limit);
}
