import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЭМБЕДДИНГИ, ревью 30.11.2026 — п. 4 (отказы Google по записи), 5 (доли дневного предела по видам), 9 (путь фото),
 * 10 (память на минуту), 12 (каскад). Сеть подменена: ни одного платного вызова.
 * «Яд» — запись, на которую Google отвечает HTTP 400 (как на слишком длинный/запрещённый текст).
 */
vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: vi.fn(async () => ({ keys: ["test-key"], explicitCaching: false })),
}));

const POISON = "ЯД-ЯД-ЯД";
let mode: "ok" | "down" = "ok";
const bodies: string[] = [];
function vectorFor(text: string): number[] {
  const v = new Array(64).fill(0);
  for (let i = 0; i < text.length; i++) v[text.charCodeAt(i) % 64] += 1;
  return v;
}
const fetchMock = vi.fn(async (url: string, init: { body: string }) => {
  bodies.push(init.body);
  if (mode === "down") return new Response("unavailable", { status: 503 });
  const body = JSON.parse(init.body);
  if (String(url).includes(":batchEmbedContents")) {
    if (init.body.includes(POISON)) return new Response(JSON.stringify({ error: { message: "bad content" } }), { status: 400 });
    return new Response(JSON.stringify({ embeddings: body.requests.map((r: { content: { parts: { text?: string }[] } }) => ({ values: vectorFor(r.content.parts[0].text ?? "") })) }), { status: 200 });
  }
  return new Response(JSON.stringify({ embedding: { values: vectorFor(JSON.stringify(body)) } }), { status: 200 });
});

const { embedResilient, embeddingRetryDelayMs, recordEmbeddingFailures } = await import("../src/lib/embeddingFailures.js");
const { reindexPropertyEmbeddingsV2Tick, embeddingKindAllowed, embeddingBackgroundSpend, EMBEDDING_BACKGROUND_DAILY_USD, EMBEDDING_KIND_SHARE } = await import("../src/lib/embeddingReindex.js");
const { photoDiskPath, SEMANTIC_SCAN_PER_KIND, reindexSemanticTick } = await import("../src/lib/semanticIndex.js");
const { semanticPropertySearch, resetEmbeddingSearchMemory, embeddingProviderPaused } = await import("../src/lib/embeddingSearch.js");
const { uploadsDir } = await import("../src/upload.js");
const { EMBEDDING_MODEL_V2 } = await import("../src/ai/embeddings.js");
const { prisma } = await import("../src/db.js");
const { leaveOnlyOwnInEmbeddingQueue } = await import("./helpers/embeddingQueue.js");

const runId = `ef${Date.now().toString(36)}`;
const ids = { props: [] as string[], clients: [] as string[], district: "" };

async function setSwitches(data: Record<string, boolean>) {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
  resetEmbeddingSearchMemory();
}
async function makeProperty(description: string) {
  const p = await prisma.property.create({
    data: { title: `Отказ ${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 800000, currency: "TJS", districtId: ids.district, address: null, condition: "GOOD", amenities: [], description },
    select: { id: true },
  });
  ids.props.push(p.id);
  return p.id;
}
const leaveOnlyOwnInQueue = () => leaveOnlyOwnInEmbeddingQueue(prisma, ids.props);
const failureOf = (refId: string) => prisma.embeddingFailure.findUnique({ where: { kind_refId_model: { kind: "property", refId, model: EMBEDDING_MODEL_V2 } } });
const v2Of = (id: string) => prisma.property.findUniqueOrThrow({ where: { id }, select: { embeddingV2UpdatedAt: true, embeddingV2TextHash: true } });

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  ids.district = (await prisma.district.create({ data: { name: `Район ${runId}` } })).id;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.embeddingFailure.deleteMany({ where: { refId: { in: [...ids.props, ...ids.clients] } } });
  await prisma.semanticEmbedding.deleteMany({ where: { OR: [{ propertyId: { in: ids.props } }, { clientId: { in: ids.clients } }] } });
  await prisma.property.deleteMany({ where: { id: { in: ids.props } } });
  await prisma.client.deleteMany({ where: { id: { in: ids.clients } } });
  await prisma.district.deleteMany({ where: { id: ids.district } });
  await setSwitches({ embeddingReindexEnabled: true });
});
beforeEach(() => {
  fetchMock.mockClear();
  bodies.length = 0;
  mode = "ok";
});

describe("embedResilient: пачка делится пополам, пока не найдётся плохая запись", () => {
  it("одна плохая из 20 — остальные 19 получают вектор, плохая отмечена, вызовов немного", async () => {
    const calls: number[][] = [];
    const out = await embedResilient(20, async (indices, report) => {
      calls.push(indices);
      if (indices.includes(7)) { report.state = "rejected"; report.error = "HTTP 400"; return indices.map(() => null); }
      return indices.map((i) => [i + 1]);
    });
    expect(out.rejected).toEqual([7]);
    expect(out.transient).toBe(false);
    expect(out.vectors.filter(Boolean)).toHaveLength(19);
    expect(out.vectors[7]).toBeNull();
    expect(calls.length).toBeLessThanOrEqual(20 * 2 + 2);
    expect(calls.length).toBeLessThanOrEqual(12);
  });

  it("Google недоступен (transient) — сразу стоп, записи не обвиняются", async () => {
    let n = 0;
    const out = await embedResilient(10, async (_i, report) => { n++; report.state = "transient"; report.error = "HTTP 503"; return []; });
    expect(n).toBe(1);
    expect(out.transient).toBe(true);
    expect(out.rejected).toEqual([]);
  });

  it("все плохие — каждая отмечена, вызовов не больше 2N+2", async () => {
    let n = 0;
    const out = await embedResilient(6, async (indices, report) => { n++; report.state = "rejected"; return indices.map(() => null); });
    expect(out.rejected.sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(n).toBeLessThanOrEqual(14);
  });

  it("задержки отсрочки: 1 ч, 4 ч, 24 ч, 72 ч, дальше 30 дней", () => {
    expect([1, 2, 3, 4, 5].map((n) => embeddingRetryDelayMs(n) / 3_600_000)).toEqual([1, 4, 24, 72, 720]);
  });
});

describe("фон объектов: плохая запись не губит пачку и не повторяется каждую минуту", () => {
  it("плохой объект отложен, остальные посчитаны; следующая минута его не шлёт; правка карточки — шлёт снова", async () => {
    await setSwitches({ embeddingReindexEnabled: true });
    const good1 = await makeProperty("Тихий двор, окна на парк");
    const poison = await makeProperty(`Описание ${POISON}`);
    const good2 = await makeProperty("Свой колодец, сад");
    await leaveOnlyOwnInQueue();

    const first = await reindexPropertyEmbeddingsV2Tick();
    expect(first.deferred).toBe(1);
    expect((await v2Of(good1)).embeddingV2TextHash).not.toBeNull();
    expect((await v2Of(good2)).embeddingV2TextHash).not.toBeNull();
    expect((await v2Of(poison)).embeddingV2UpdatedAt).toBeNull();
    const failure = await failureOf(poison);
    expect(failure?.attempts).toBe(1);
    expect(failure!.retryAfter.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);

    // Следующая минута: плохой в запросе к Google не участвует.
    fetchMock.mockClear();
    bodies.length = 0;
    await reindexPropertyEmbeddingsV2Tick();
    expect(bodies.join("")).not.toContain(POISON);

    // Правка карточки (updatedAt новее записи об отказе) — пробуем сразу, счётчик растёт.
    await new Promise((r) => setTimeout(r, 30));
    await prisma.property.update({ where: { id: poison }, data: { description: `Описание ${POISON} новое` } });
    const third = await reindexPropertyEmbeddingsV2Tick();
    expect(third.deferred).toBe(1);
    expect((await failureOf(poison))?.attempts).toBe(2);

    // Исправили текст — вектор есть, запись об отказе забыта.
    await new Promise((r) => setTimeout(r, 30));
    await prisma.property.update({ where: { id: poison }, data: { description: "Нормальное описание" } });
    await reindexPropertyEmbeddingsV2Tick();
    expect((await v2Of(poison)).embeddingV2TextHash).not.toBeNull();
    expect(await failureOf(poison)).toBeNull();
  });

  it("Google недоступен — записи не портятся (нет записи об отказе), объект ждёт следующей минуты", async () => {
    await setSwitches({ embeddingReindexEnabled: true });
    const id = await makeProperty("Объект при недоступном Google");
    await leaveOnlyOwnInQueue();
    mode = "down";
    const res = await reindexPropertyEmbeddingsV2Tick();
    expect(res.deferred).toBe(0);
    expect(res.failed).toBeGreaterThanOrEqual(1);
    expect(await failureOf(id)).toBeNull();
    mode = "ok";
    await reindexPropertyEmbeddingsV2Tick();
    expect((await v2Of(id)).embeddingV2TextHash).not.toBeNull();
  });

  it("отказ при записи через recordEmbeddingFailures растит счётчик и отодвигает срок", async () => {
    const id = await makeProperty("Счётчик");
    await recordEmbeddingFailures("property", EMBEDDING_MODEL_V2, [id], "HTTP 400");
    await recordEmbeddingFailures("property", EMBEDDING_MODEL_V2, [id], "HTTP 400");
    const row = await failureOf(id);
    expect(row?.attempts).toBe(2);
    expect(row!.retryAfter.getTime()).toBeGreaterThan(Date.now() + 3 * 3_600_000);
  });
});

describe("дневной предел: у каждого вида своя доля", () => {
  it("вид, выбравший долю, не мешает остальным; общий предел блокирует всех", () => {
    const share = EMBEDDING_BACKGROUND_DAILY_USD * EMBEDDING_KIND_SHARE.property;
    const spend = { total: share, byKind: new Map([["property", share]]) };
    expect(embeddingKindAllowed(spend, "property")).toBe(false);
    expect(embeddingKindAllowed(spend, "knowledge")).toBe(true);
    expect(embeddingKindAllowed(spend, "call")).toBe(true);
    expect(embeddingKindAllowed({ total: EMBEDDING_BACKGROUND_DAILY_USD, byKind: new Map() }, "knowledge")).toBe(false);
    expect(Object.values(EMBEDDING_KIND_SHARE).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });

  it("траты базы знаний (embeddings-batch:knowledge) считаются в предел по своей статье", async () => {
    const log = await prisma.aiLog.create({ data: { endpoint: "embeddings-batch:knowledge", model: "gemini-embedding-001", costUsd: 0.0123, ms: 1, ok: true } });
    try {
      const spend = await embeddingBackgroundSpend();
      expect(spend.byKind.get("knowledge") ?? 0).toBeGreaterThanOrEqual(0.0123);
      expect(spend.total).toBeGreaterThanOrEqual(0.0123);
    } finally {
      await prisma.aiLog.delete({ where: { id: log.id } });
    }
  });

  it("индексация базы знаний пишет расход в журнал с endpoint embeddings-batch:knowledge (а не embeddings:…)", async () => {
    const src = (await import("node:fs")).readFileSync(path.resolve(__dirname, "../src/lib/semanticIndex.ts"), "utf8");
    expect(src).toContain('ledger: "knowledge"');
  });
});

describe("фото: путь на диске и пометка причины", () => {
  it("миниатюра из /uploads/thumbs/ находится в подпапке, а выход за uploads — отказ", () => {
    expect(photoDiskPath("/uploads/thumbs/a.jpg")).toBe(path.join(uploadsDir, "thumbs", "a.jpg"));
    expect(photoDiskPath("/uploads/a.jpg")).toBe(path.join(uploadsDir, "a.jpg"));
    expect(photoDiskPath("https://crm.example/uploads/thumbs/b.jpg?v=2")).toBe(path.join(uploadsDir, "thumbs", "b.jpg"));
    expect(photoDiskPath("/uploads/../../etc/passwd")).toBeNull();
    expect(photoDiskPath("")).toBeNull();
  });

  it("фото без файла на диске получает пометку skip:missing (не «проверено» навсегда), пустой вектор", async () => {
    await setSwitches({ propertyPhotoEmbeddingsEnabled: true, embeddingReindexEnabled: true });
    const p = await prisma.property.create({
      data: { title: `Фото ${runId}`, type: "APARTMENT", rooms: 1, areaSqm: 40, price: 400000, currency: "TJS", districtId: ids.district, address: null, condition: "GOOD", amenities: [],
        photos: { create: [{ url: `/uploads/${runId}-нет.jpg`, thumbUrl: `/uploads/thumbs/${runId}-нет.jpg`, order: 0 }] } },
      include: { photos: { select: { id: true } } },
    });
    ids.props.push(p.id);
    for (let i = 0; i < 30; i++) {
      await reindexSemanticTick(new Date());
      if (await prisma.semanticEmbedding.findFirst({ where: { kind: "property_photo", refId: p.photos[0].id } })) break;
    }
    const row = await prisma.semanticEmbedding.findFirst({ where: { kind: "property_photo", refId: p.photos[0].id } });
    expect(row?.textHash).toBe("skip:missing");
    expect(row?.embedding).toEqual([]);
  });
});

describe("лимиты прохода по видам", () => {
  it("у каждого вида свой предел чтения, фото — больше", () => {
    expect(SEMANTIC_SCAN_PER_KIND.client_profile).toBeGreaterThan(0);
    expect(SEMANTIC_SCAN_PER_KIND.conversation).toBeGreaterThan(0);
    expect(SEMANTIC_SCAN_PER_KIND.property_photo).toBeGreaterThanOrEqual(SEMANTIC_SCAN_PER_KIND.call);
  });
});

describe("бот: Google «лежит» — поиск минуту не ждёт его", () => {
  it("после сбоя второй вызов не идёт в сеть; память сбрасывается", async () => {
    await setSwitches({ embeddingModelV2Enabled: false });
    mode = "down";
    expect(await semanticPropertySearch("светлая квартира")).toEqual([]);
    expect(embeddingProviderPaused()).toBe(true);
    const before = fetchMock.mock.calls.length;
    expect(await semanticPropertySearch("ещё запрос")).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(before);
    resetEmbeddingSearchMemory();
    expect(embeddingProviderPaused()).toBe(false);
  });
});

describe("каскад: окончательное удаление клиента убирает его векторы", () => {
  it("SemanticEmbedding уходит вместе с клиентом (внешний ключ ON DELETE CASCADE)", async () => {
    const tail = String(Date.now()).slice(-6);
    const client = await prisma.client.create({ data: { fullName: `Каскад ${runId}`, phone: `+992771${tail.slice(-4)}91`, source: "WHATSAPP" } });
    ids.clients.push(client.id);
    await prisma.$executeRaw`INSERT INTO "SemanticEmbedding" ("id","kind","refId","clientId","model","textHash","embedding","createdAt","updatedAt")
      VALUES (gen_random_uuid()::text, 'client_profile', ${client.id}, ${client.id}, ${EMBEDDING_MODEL_V2}, 'h', ARRAY[1,2]::double precision[], ${new Date()}, ${new Date()})`;
    expect(await prisma.semanticEmbedding.count({ where: { clientId: client.id } })).toBe(1);
    await prisma.client.delete({ where: { id: client.id } });
    expect(await prisma.semanticEmbedding.count({ where: { clientId: client.id } })).toBe(0);
  });
});
