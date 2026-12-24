import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import request from "supertest";

/**
 * АВТОПОДБОР НЕ ТОПИТ ИСТОРИЮ (поток Q, 25.12.2026, lib/autoMatchHistory.ts).
 *
 * Дедуп — таблица AutoMatchNotice, в истории — одна строка на клиента в день по Душанбе.
 * Часы заморожены (только Date, таймеры живые): тест не зависит ни от даты, ни от времени
 * суток — прогон в полночь по Душанбе иначе разрезал бы «один день» на два.
 */
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn().mockResolvedValue(0),
}));
const { sendPushToAgent } = await import("../src/push.js");
const { prisma } = await import("../src/db.js");
const { app } = await import("../src/app.js");
const { notifyWaitingBuyersOfNewProperty } = await import("../src/lib/propertyMatchFilter.js");
const { mergeClients } = await import("../src/lib/clientMerge.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { autoMatchDayOf, autoMatchDigestNotes, writeAutoMatchDigest, parseAutoMatchItems } = await import("../src/lib/autoMatchHistory.js");

/** Старая построчная запись автоподбора (как писал код до 25.12.2026). */
function legacyRow(clientId: string, p: { id: string; shortId: number }, at: Date, task?: { nextAction: string; nextActionDate: Date }) {
  return {
    clientId, actorKind: "AI" as const, subjectAgentId: agentId, type: "SYSTEM" as const, propertyId: p.id,
    notes: `Автоподбор: появился подходящий объект №${p.shortId} — тест`, matchNotifiedPriceTjs: 400000, createdAt: at,
    ...(task ?? {}),
  };
}

const runId = Date.now();
const tail = String(runId).slice(-6);
const password = "testpass123";
const clientIds: string[] = [];
const propertyIds: string[] = [];
const districtIds: string[] = [];
let agentId = "";
let token = "";
let fieldAgentId = "";
let fieldToken = "";

// Полдень по Душанбе сегодняшнего дня (07:00 UTC): от реального времени суток не зависит.
const FROZEN = new Date(`${new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)}T07:00:00.000Z`);

async function district() {
  const d = await prisma.district.create({ data: { name: `Свёртка-${runId}-${districtIds.length}` } });
  districtIds.push(d.id);
  return d.id;
}

async function client(districtId: string, data: Record<string, unknown> = {}) {
  const c = await prisma.client.create({
    data: {
      fullName: `Покупатель свёртки ${clientIds.length}`,
      phone: `+99290${tail}${String(clientIds.length).padStart(3, "0")}`,
      status: "NEW", kind: "BUYER", workStatus: "ACTIVE", source: "WEBSITE",
      assignedAgentId: agentId, acceptedAt: new Date(), currency: "TJS",
      desiredDistrictId: districtId, budgetMax: 450000,
      ...data,
    } as never,
  });
  clientIds.push(c.id);
  return c;
}

async function property(districtId: string, data: Record<string, unknown> = {}) {
  const p = await prisma.property.create({
    data: {
      title: `Объект свёртки ${propertyIds.length}`, type: "APARTMENT", areaSqm: 60, rooms: 3, price: 400000, currency: "TJS",
      districtId, address: "Тестовая свёртки, 1", condition: "GOOD", status: "AVAILABLE", ...data,
    } as never,
  });
  propertyIds.push(p.id);
  return p;
}

const digests = (clientId: string) =>
  prisma.interaction.findMany({ where: { clientId, autoMatchDay: { not: null } }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  agentId = (await prisma.agent.create({
    data: { fullName: `Агент свёртки ${runId}`, phone: `+992946${tail}`, role: "ADMIN", passwordHash: await bcrypt.hash(password, 10) },
  })).id;
  token = (await request(app).post("/api/v1/auth/login").send({ phone: `+992946${tail}`, password })).body.accessToken;
  // Рядовой агент: «просроченные задачи» в подсказках считаются только по его клиентам.
  fieldAgentId = (await prisma.agent.create({
    data: { fullName: `Агент поля ${runId}`, phone: `+992947${tail}`, role: "AGENT", passwordHash: await bcrypt.hash(password, 10) },
  })).id;
  fieldToken = (await request(app).post("/api/v1/auth/login").send({ phone: `+992947${tail}`, password })).body.accessToken;
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: FROZEN });
});
afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  vi.useRealTimers();
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.interaction.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.district.deleteMany({ where: { id: { in: districtIds } } });
  await deleteAgentsWithTraces([agentId, fieldAgentId]).catch(() => undefined);
});

describe("текст суточной строки", () => {
  const it3 = (n: number, drop = false) => Array.from({ length: n }, (_, k) => ({ id: `p${k}`, shortId: 10 + k, drop }));
  it("число и падежи, первые три номера и «ещё N»", () => {
    expect(autoMatchDigestNotes(it3(1))).toBe("Автоподбор: за день подошёл 1 объект: №10");
    expect(autoMatchDigestNotes(it3(2))).toBe("Автоподбор: за день подошло 2 объекта: №10, №11");
    expect(autoMatchDigestNotes(it3(14))).toBe("Автоподбор: за день подошло 14 объектов: №10, №11, №12 и ещё 11");
    expect(autoMatchDigestNotes(it3(21))).toContain("подошёл 21 объект:");
    expect(autoMatchDigestNotes(it3(11))).toContain("подошло 11 объектов:");
    expect(autoMatchDigestNotes([...it3(2), { id: "d", shortId: 7, drop: true }])).toBe(
      "Автоподбор: за день подошло 2 объекта: №10, №11; подешевел 1 объект: №7"
    );
    expect(autoMatchDigestNotes(it3(2, true))).toBe("Автоподбор: за день подешевели 2 объекта: №10, №11");
    expect(autoMatchDigestNotes([{ id: "x", shortId: 5, drop: false, near: "300 м от ЦУМа" }])).toBe(
      "Автоподбор: за день подошёл 1 объект: №5 (300 м от ЦУМа)"
    );
  });
});

describe("одна строка на клиента в день", () => {
  it("два объекта за день — одна строка с двумя номерами; повтор того же объекта молчит", async () => {
    const d = await district();
    const c = await client(d);
    const p1 = await property(d);
    const p2 = await property(d);

    await notifyWaitingBuyersOfNewProperty(p1);
    await notifyWaitingBuyersOfNewProperty(p2);
    const rows = await digests(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).toBe(`Автоподбор: за день подошло 2 объекта: №${p1.shortId}, №${p2.shortId}`);
    expect(parseAutoMatchItems(rows[0].autoMatchItems).map((i) => i.id)).toEqual([p1.id, p2.id]);
    expect(rows[0].actorKind).toBe("AI");
    expect(rows[0].agentId).toBeNull();
    expect(rows[0].subjectAgentId).toBe(agentId);
    expect(rows[0].autoMatchDay?.toISOString().slice(0, 10)).toBe(autoMatchDayOf(FROZEN).toISOString().slice(0, 10));
    const createdAt = rows[0].createdAt.getTime();

    await notifyWaitingBuyersOfNewProperty(p1);
    const again = await digests(c.id);
    expect(again).toHaveLength(1);
    expect(again[0].notes).toBe(rows[0].notes);
    expect(again[0].createdAt.getTime()).toBe(createdAt);
    expect(await prisma.autoMatchNotice.count({ where: { clientId: c.id } })).toBe(2);
    // Старых построчных записей больше не пишется.
    expect(await prisma.interaction.count({ where: { clientId: c.id, autoMatchDay: null } })).toBe(0);
  });

  it("подешевел — одна отметка в той же строке, цена дедупа обновлена, createdAt на месте", async () => {
    const d = await district();
    const c = await client(d);
    const p = await property(d, { price: 400000 });
    await notifyWaitingBuyersOfNewProperty(p);
    const before = (await digests(c.id))[0];
    vi.setSystemTime(new Date(FROZEN.getTime() + 3600_000));
    await notifyWaitingBuyersOfNewProperty({ ...p, price: 380000 });
    await notifyWaitingBuyersOfNewProperty({ ...p, price: 379000 }); // ещё −0,3% — не порог
    const rows = await digests(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].createdAt.getTime()).toBe(before.createdAt.getTime());
    expect(rows[0].notes).toBe(`Автоподбор: за день подешевел 1 объект: №${p.shortId}`);
    const notice = await prisma.autoMatchNotice.findUniqueOrThrow({ where: { clientId_propertyId: { clientId: c.id, propertyId: p.id } } });
    expect(Number(notice.priceTjs)).toBe(380000);
  });

  it("другой день — новая строка; прошлый день не меняется", async () => {
    const d = await district();
    const c = await client(d);
    const p1 = await property(d);
    const p2 = await property(d);
    await notifyWaitingBuyersOfNewProperty(p1);
    vi.setSystemTime(new Date(FROZEN.getTime() + 24 * 3600_000));
    await notifyWaitingBuyersOfNewProperty(p2);
    const rows = await digests(c.id);
    expect(rows).toHaveLength(2);
    expect(rows[0].notes).toBe(`Автоподбор: за день подошёл 1 объект: №${p1.shortId}`);
    expect(rows[1].notes).toBe(`Автоподбор: за день подошёл 1 объект: №${p2.shortId}`);
    expect(rows[1].autoMatchDay!.getTime() - rows[0].autoMatchDay!.getTime()).toBe(24 * 3600_000);
  });

  it("гонка: два разных объекта и два вызова на один объект одновременно — одна строка, без дублей", async () => {
    const d = await district();
    const c = await client(d);
    const p1 = await property(d);
    const p2 = await property(d);
    await Promise.all([notifyWaitingBuyersOfNewProperty(p1), notifyWaitingBuyersOfNewProperty(p2), notifyWaitingBuyersOfNewProperty(p1)]);
    const rows = await digests(c.id);
    expect(rows).toHaveLength(1);
    const ids = parseAutoMatchItems(rows[0].autoMatchItems).map((i) => i.id).sort();
    expect(ids).toEqual([p1.id, p2.id].sort());
    expect(await prisma.autoMatchNotice.count({ where: { clientId: c.id } })).toBe(2);
  });

  it("два объекта параллельно на общих клиентов (один отложенный) — без взаимной блокировки, ни одна партия не потеряна", async () => {
    // Раньше: дедуп вставлялся ДО замка клиента (внешний ключ берёт FOR KEY SHARE на
    // строку клиента), а задача отложенному — SELECT … FOR UPDATE той же строки. Две
    // партии на общего клиента сцеплялись, база снимала одну — партия молча терялась.
    for (let round = 0; round < 6; round++) {
      const d = await district();
      const deferred = await client(d, { workStatus: "DEFERRED" });
      const active = await client(d);
      const p1 = await property(d);
      const p2 = await property(d);
      await Promise.all([notifyWaitingBuyersOfNewProperty(p1), notifyWaitingBuyersOfNewProperty(p2)]);
      for (const c of [deferred, active]) {
        expect(await prisma.autoMatchNotice.count({ where: { clientId: c.id } }), `круг ${round}`).toBe(2);
        const rows = await digests(c.id);
        expect(rows).toHaveLength(1);
        expect(parseAutoMatchItems(rows[0].autoMatchItems)).toHaveLength(2);
      }
      const open = await prisma.interaction.count({ where: { clientId: deferred.id, nextAction: { not: null }, completedAt: null } });
      expect(open).toBe(1);
    }
  });

  it("отложенный клиент: срочный пуш на каждый объект, но одна открытая задача «Позвонить» в день", async () => {
    const push = vi.mocked(sendPushToAgent);
    push.mockClear();
    const d = await district();
    const c = await client(d, { workStatus: "DEFERRED" });
    const p1 = await property(d);
    const p2 = await property(d);
    await notifyWaitingBuyersOfNewProperty(p1);
    await notifyWaitingBuyersOfNewProperty(p2);
    const rows = await digests(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].nextAction).toBe(`Позвонить — появился подходящий объект №${p1.shortId}`);
    expect(rows[0].nextActionDate).not.toBeNull();
    const open = await prisma.interaction.count({ where: { clientId: c.id, nextAction: { not: null }, completedAt: null, taskCancelledAt: null } });
    expect(open).toBe(1);
    const tags = push.mock.calls.map(([, payload]) => payload.tag);
    expect(tags).toContain(`match-alert-deferred-${c.id}-${p1.id}`);
    expect(tags).toContain(`match-alert-deferred-${c.id}-${p2.id}`);
  });

  it("строку пишет и задачу открывает writeAutoMatchDigest по заданному времени — без «сегодня»", async () => {
    const d = await district();
    const c = await client(d);
    const day1 = new Date("2031-03-10T18:59:00.000Z"); // 23:59 по Душанбе
    const day2 = new Date("2031-03-10T19:01:00.000Z"); // 00:01 следующего дня
    const item = (shortId: number) => ({ id: null, shortId, drop: false });
    await prisma.$transaction((tx) => writeAutoMatchDigest(tx, { clientId: c.id, subjectAgentId: agentId, item: item(1), deferredTask: null, at: day1 }));
    await prisma.$transaction((tx) => writeAutoMatchDigest(tx, { clientId: c.id, subjectAgentId: agentId, item: item(2), deferredTask: null, at: day1 }));
    await prisma.$transaction((tx) => writeAutoMatchDigest(tx, { clientId: c.id, subjectAgentId: agentId, item: item(3), deferredTask: null, at: day2 }));
    const rows = await digests(c.id);
    expect(rows.map((r) => r.notes)).toEqual([
      "Автоподбор: за день подошло 2 объекта: №1, №2",
      "Автоподбор: за день подошёл 1 объект: №3",
    ]);
  });
});

describe("чтение истории", () => {
  it("звонок виден в истории при 150 старых строках автоподбора; они свёрнуты", async () => {
    vi.useRealTimers(); // вход по токену проверяет срок по настоящим часам
    const d = await district();
    const c = await client(d);
    const p = await property(d);
    const base = FROZEN.getTime() - 3 * 24 * 3600_000;
    await prisma.interaction.create({
      data: { clientId: c.id, agentId, type: "CALL", notes: "Разговор с клиентом о бюджете", createdAt: new Date(base) },
    });
    await prisma.interaction.createMany({
      data: Array.from({ length: 150 }, (_, k) => ({
        clientId: c.id, actorKind: "AI" as const, subjectAgentId: agentId, type: "SYSTEM" as const, propertyId: p.id,
        notes: `Автоподбор: появился подходящий объект №${p.shortId} — тест — для клиента №${c.shortId}`,
        matchNotifiedPriceTjs: 400000, createdAt: new Date(base + (k + 1) * 60_000),
      })),
    });
    const res = await request(app).get(`/api/v1/clients/${c.shortId}/timeline?limit=20`).set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    const types = (res.body.items as Array<{ type: string; notes: string }>).map((i) => i.type);
    expect(types).toContain("CALL");
    expect((res.body.items as Array<{ notes: string }>).some((i) => i.notes.startsWith("Автоподбор: появился"))).toBe(false);
    expect(res.body.total).toBe(1);

    const card = await request(app).get(`/api/v1/clients/${c.shortId}`).set("Authorization", `Bearer ${token}`);
    expect(card.status).toBe(200);
    expect((card.body.interactions as Array<{ type: string }>).map((i) => i.type)).toContain("CALL");
    expect(card.body.interactionsTotal).toBe(1);
  });
});

describe("миграция 20261225070000", () => {
  const sql = readFileSync(new URL("../prisma/migrations/20261225070000_auto_match_notice_daily_history/migration.sql", import.meta.url), "utf8")
    .replace(/\r\n/g, "\n")
    .split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  const noticeInsert = /INSERT INTO "AutoMatchNotice"[\s\S]*?;/.exec(sql)![0];
  // Последняя инструкция файла; внутри неё есть «; » в тексте строки — режем до конца файла.
  const digestInsert = sql.slice(sql.indexOf("WITH legacy AS")).trim();

  it("переносит последнюю цену пары и сворачивает старые дни; старый объект повторно не уведомляется", async () => {
    vi.useRealTimers();
    const d = await district();
    const c = await client(d);
    const p1 = await property(d);
    const p2 = await property(d);
    const day1 = new Date("2026-11-01T05:00:00.000Z");
    const day2 = new Date("2026-11-02T05:00:00.000Z");
    const legacy = (propertyId: string, shortId: number, at: Date, price: number | null, drop = false) => ({
      clientId: c.id, actorKind: "AI" as const, subjectAgentId: agentId, type: "SYSTEM" as const, propertyId,
      notes: drop
        ? `Автоподбор: снижена цена на подходящем объекте №${shortId} — тест — для клиента №${c.shortId}`
        : `Автоподбор: появился подходящий объект №${shortId} — тест — для клиента №${c.shortId}`,
      matchNotifiedPriceTjs: price, createdAt: at,
    });
    await prisma.interaction.createMany({
      data: [
        legacy(p1.id, p1.shortId, day1, null), // запись до 14.09 — без цены
        legacy(p2.id, p2.shortId, new Date(day1.getTime() + 60_000), 400000),
        legacy(p2.id, p2.shortId, day2, 370000, true),
      ],
    });
    const before = await prisma.interaction.findMany({ where: { clientId: c.id }, orderBy: { createdAt: "asc" } });

    class Rollback extends Error {
      constructor(readonly payload: unknown) { super("rollback"); }
    }
    let captured: { notices: Array<{ propertyId: string; priceTjs: unknown; notifiedAt: Date }>; digests: Array<Record<string, unknown>> } | null = null;
    try {
      await prisma.$transaction(async (tx) => {
        // Чужие пары из других прогонов могут уже стоять в таблице — сам перенос это не проверяет.
        await tx.$executeRawUnsafe(noticeInsert.replace(/;\s*$/, ` ON CONFLICT ("clientId", "propertyId") DO NOTHING`));
        await tx.$executeRawUnsafe(digestInsert);
        const notices = await tx.autoMatchNotice.findMany({ where: { clientId: c.id }, select: { propertyId: true, priceTjs: true, notifiedAt: true } });
        const rows = await tx.interaction.findMany({ where: { clientId: c.id, autoMatchDay: { not: null } }, orderBy: { createdAt: "asc" } });
        throw new Rollback({ notices, digests: rows });
      }, { timeout: 60_000 });
    } catch (err) {
      if (!(err instanceof Rollback)) throw err;
      captured = err.payload as typeof captured;
    }
    expect(captured).not.toBeNull();
    const byProp = new Map(captured!.notices.map((n) => [n.propertyId, n]));
    expect(byProp.get(p1.id)!.priceTjs).toBeNull();
    expect(Number(byProp.get(p2.id)!.priceTjs)).toBe(370000);
    expect(captured!.digests).toHaveLength(2);
    expect(captured!.digests[0].notes).toBe(autoMatchDigestNotes([
      { id: p1.id, shortId: p1.shortId, drop: false },
      { id: p2.id, shortId: p2.shortId, drop: false },
    ]));
    expect(captured!.digests[1].notes).toBe(autoMatchDigestNotes([{ id: p2.id, shortId: p2.shortId, drop: true }]));
    expect((captured!.digests[0].createdAt as Date).getTime()).toBe(day1.getTime());
    // Старые строки не тронуты.
    expect(await prisma.interaction.findMany({ where: { clientId: c.id }, orderBy: { createdAt: "asc" } })).toEqual(before);

    // Состояние после миграции (те же строки, уже насовсем) — старый объект молчит.
    for (const n of captured!.notices) {
      await prisma.autoMatchNotice.create({ data: { clientId: c.id, propertyId: n.propertyId, priceTjs: n.priceTjs as never, notifiedAt: n.notifiedAt } });
    }
    vi.useFakeTimers({ toFake: ["Date"], now: FROZEN });
    await notifyWaitingBuyersOfNewProperty(p1);
    await notifyWaitingBuyersOfNewProperty(p2);
    expect(await prisma.interaction.count({ where: { clientId: c.id, autoMatchDay: { not: null } } })).toBe(0);
  });
});

describe("слияние карточек и Корзина", () => {
  it("пара есть у обеих карточек — остаётся более свежая; своя пара дубля переезжает", async () => {
    vi.useRealTimers();
    const d = await district();
    const primary = await client(d);
    const duplicate = await client(d);
    const shared = await property(d);
    const own = await property(d);
    await prisma.autoMatchNotice.createMany({
      data: [
        { clientId: primary.id, propertyId: shared.id, priceTjs: 400000, notifiedAt: new Date("2026-12-01T00:00:00Z") },
        { clientId: duplicate.id, propertyId: shared.id, priceTjs: 360000, notifiedAt: new Date("2026-12-05T00:00:00Z") },
        { clientId: duplicate.id, propertyId: own.id, priceTjs: 300000, notifiedAt: new Date("2026-12-02T00:00:00Z") },
      ],
    });
    await mergeClients(primary.id, duplicate.id, agentId, "тест: слияние с дедупом автоподбора");
    const after = await prisma.autoMatchNotice.findMany({ where: { clientId: { in: [primary.id, duplicate.id] } } });
    expect(after.filter((n) => n.clientId === duplicate.id)).toHaveLength(0);
    const sharedNotice = after.find((n) => n.propertyId === shared.id)!;
    expect(sharedNotice.clientId).toBe(primary.id);
    expect(Number(sharedNotice.priceTjs)).toBe(360000);
    expect(after.find((n) => n.propertyId === own.id)?.clientId).toBe(primary.id);
  });

  it("объект в Корзину и обратно — дедуп на месте, повтора нет; удалённый навсегда уносит свои строки", async () => {
    const d = await district();
    const c = await client(d);
    const p = await property(d);
    await notifyWaitingBuyersOfNewProperty(p);
    const first = (await digests(c.id))[0];
    await prisma.property.update({ where: { id: p.id }, data: { deletedAt: new Date() } });
    await prisma.property.update({ where: { id: p.id }, data: { deletedAt: null } });
    await notifyWaitingBuyersOfNewProperty(p);
    const rows = await digests(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).toBe(first.notes);
    await prisma.property.delete({ where: { id: p.id } });
    expect(await prisma.autoMatchNotice.count({ where: { propertyId: p.id } })).toBe(0);
  });
});

describe("ревью 25.12: задачи, день выката, удаление навсегда", () => {
  it("день выката: у отложенного клиента открыта старая задача за сегодня — вторая не появляется (и при готовой суточной строке)", async () => {
    const d = await district();
    const p0 = await property(d);
    const fresh = await client(d, { workStatus: "DEFERRED" });
    const backfilled = await client(d, { workStatus: "DEFERRED" });
    const morning = new Date(FROZEN.getTime() - 3 * 3600_000); // 09:00 по Душанбе того же дня
    const task = { nextAction: `Позвонить — появился подходящий объект №${p0.shortId}`, nextActionDate: new Date(FROZEN.getTime() + 3600_000) };
    await prisma.interaction.createMany({ data: [legacyRow(fresh.id, p0, morning, task), legacyRow(backfilled.id, p0, morning, task)] });
    // Миграция уже завела суточную строку за сегодня (без задачи) — второй случай.
    await prisma.$transaction((tx) =>
      writeAutoMatchDigest(tx, { clientId: backfilled.id, subjectAgentId: agentId, item: { id: p0.id, shortId: p0.shortId, drop: false }, deferredTask: null, at: morning })
    );
    const p1 = await property(d);
    await notifyWaitingBuyersOfNewProperty(p1);
    for (const c of [fresh, backfilled]) {
      const open = await prisma.interaction.count({ where: { clientId: c.id, nextAction: { not: null }, completedAt: null, taskCancelledAt: null } });
      expect(open).toBe(1);
      const rows = await digests(c.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].nextAction).toBeNull();
      expect(parseAutoMatchItems(rows[0].autoMatchItems).map((i) => i.id)).toContain(p1.id);
    }
  });

  it("просроченная задача «Позвонить» на суточной строке видна в подсказках; строка без задачи не прячет задачу агента", async () => {
    vi.useRealTimers();
    const d = await district();
    const longAgo = new Date(Date.now() - 3 * 86_400_000);
    // Отложенный: последняя запись — суточная строка с задачей на вчера.
    const deferred = await client(d, { workStatus: "DEFERRED", assignedAgentId: fieldAgentId });
    await prisma.$transaction((tx) =>
      writeAutoMatchDigest(tx, {
        clientId: deferred.id, subjectAgentId: fieldAgentId, item: { id: null, shortId: 1, drop: false },
        deferredTask: { nextAction: "Позвонить — появился подходящий объект №1", nextActionDate: new Date(Date.now() - 86_400_000) }, at: longAgo,
      })
    );
    // Обычный: задача агента просрочена, позже пришла суточная строка без задачи.
    const plain = await client(d, { assignedAgentId: fieldAgentId });
    await prisma.interaction.create({
      data: { clientId: plain.id, agentId: fieldAgentId, type: "CALL", notes: "Договорились созвониться", nextAction: "Перезвонить", nextActionDate: longAgo, createdAt: longAgo },
    });
    await prisma.$transaction((tx) =>
      writeAutoMatchDigest(tx, { clientId: plain.id, subjectAgentId: fieldAgentId, item: { id: null, shortId: 2, drop: false }, deferredTask: null, at: new Date() })
    );
    const res = await request(app).get("/api/v1/ai/insights").set("Authorization", `Bearer ${fieldToken}`);
    expect(res.status).toBe(200);
    const overdue = (res.body.overdueTasks as Array<{ id: string; nextAction: string }>).map((t) => t.id);
    expect(overdue).toContain(deferred.id);
    expect(overdue).toContain(plain.id);
  });

  it("объект удалён навсегда: в строке номер без ссылки, задача только по нему снята, по живому соседу — переписана", async () => {
    const d = await district();
    const both = await client(d, { workStatus: "DEFERRED" });
    const p1 = await property(d);
    await notifyWaitingBuyersOfNewProperty(p1);
    const only = await client(d, { workStatus: "DEFERRED" });
    await notifyWaitingBuyersOfNewProperty(p1); // «only» — первый раз; «both» — повтор, молчит
    const p2 = await property(d);
    await notifyWaitingBuyersOfNewProperty(p2); // обоим добавился p2; задача «only» уже есть по p1
    vi.useRealTimers();
    await prisma.property.update({ where: { id: p1.id }, data: { deletedAt: new Date() } });
    // Задача «only» должна называть только p1: убираем p2 из его строки, как будто p2 пришёл другому.
    const onlyRow = (await digests(only.id))[0];
    await prisma.interaction.update({
      where: { id: onlyRow.id },
      data: { autoMatchItems: parseAutoMatchItems(onlyRow.autoMatchItems).filter((i) => i.id === p1.id) as never },
    });
    const res = await request(app).delete(`/api/v1/properties/${p1.id}/permanent`).set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(204);
    propertyIds.splice(propertyIds.indexOf(p1.id), 1);

    const [bothRow] = await digests(both.id);
    const bothItems = parseAutoMatchItems(bothRow.autoMatchItems);
    expect(bothItems.find((i) => i.shortId === p1.shortId)?.id).toBeNull();
    expect(bothItems.find((i) => i.shortId === p2.shortId)?.id).toBe(p2.id);
    expect(bothRow.nextAction).toBe(`Позвонить — появился подходящий объект №${p2.shortId}`);

    const [onlyAfter] = await digests(only.id);
    expect(parseAutoMatchItems(onlyAfter.autoMatchItems)[0].id).toBeNull();
    expect(onlyAfter.nextAction).toBeNull();
    expect(onlyAfter.declinedAt).not.toBeNull();
  });
});
