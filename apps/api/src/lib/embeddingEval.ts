import { cosineSimilarity } from "../ai/embeddings.js";

/**
 * ОЦЕНКА КАЧЕСТВА ЭМБЕДДИНГОВ НА ЭТАЛОНЕ (29.11.2026).
 *
 * Чистые функции без сети: на входе векторы документов и запросов, на выходе — доля
 * запросов, у которых правильный объект первый (hit@1), в первых трёх (hit@3), и MRR.
 * Их зовут и тест (векторы от подменённой модели), и scripts/embeddings-eval.ts на
 * сервере (настоящие векторы 001 и 2) — одна формула для обоих, чтобы итог замера и
 * проверка формулы не разошлись.
 */
export interface EvalPair {
  id: string;
  lang: string;
  text: string;
  expected: string;
}

export interface EvalScore {
  queries: number;
  hitAt1: number;
  hitAt3: number;
  mrr: number;
  /** Запросы без вектора (отказ модели) считаются промахом и перечислены здесь. */
  missing: string[];
}

export function scoreRetrieval(
  documents: ReadonlyMap<string, readonly number[]>,
  queries: readonly EvalPair[],
  queryVectors: ReadonlyMap<string, readonly number[]>
): EvalScore {
  let hit1 = 0, hit3 = 0, rr = 0;
  const missing: string[] = [];
  for (const query of queries) {
    const vector = queryVectors.get(query.id);
    if (!vector) { missing.push(query.id); continue; }
    const ranked = [...documents.entries()]
      .map(([id, doc]) => ({ id, score: cosineSimilarity(vector as number[], doc as number[]) }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const rank = ranked.findIndex((row) => row.id === query.expected) + 1;
    if (rank === 1) hit1++;
    if (rank >= 1 && rank <= 3) hit3++;
    if (rank >= 1) rr += 1 / rank;
  }
  const n = queries.length || 1;
  return { queries: queries.length, hitAt1: hit1 / n, hitAt3: hit3 / n, mrr: rr / n, missing };
}

/** Тот же счёт отдельно по языку запроса (ru / tg / mixed): таджикский — главный вопрос замера. */
export function scoreByLanguage(
  documents: ReadonlyMap<string, readonly number[]>,
  queries: readonly EvalPair[],
  queryVectors: ReadonlyMap<string, readonly number[]>
): Record<string, EvalScore> {
  const out: Record<string, EvalScore> = { all: scoreRetrieval(documents, queries, queryVectors) };
  for (const lang of [...new Set(queries.map((q) => q.lang))].sort()) {
    out[lang] = scoreRetrieval(documents, queries.filter((q) => q.lang === lang), queryVectors);
  }
  return out;
}
