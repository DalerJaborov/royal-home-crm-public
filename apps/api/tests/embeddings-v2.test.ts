import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЭМБЕДДИНГИ 2 — ОБЩАЯ ОСНОВА (29.11.2026, журнал 2026-11-29-embeddings-stage1).
 * Сеть подменена: ни одного платного вызова Gemini. Модель-подделка считает вектор из буквенных
 * триграмм — этого хватает, чтобы проверить формулы замера и выбор пространства, но не качество моделей
 * (его считает scripts/embeddings-eval.ts на сервере).
 */
vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: vi.fn(async () => ({ keys: ["test-key"], explicitCaching: false })),
}));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(async () => undefined),
}));

const { embeddingRequestContent, embedTextsBatch, embedText, EMBEDDING_MODEL_LEGACY, EMBEDDING_MODEL_V2, EMBED_BATCH_MAX } =
  await import("../src/ai/embeddings.js");
const { chooseEmbeddingSpace, rankByCosine, propertyEmbeddingSpace, resetEmbeddingSearchMemory, V2_SEARCH_COVERAGE_MIN } = await import("../src/lib/embeddingSearch.js");
const { scoreByLanguage, scoreRetrieval } = await import("../src/lib/embeddingEval.js");
const { reindexPropertyEmbeddingsV2Tick, embeddingTextHash, EMBEDDING_BACKGROUND_DAILY_USD } = await import("../src/lib/embeddingReindex.js");
const { logSystemError } = await import("../src/lib/systemError.js");
const { prisma } = await import("../src/db.js");
const { leaveOnlyOwnInEmbeddingQueue } = await import("./helpers/embeddingQueue.js");

/** Детерминированная «модель»: триграммы букв → 256 корзин. */
function fakeVector(text: string): number[] {
  const v = new Array(256).fill(0);
  const t = ` ${text.toLowerCase()} `;
  for (let i = 0; i + 3 <= t.length; i++) {
    let h = 0;
    for (const ch of t.slice(i, i + 3)) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
    v[h % 256] += 1;
  }
  return v;
}
function textOf(request: { content: { parts: { text: string }[] } }): string {
  return request.content.parts[0].text.replace(/^task: search result \| query: |^title: none \| text: /, "");
}

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (String(url).includes(":batchEmbedContents")) {
      return new Response(JSON.stringify({ embeddings: body.requests.map((r: never) => ({ values: fakeVector(textOf(r)) })) }), { status: 200 });
    }
    return new Response(JSON.stringify({ embedding: { values: fakeVector(textOf(body)) } }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("запрос к модели", () => {
  it("gemini-embedding-2: задача префиксом в тексте, без task_type; 001 — task_type как раньше", () => {
    const q = embeddingRequestContent(EMBEDDING_MODEL_V2, "двушка в Сино", "RETRIEVAL_QUERY");
    expect(q).toEqual({ model: "models/gemini-embedding-2", content: { parts: [{ text: "task: search result | query: двушка в Сино" }] }, outputDimensionality: 768 });
    expect("taskType" in q).toBe(false);
    const d = embeddingRequestContent(EMBEDDING_MODEL_V2, "Квартира", "RETRIEVAL_DOCUMENT");
    expect(d.content.parts[0].text).toBe("title: none | text: Квартира");
    expect(embeddingRequestContent(EMBEDDING_MODEL_LEGACY, "Квартира", "RETRIEVAL_DOCUMENT")).toMatchObject({ taskType: "RETRIEVAL_DOCUMENT", content: { parts: [{ text: "Квартира" }] } });
  });

  it("одиночный вызов идёт на выбранную модель", async () => {
    await embedText("тихая квартира", "RETRIEVAL_QUERY", { model: EMBEDDING_MODEL_V2 });
    expect(String(fetchMock.mock.calls[0][0])).toContain("/models/gemini-embedding-2:embedContent");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).content.parts[0].text).toBe("task: search result | query: тихая квартира");
  });

  it("пачка: по 100 текстов в запросе, пустые тексты — null на своём месте, порядок сохранён", async () => {
    const texts = Array.from({ length: EMBED_BATCH_MAX + 5 }, (_, i) => (i === 3 ? "   " : `объект ${i}`));
    const out = await embedTextsBatch(texts, "RETRIEVAL_DOCUMENT", { model: EMBEDDING_MODEL_V2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain(":batchEmbedContents");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).requests).toHaveLength(EMBED_BATCH_MAX);
    expect(out[3]).toBeNull();
    expect(out[7]).toEqual(fakeVector("объект 7"));
    expect(out[EMBED_BATCH_MAX + 4]).toEqual(fakeVector(`объект ${EMBED_BATCH_MAX + 4}`));
  });

  it("отказ пачки — null и одна запись в журнал ошибок, без исключения", async () => {
    fetchMock.mockImplementation(async () => new Response("quota", { status: 429 }));
    const out = await embedTextsBatch(["а", "б"], "RETRIEVAL_DOCUMENT", { model: EMBEDDING_MODEL_V2 });
    expect(out).toEqual([null, null]);
    expect(vi.mocked(logSystemError)).toHaveBeenCalledWith("ai", expect.stringContaining("HTTP 429"));
  });
});

describe("выбор пространства поиска", () => {
  it("новая модель — только при включённом рубильнике и покрытии ≥ 95 % от прежних векторов", () => {
    expect(V2_SEARCH_COVERAGE_MIN).toBe(0.95);
    expect(chooseEmbeddingSpace(false, 100, 100)).toBe("legacy");
    expect(chooseEmbeddingSpace(true, 100, 0)).toBe("legacy");
    expect(chooseEmbeddingSpace(true, 100, 94)).toBe("legacy");
    expect(chooseEmbeddingSpace(true, 100, 95)).toBe("v2");
    expect(chooseEmbeddingSpace(true, 0, 3)).toBe("v2");
  });
});

describe("замер качества на эталоне RU/TJ/смешанный (формулы, модель подменена)", () => {
  const fixture = JSON.parse(readFileSync(path.join(__dirname, "fixtures/embeddings-eval-pairs.json"), "utf8"));
  it("эталон: 20 запросов (ru, tg, mixed), у каждого есть свой объект", () => {
    expect(fixture.queries).toHaveLength(20);
    const ids = new Set(fixture.documents.map((d: { id: string }) => d.id));
    for (const q of fixture.queries) expect(ids.has(q.expected), q.id).toBe(true);
    expect(new Set(fixture.queries.map((q: { lang: string }) => q.lang))).toEqual(new Set(["ru", "tg", "mixed"]));
  });

  it("hit@1/hit@3/MRR считаются верно: запрос = текст объекта → всё 1; без вектора — промах", () => {
    const docs = new Map(fixture.documents.map((d: { id: string; text: string }) => [d.id, fakeVector(d.text)]));
    const exact = fixture.documents.slice(0, 4).map((d: { id: string; text: string }) => ({ id: d.id, lang: "ru", text: d.text, expected: d.id }));
    const vectors = new Map(exact.map((q: { id: string; text: string }) => [q.id, fakeVector(q.text)]));
    expect(scoreRetrieval(docs, exact, vectors)).toMatchObject({ queries: 4, hitAt1: 1, hitAt3: 1, mrr: 1, missing: [] });
    vectors.delete("d1");
    expect(scoreRetrieval(docs, exact, vectors)).toMatchObject({ hitAt1: 0.75, missing: ["d1"] });
  });

  it("по эталону печатаются отдельные строки ru / tg / mixed, числа в [0; 1]", () => {
    const docs = new Map(fixture.documents.map((d: { id: string; text: string }) => [d.id, fakeVector(d.text)]));
    const queries = new Map(fixture.queries.map((q: { id: string; text: string }) => [q.id, fakeVector(q.text)]));
    const scores = scoreByLanguage(docs, fixture.queries, queries);
    expect(Object.keys(scores).sort()).toEqual(["all", "mixed", "ru", "tg"]);
    for (const s of Object.values(scores)) {
      for (const n of [s.hitAt1, s.hitAt3, s.mrr]) expect(n >= 0 && n <= 1).toBe(true);
    }
    expect(scores.all.queries).toBe(20);
  });
});

describe("скорость косинуса в Node (pgvector не вводим)", () => {
  it("10 000 векторов по 768 — топ-20 быстрее 3 с даже на занятом раннере (обычно ~0,3 с)", () => {
    const rand = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
    const r = rand(7);
    const candidates = Array.from({ length: 10_000 }, (_, i) => ({ id: `p${i}`, vector: Array.from({ length: 768 }, r) }));
    const query = Array.from({ length: 768 }, r);
    const started = performance.now();
    const top = rankByCosine(query, candidates, 20);
    const ms = performance.now() - started;
    expect(top).toHaveLength(20);
    expect(top[0].score).toBeGreaterThanOrEqual(top[19].score);
    expect(ms).toBeLessThan(3000);
  });
});

describe("фоновый пересчёт на gemini-embedding-2 (база)", () => {
  const runId = `emb2-${Date.now()}`;
  const ids: string[] = [];
  let districtId = "";
  afterAll(async () => {
    await prisma.property.deleteMany({ where: { id: { in: ids } } });
    if (districtId) await prisma.district.deleteMany({ where: { id: districtId } });
    await setSwitches({ embeddingModelV2Enabled: false, embeddingReindexEnabled: true });
    await prisma.aiLog.deleteMany({ where: { endpoint: `embeddings-batch:${runId}` } });
  });

  async function setSwitches(data: { embeddingModelV2Enabled?: boolean; embeddingReindexEnabled?: boolean }) {
    await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
    resetEmbeddingSearchMemory(); // выбор модели помнится минуту (30.11.2026)
  }

  async function makeProperty(description: string) {
    const district = districtId ? { id: districtId } : await prisma.district.create({ data: { name: `Район ${runId}` } });
    districtId = district.id;
    const p = await prisma.property.create({
      data: { title: `Объект ${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 800000, currency: "TJS",
        districtId, address: null, condition: "GOOD", amenities: [], description },
      select: { id: true },
    });
    ids.push(p.id);
    return p.id;
  }

  it("рубильник индексации ВЫКЛ — ни одного вызова; ВКЛ — пакетный вызов на модель 2 даже при поиске на старой модели, вектор и хэш записаны, updatedAt не тронут", async () => {
    const id = await makeProperty("Тихий двор, окна на парк");
    await setSwitches({ embeddingReindexEnabled: false, embeddingModelV2Enabled: false });
    expect(await reindexPropertyEmbeddingsV2Tick()).toMatchObject({ scanned: 0, embedded: 0 });
    expect(fetchMock).not.toHaveBeenCalled();

    await setSwitches({ embeddingReindexEnabled: true });
    await leaveOnlyOwnInEmbeddingQueue(prisma, ids);
    const before = await prisma.property.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } });
    const res = await reindexPropertyEmbeddingsV2Tick();
    expect(res.embedded).toBeGreaterThanOrEqual(1);
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes("gemini-embedding-2:batchEmbedContents"))).toBe(true);
    const after = await prisma.property.findUniqueOrThrow({ where: { id }, select: { updatedAt: true, embeddingV2: true, embeddingV2UpdatedAt: true, embeddingV2TextHash: true } });
    expect(after.embeddingV2).toHaveLength(256);
    expect(after.embeddingV2UpdatedAt).not.toBeNull();
    expect(after.embeddingV2TextHash).toMatch(/^[0-9a-f]{32}$/);
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("правка без смены текста (статус) — без вызова Google; правка описания — пересчёт", async () => {
    const id = await makeProperty("Свой колодец, сад");
    await setSwitches({ embeddingReindexEnabled: true });
    await leaveOnlyOwnInEmbeddingQueue(prisma, ids);
    for (let i = 0; i < 5 && (await prisma.property.findUniqueOrThrow({ where: { id }, select: { embeddingV2TextHash: true } })).embeddingV2TextHash === null; i++) {
      await reindexPropertyEmbeddingsV2Tick();
    }
    const firstHash = (await prisma.property.findUniqueOrThrow({ where: { id }, select: { embeddingV2TextHash: true } })).embeddingV2TextHash;
    expect(firstHash).not.toBeNull();

    await prisma.property.update({ where: { id }, data: { status: "RESERVED" } });
    fetchMock.mockClear();
    const quiet = await reindexPropertyEmbeddingsV2Tick();
    expect(quiet.unchanged).toBeGreaterThanOrEqual(1);
    const ownBody = fetchMock.mock.calls.map(([, init]) => String(init.body)).join("");
    expect(ownBody).not.toContain("Свой колодец, сад");

    await prisma.property.update({ where: { id }, data: { description: "Свой колодец, сад, гараж" } });
    for (let i = 0; i < 5; i++) {
      const row = await prisma.property.findUniqueOrThrow({ where: { id }, select: { embeddingV2TextHash: true, embeddingV2UpdatedAt: true, updatedAt: true } });
      if (row.embeddingV2TextHash !== firstHash) break;
      await reindexPropertyEmbeddingsV2Tick();
    }
    const changed = await prisma.property.findUniqueOrThrow({ where: { id }, select: { embeddingV2TextHash: true } });
    expect(changed.embeddingV2TextHash).not.toBe(firstHash);
    expect(embeddingTextHash("a")).toHaveLength(32);
  });

  it("поиск на прежних векторах, пока рубильник модели 2 выключен", async () => {
    await setSwitches({ embeddingModelV2Enabled: false });
    expect(await propertyEmbeddingSpace()).toBe("legacy");
  });

  it("дневной предел фона выбран — ни одного вызова Google", async () => {
    await makeProperty("Предел денег, тихий двор");
    await setSwitches({ embeddingReindexEnabled: true });
    await prisma.aiLog.create({ data: { endpoint: `embeddings-batch:${runId}`, model: "gemini-embedding-2", costUsd: EMBEDDING_BACKGROUND_DAILY_USD, ms: 1, ok: true } });
    fetchMock.mockClear();
    expect(await reindexPropertyEmbeddingsV2Tick()).toMatchObject({ scanned: 0, embedded: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    await prisma.aiLog.deleteMany({ where: { endpoint: `embeddings-batch:${runId}` } });
  });
});
