import path from "node:path";
import { promises as fs } from "node:fs";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЭМБЕДДИНГИ, ЭТАП 2 — где включён поиск по смыслу (29.11.2026, журнал 2026-11-29-embeddings-stage2).
 * Сеть подменена (ни одного платного вызова): «модель» считает вектор из буквенных триграмм, фото — из байтов.
 * Проверяется механика — индексация по видам и рубильникам, вырезание номеров, права агента, дубли, подсказки.
 */
vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: vi.fn(async () => ({ keys: ["test-key"], explicitCaching: false })),
}));

const { stripPhones } = await import("../src/ai/embeddings.js");
const idx = await import("../src/lib/semanticIndex.js");
const { resetEmbeddingSearchMemory } = await import("../src/lib/embeddingSearch.js");
const { semanticBonusFor } = await import("../src/lib/propertyMatch.js");
const { uploadsDir } = await import("../src/upload.js");
const { prisma } = await import("../src/db.js");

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
type Part = { text?: string; inline_data?: { mime_type: string; data: string } };
function vectorOf(request: { content: { parts: Part[] } }): number[] {
  const part = request.content.parts[0];
  if (part.inline_data) return fakeVector(part.inline_data.data.slice(0, 400));
  return fakeVector((part.text ?? "").replace(/^task: search result \| query: |^title: none \| text: /, ""));
}
const bodies: string[] = [];
const fetchMock = vi.fn(async (url: string, init: { body: string }) => {
  bodies.push(init.body);
  const body = JSON.parse(init.body);
  if (String(url).includes(":batchEmbedContents")) {
    return new Response(JSON.stringify({ embeddings: body.requests.map((r: never) => ({ values: vectorOf(r) })) }), { status: 200 });
  }
  return new Response(JSON.stringify({ embedding: { values: vectorOf(body) } }), { status: 200 });
});

const runId = `e2s${Date.now().toString(36)}`;
const SWITCHES = ["similarClientsHintEnabled", "propertyBuyerMatchHintEnabled", "semanticConversationSearchEnabled",
  "propertyPhotoEmbeddingsEnabled", "botSemanticPropertiesEnabled", "shabnamSemanticKnowledgeEnabled", "embeddingReindexEnabled"] as const;
async function setSwitches(data: Partial<Record<(typeof SWITCHES)[number], boolean>>) {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
  resetEmbeddingSearchMemory(); // выбор модели и «Google лежит» помнятся минуту (30.11.2026)
}
const ids = { agents: [] as string[], clients: [] as string[], props: [] as string[], convs: [] as string[], district: "", files: [] as string[] };
let agentA = "", agentB = "";
const tail = String(Date.now()).slice(-6);

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchMock);
  agentA = (await prisma.agent.create({ data: { fullName: `Агент А ${runId}`, phone: `+992931${tail.slice(-5)}1`, role: "AGENT", passwordHash: "x" } })).id;
  agentB = (await prisma.agent.create({ data: { fullName: `Агент Б ${runId}`, phone: `+992931${tail.slice(-5)}2`, role: "AGENT", passwordHash: "x" } })).id;
  ids.agents.push(agentA, agentB);
  ids.district = (await prisma.district.create({ data: { name: `Район ${runId}` } })).id;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.semanticEmbedding.deleteMany({ where: { OR: [{ clientId: { in: ids.clients } }, { propertyId: { in: ids.props } }, { refId: { in: [...ids.clients, ...ids.convs] } }] } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: ids.clients } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: ids.convs } } });
  await prisma.propertyPhoto.deleteMany({ where: { propertyId: { in: ids.props } } });
  await prisma.property.deleteMany({ where: { id: { in: ids.props } } });
  await prisma.client.deleteMany({ where: { id: { in: ids.clients } } });
  await prisma.agent.deleteMany({ where: { id: { in: ids.agents } } });
  await prisma.district.deleteMany({ where: { id: ids.district } });
  for (const f of ids.files) await fs.rm(f, { force: true });
  await setSwitches(Object.fromEntries(SWITCHES.map((k) => [k, true])));
});
beforeEach(() => { fetchMock.mockClear(); bodies.length = 0; });

let phoneSeq = 0;
async function makeClient(agentId: string, data: { fullName: string; source?: "WHATSAPP" | "INSTAGRAM" | "PHONE_CALL"; notes?: string }) {
  phoneSeq++;
  const c = await prisma.client.create({ data: {
    fullName: data.fullName, phone: `+992771${tail.slice(-4)}${String(phoneSeq).padStart(2, "0")}`, source: data.source ?? "WHATSAPP",
    assignedAgentId: agentId, acceptedAt: new Date(), desiredType: "APARTMENT", desiredRooms: 2,
    requirementsNotesPlain: data.notes ?? null, desiredDistrictId: ids.district,
  } });
  ids.clients.push(c.id);
  return c.id;
}

/** Фон, пока вид не досчитан (общая база: в очереди могут стоять чужие записи). */
async function tickUntil(done: () => Promise<boolean>, rounds = 25) {
  for (let i = 0; i < rounds && !(await done()); i++) await idx.reindexSemanticTick(new Date());
}
const rowOf = (kind: string, refId: string) => prisma.semanticEmbedding.findFirst({ where: { kind, refId, model: idx.SEMANTIC_MODEL } });

describe("номера телефонов не уходят в Google и в индекс", () => {
  it("9+ цифр — [номер]; цена, этаж, площадь остаются", () => {
    expect(stripPhones("звоните +992 90 123 45 67 или 901234567")).toBe("звоните [номер] или [номер]");
    expect(stripPhones("до 1 450 000 сомони, 64 м², 5 этаж")).toBe("до 1 450 000 сомони, 64 м², 5 этаж");
  });
  it("в тексте переписки — только реплики клиента, без номеров", () => {
    const text = idx.conversationClientText([
      { role: "user", content: "Ищу тихую квартиру, мой номер 93 555 12 34" },
      { role: "assistant", content: "Ответ бота не индексируем" },
    ]);
    expect(text).toBe("Ищу тихую квартиру, мой номер [номер]");
  });
});

describe("фон и поиск (база)", () => {
  it("переписка, звонок и пожелания индексируются, номера в запросах к Google не попадают; агент видит только своих", async () => {
    await setSwitches({ embeddingReindexEnabled: true, semanticConversationSearchEnabled: true });
    const mine = await makeClient(agentA, { fullName: `Фаррух ${runId}`, notes: "ипотека, рассрочка" });
    const other = await makeClient(agentB, { fullName: `Зарина ${runId}`, notes: "дом с садом" });
    const conv = await prisma.botConversation.create({ data: { channel: "whatsapp", subscriberId: `sub-${runId}`, clientId: mine,
      messages: [{ role: "user", content: "Можно ли взять квартиру в ипотеку? Мой номер 93 555 12 34" }] } });
    ids.convs.push(conv.id);
    // «Клиент замолчал» — переписка старше CONVERSATION_SETTLE_MS.
    await prisma.$executeRaw`UPDATE "BotConversation" SET "updatedAt" = ${new Date(Date.now() - 3_600_000)} WHERE "id" = ${conv.id}`;
    const call = await prisma.interaction.create({ data: { clientId: other, agentId: agentB, type: "CALL", notes: "звонок",
      transcriptRu: "Клиентка жаловалась на шум от дороги под окнами" } });

    await tickUntil(async () => !!(await rowOf("conversation", conv.id)) && !!(await rowOf("call", call.id)) && !!(await rowOf("client_profile", mine)));
    expect((await rowOf("conversation", conv.id))?.embedding.length).toBe(256);
    expect((await rowOf("call", call.id))?.clientId).toBe(other);
    expect(bodies.join("\n")).not.toMatch(/93 555 12 34|935551234/);

    const forA = await idx.semanticClientSearch("ипотека", { scope: agentA, limit: 50 });
    expect(forA.map((m) => m.clientId)).toContain(mine);
    expect(forA.map((m) => m.clientId)).not.toContain(other);
    const forBoss = await idx.semanticClientSearch("жаловалась на шум от дороги", { scope: undefined, limit: 50 });
    expect(forBoss.find((m) => m.clientId === other)?.matchedIn).toBe("call");
  });

  it("рубильник переписки ВЫКЛ — переписка не индексируется и поиск пуст", async () => {
    const c = await makeClient(agentA, { fullName: `Выкл ${runId}` });
    const conv = await prisma.botConversation.create({ data: { channel: "whatsapp", subscriberId: `sub2-${runId}`, clientId: c,
      messages: [{ role: "user", content: "Нужна квартира у метро" }] } });
    ids.convs.push(conv.id);
    await prisma.$executeRaw`UPDATE "BotConversation" SET "updatedAt" = ${new Date(Date.now() - 3_600_000)} WHERE "id" = ${conv.id}`;
    await setSwitches({ semanticConversationSearchEnabled: false, similarClientsHintEnabled: false, propertyBuyerMatchHintEnabled: false });
    for (let i = 0; i < 3; i++) await idx.reindexSemanticTick(new Date());
    expect(await rowOf("conversation", conv.id)).toBeNull();
    expect(await idx.semanticClientSearch("у метро", { scope: undefined })).toEqual([]);
    await setSwitches({ semanticConversationSearchEnabled: true, similarClientsHintEnabled: true, propertyBuyerMatchHintEnabled: true });
  });

  it("похожий клиент из другого канала с тем же именем — «возможно, тот же человек»; чужой агенту не виден", async () => {
    const a = await makeClient(agentA, { fullName: `Дилшод ${runId}`, source: "WHATSAPP", notes: "тихий двор, рядом школа, второй этаж" });
    const b = await makeClient(agentA, { fullName: `Дилшод ${runId} инста`, source: "INSTAGRAM", notes: "тихий двор, рядом школа, второй этаж" });
    const foreign = await makeClient(agentB, { fullName: `Дилшод ${runId} чужой`, source: "INSTAGRAM", notes: "тихий двор, рядом школа, второй этаж" });
    await tickUntil(async () => !!(await rowOf("client_profile", a)) && !!(await rowOf("client_profile", b)) && !!(await rowOf("client_profile", foreign)));
    const hints = await idx.similarClients(a, agentA, 50);
    expect(hints.find((h) => h.clientId === b)?.possibleDuplicate).toBe(true);
    expect(hints.map((h) => h.clientId)).not.toContain(foreign);
    expect((await idx.similarClients(a, undefined, 50)).map((h) => h.clientId)).toContain(foreign);
  });

  it("объект → покупатели: без вектора объекта — null (ждём фон), с вектором — ближайшие по пожеланиям, чужие агенту не видны", async () => {
    const buyer = await makeClient(agentA, { fullName: `Покупатель ${runId}`, notes: "панорамные окна, вид на горы, подземная парковка" });
    await tickUntil(async () => !!(await rowOf("client_profile", buyer)));
    const p = await prisma.property.create({ data: { title: `Объект ${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 70, price: 900000, currency: "TJS",
      districtId: ids.district, address: null, condition: "GOOD", amenities: [], description: "панорамные окна, вид на горы" } });
    ids.props.push(p.id);
    expect(await idx.buyerMatchesForProperty(p.id, agentA)).toBeNull();
    const profile = await rowOf("client_profile", buyer);
    await prisma.property.update({ where: { id: p.id }, data: { embeddingV2: profile!.embedding, embeddingV2UpdatedAt: new Date() } });
    expect((await idx.buyerMatchesForProperty(p.id, agentA))?.[0]?.clientId).toBe(buyer);
    expect((await idx.buyerMatchesForProperty(p.id, agentB))?.map((m) => m.clientId)).not.toContain(buyer);
  });

  it("фото: одно и то же фото у двух объектов — вероятный дубль; запрос к Google — inline_data JPEG", async () => {
    await setSwitches({ propertyPhotoEmbeddingsEnabled: true });
    await fs.mkdir(uploadsDir, { recursive: true });
    const file = path.join(uploadsDir, `${runId}-same.png`);
    await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 40, b: 90 } } }).png().toFile(file);
    ids.files.push(file);
    const made: string[] = [];
    for (const n of [1, 2]) {
      const p = await prisma.property.create({ data: { title: `Фото ${n} ${runId}`, type: "APARTMENT", rooms: 1, areaSqm: 40, price: 400000, currency: "TJS",
        districtId: ids.district, address: null, condition: "GOOD", amenities: [], description: null,
        photos: { create: [{ url: `/uploads/${runId}-same.png`, thumbUrl: `/uploads/${runId}-same.png`, order: 0 }] } } });
      ids.props.push(p.id); made.push(p.id);
    }
    const photoRows = () => prisma.semanticEmbedding.count({ where: { kind: "property_photo", propertyId: { in: made }, NOT: { embedding: { isEmpty: true } } } });
    await tickUntil(async () => (await photoRows()) === 2, 40);
    expect(await photoRows()).toBe(2);
    expect(bodies.some((b) => b.includes('"inline_data"') && b.includes('"image/jpeg"'))).toBe(true);
    const similar = await idx.similarPropertiesByPhoto(made[0]);
    expect(similar?.find((s) => s.propertyId === made[1])?.probableDuplicate).toBe(true);
  });

  it("бот: бонус по смыслу — ближайшему из пула, рубильник ВЫКЛ — без бонуса и без вызова Google", async () => {
    const pool: string[] = [];
    for (const d of ["рядом школа и детский сад, тихий двор", "шумная улица, рядом базар", "офис в центре"]) {
      const p = await prisma.property.create({ data: { title: `Бот ${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 700000, currency: "TJS",
        districtId: ids.district, address: null, condition: "GOOD", amenities: [], description: d, embedding: fakeVector(d), embeddingUpdatedAt: new Date() } });
      ids.props.push(p.id); pool.push(p.id);
    }
    await setSwitches({ botSemanticPropertiesEnabled: true });
    const bonus = await semanticBonusFor("рядом школа и детский сад, тихий двор", pool);
    expect(bonus.get(pool[0])).toBe(2);
    await setSwitches({ botSemanticPropertiesEnabled: false });
    fetchMock.mockClear();
    expect((await semanticBonusFor("хочу тихий двор", pool)).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    await setSwitches({ botSemanticPropertiesEnabled: true });
  });

  it("дневной предел фона выбран — фон этапа 2 не зовёт Google", async () => {
    const c = await makeClient(agentA, { fullName: `Предел ${runId}`, notes: "любые пожелания" });
    await prisma.aiLog.create({ data: { endpoint: `embeddings-batch:${runId}`, model: "gemini-embedding-2", costUsd: 1, ms: 1, ok: true } });
    fetchMock.mockClear();
    await idx.reindexSemanticTick(new Date());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await rowOf("client_profile", c)).toBeNull();
    await prisma.aiLog.deleteMany({ where: { endpoint: `embeddings-batch:${runId}` } });
  });
});
