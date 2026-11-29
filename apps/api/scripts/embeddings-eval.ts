/**
 * ЗАМЕР: gemini-embedding-001 против gemini-embedding-2 на русском, таджикском и смешанном тексте (29.11.2026).
 *
 * Эталон — tests/fixtures/embeddings-eval-pairs.json (10 объектов, 20 запросов). Итог решает, включать ли
 * рубильник embeddingModelV2Enabled: Google не заявляет поддержку таджикского ни у одной из двух моделей.
 *
 * ЗАПУСК на сервере, где работает ключ Gemini (из apps/api, внутри контейнера api):
 *     npx tsx scripts/embeddings-eval.ts            — план: сколько вызовов и примерная цена, без сети
 *     npx tsx scripts/embeddings-eval.ts --apply    — замер (2 модели × 30 текстов, ≈ $0.0003)
 *
 * Ничего не пишет в базу. Печатает таблицу hit@1 / hit@3 / MRR по языкам для обеих моделей.
 * Правило решения (журнал 2026-11-29-embeddings-stage1): включать v2, если по таджикским запросам
 * hit@3 не ниже, чем у 001, и по всем запросам MRR не ниже 001 минус 0.05.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EMBEDDING_MODEL_LEGACY, EMBEDDING_MODEL_V2, embedTextsBatch, type EmbeddingModelId } from "../src/ai/embeddings.js";
import { scoreByLanguage, type EvalPair } from "../src/lib/embeddingEval.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(here, "../tests/fixtures/embeddings-eval-pairs.json"), "utf8")) as {
  documents: { id: string; text: string }[];
  queries: EvalPair[];
};

async function vectorsFor(model: EmbeddingModelId) {
  const docs = await embedTextsBatch(fixture.documents.map((d) => d.text), "RETRIEVAL_DOCUMENT", { model });
  const queries = await embedTextsBatch(fixture.queries.map((q) => q.text), "RETRIEVAL_QUERY", { model });
  const documents = new Map<string, number[]>();
  fixture.documents.forEach((d, i) => { const v = docs[i]; if (v) documents.set(d.id, v); });
  const queryVectors = new Map<string, number[]>();
  fixture.queries.forEach((q, i) => { const v = queries[i]; if (v) queryVectors.set(q.id, v); });
  return scoreByLanguage(documents, fixture.queries, queryVectors);
}

async function main() {
  const texts = fixture.documents.length + fixture.queries.length;
  const chars = [...fixture.documents, ...fixture.queries].reduce((sum, row) => sum + row.text.length, 0);
  console.log(`Эталон: ${fixture.documents.length} объектов, ${fixture.queries.length} запросов; ${texts} текстов на модель, ~${chars} символов.`);
  if (!process.argv.includes("--apply")) {
    console.log("План без сети. Для замера: npx tsx scripts/embeddings-eval.ts --apply");
    return;
  }
  for (const model of [EMBEDDING_MODEL_LEGACY, EMBEDDING_MODEL_V2] as const) {
    const scores = await vectorsFor(model);
    console.log(`\n${model}`);
    for (const [lang, s] of Object.entries(scores)) {
      console.log(`  ${lang.padEnd(6)} запросов ${String(s.queries).padStart(2)}  hit@1 ${s.hitAt1.toFixed(2)}  hit@3 ${s.hitAt3.toFixed(2)}  MRR ${s.mrr.toFixed(3)}${s.missing.length ? `  без вектора: ${s.missing.join(",")}` : ""}`);
    }
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
