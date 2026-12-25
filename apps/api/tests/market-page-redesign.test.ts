import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { dushanbeDateString } from "../src/lib/dushanbeTime.js";
import { resetOverpricedCache } from "../src/lib/market/overpriced.js";
import { resetSegmentSeriesCache, SEGMENT_SERIES_ROW_LIMIT } from "../src/lib/market/medianHistory.js";
import { priceReviewTag, resetPriceReviewMemory } from "../src/lib/market/priceReview.js";
import { deleteAgentsWithTraces } from "./helpers/cleanupAgents.js";
import { waitFor } from "./helpers/waitFor.js";
import { makeAgent, medianOf, seedMarketListings, segmentListingSpec } from "./helpers/marketFixtures.js";

const { sendPushToAgent } = vi.hoisted(() => ({ sendPushToAgent: vi.fn(async () => 1) }));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent,
}));

/**
 * Страница «Рынок» (06.12.2026): GET /market/history/segments (ряды для карточек одним запросом),
 * POST /market/overpriced/:propertyId/price-review («Предложить снизить цену») и новые поля карточки «дороже рынка»
 * (фото и ответственный). Что держим: ряд только по «район × комнаты» всего рынка (без «*», без нулевых комнат, без
 * собственников), старые края окна отсекаются, тип дома фильтрует; кнопка — 403 без права править чужие объекты,
 * 409 без ответственного, 400 на своём объекте, одно уведомление и второе нажатие за 24 часа ничего не шлёт.
 */

const runId = `${Date.now()}`.slice(-8);
const CITY = `Тест-город-${runId}`;
const CITY_LIMIT = `Тест-предел-${runId}`;
const DISTRICT = `Тест-рынок-${runId}`;
const agentIds: string[] = [];
const listingIds: string[] = [];
const propertyIds: string[] = [];
const districtIds: string[] = [];
let directorToken: string;
let agentToken: string;
let ropToken: string;
let editorToken: string;
let rop: { id: string };
let editor: { id: string };
let inactive: { id: string };
let director: { id: string };
let owner: { id: string };
let outsider: { id: string };
const ids: Record<string, string> = {};

const MEDIAN_PER_SQM = Math.round(medianOf(Array.from({ length: 10 }, (_, i) => segmentListingSpec(i).pricePerSqm)));
const estimate = (area: number) => Math.round(MEDIAN_PER_SQM * area);
const dayAgo = (n: number) => dushanbeDateString(new Date(Date.now() - n * 24 * 3600_000));

async function login(phone: string): Promise<string> {
  return (await request(app).post("/api/v1/auth/login").send({ phone, password: "testpass123" })).body.accessToken;
}

async function makeProperty(key: string, over: Record<string, unknown> = {}) {
  const p = await prisma.property.create({
    data: {
      title: `Рынок-стр-${key}-${runId}`, type: "APARTMENT", areaSqm: 60, rooms: 2, price: Math.round(estimate(60) * 1.18), currency: "TJS",
      districtId: districtIds[0], address: "Тест", condition: "GOOD", assignedAgentId: owner.id, ownerContact: "+992900000092",
      status: "AVAILABLE", ...over,
    },
  });
  propertyIds.push(p.id);
  ids[key] = p.id;
  return p;
}

const row = (day: string, over: Record<string, unknown> = {}) => ({
  day, city: CITY, districtName: DISTRICT, rooms: 2, building: "ANY", audience: "ALL", count: 12, medianPerSqmTjs: 8000, ...over,
});

beforeAll(async () => {
  director = await makeAgent(runId, "1", "DIRECTOR");
  owner = await makeAgent(runId, "2");
  outsider = await makeAgent(runId, "3");
  rop = await makeAgent(runId, "4", "HEAD_OF_SALES");
  editor = await makeAgent(runId, "5", "EDITOR");
  inactive = await makeAgent(runId, "6");
  await prisma.agent.update({ where: { id: inactive.id }, data: { isActive: false } });
  agentIds.push(director.id, owner.id, outsider.id, rop.id, editor.id, inactive.id);
  const phoneOf = async (id: string) => (await prisma.agent.findUniqueOrThrow({ where: { id }, select: { phone: true } })).phone;
  directorToken = await login(await phoneOf(director.id));
  agentToken = await login(await phoneOf(owner.id));
  ropToken = await login(await phoneOf(rop.id));
  editorToken = await login(await phoneOf(editor.id));

  districtIds.push((await prisma.district.create({ data: { name: DISTRICT } })).id);
  listingIds.push(...(await seedMarketListings(runId, DISTRICT, 2, 10)));

  await prisma.marketMedianDaily.createMany({
    data: [
      row(dayAgo(3), { medianPerSqmTjs: 8000 }),
      row(dayAgo(2), { medianPerSqmTjs: 8100 }),
      row(dayAgo(1), { medianPerSqmTjs: 8320 }),
      // Вне окна по умолчанию (90 суток).
      row(dayAgo(200), { medianPerSqmTjs: 5000 }),
      // Не должны попасть: собственники, любое число комнат, весь город, вторичка (при building=any), без медианы.
      row(dayAgo(1), { audience: "OWNERS", medianPerSqmTjs: 111 }),
      row(dayAgo(1), { rooms: 0, medianPerSqmTjs: 222 }),
      row(dayAgo(1), { districtName: "*", medianPerSqmTjs: 333 }),
      row(dayAgo(1), { building: "SECONDARY", medianPerSqmTjs: 9900 }),
      row(dayAgo(4), { rooms: 3, medianPerSqmTjs: null }),
    ],
  });

  await makeProperty("high");
  await makeProperty("noAgent", { assignedAgentId: null, intakeAgentId: null });
  await makeProperty("mine", { assignedAgentId: director.id });
  await makeProperty("intake", { assignedAgentId: null, intakeAgentId: owner.id });
  await makeProperty("suspect", { price: Math.round(estimate(60) * 1.6) });
  await makeProperty("inMarket", { price: estimate(60) });
  await makeProperty("sold", { status: "SOLD" });
  await makeProperty("intakeOnly", { assignedAgentId: null, intakeAgentId: owner.id });
  await makeProperty("inactiveOwner", { assignedAgentId: inactive.id });
  await makeProperty("repriced");
  await makeProperty("audited");
  await makeProperty("muted");
  await prisma.propertyPhoto.createMany({
    data: [
      { propertyId: ids.high, url: "/uploads/b.jpg", thumbUrl: "/uploads/b-t.jpg", order: 1 },
      { propertyId: ids.high, url: "/uploads/a.jpg", thumbUrl: "/uploads/a-t.jpg", order: 0 },
    ],
  });
  resetOverpricedCache();
});

beforeEach(() => {
  sendPushToAgent.mockClear();
  resetPriceReviewMemory();
});

afterAll(async () => {
  await prisma.notification.deleteMany({ where: { tag: { in: propertyIds.map(priceReviewTag) } } });
  await prisma.marketMedianDaily.deleteMany({ where: { city: { in: [CITY, CITY_LIMIT] } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.marketListing.deleteMany({ where: { id: { in: listingIds } } });
  await deleteAgentsWithTraces(agentIds);
  await prisma.district.deleteMany({ where: { id: { in: districtIds } } });
});

describe("GET /market/history/segments", () => {
  const get = (qs = "", auth = true) => {
    const r = request(app).get(`/api/v1/market/history/segments?city=${encodeURIComponent(CITY)}${qs}`);
    return auth ? r.set("Authorization", `Bearer ${directorToken}`) : r;
  };

  it("без входа 401; неверные параметры (days вне 7–180, лишнее поле) — 400", async () => {
    expect((await get("", false)).status).toBe(401);
    expect((await get("&days=3")).status).toBe(400);
    expect((await get("&days=181")).status).toBe(400);
    expect((await get("&foo=1")).status).toBe(400);
  });

  it("пустая таблица для города — пустые ряды, не ошибка", async () => {
    resetSegmentSeriesCache();
    const res = await request(app).get(`/api/v1/market/history/segments?city=${encodeURIComponent("Нет-такого-города")}`).set("Authorization", `Bearer ${directorToken}`);
    expect(res.status).toBe(200);
    expect(res.body.series).toEqual({});
  });

  it("один запрос — ряд по «район|комнаты», старые сутки первыми; собственники, «*», 0 комнат, вторичка и точки без медианы не попадают", async () => {
    resetSegmentSeriesCache();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ city: CITY, building: null, days: 90, truncated: false });
    expect(Object.keys(res.body.series)).toEqual([`${DISTRICT}|2`]);
    const points = res.body.series[`${DISTRICT}|2`] as { day: string; v: number }[];
    expect(points.map((p) => p.v)).toEqual([8000, 8100, 8320]);
    expect([...points.map((p) => p.day)].sort()).toEqual(points.map((p) => p.day));
  });

  it("окно days режет старый край; building=secondary берёт только ряд вторичек", async () => {
    resetSegmentSeriesCache();
    const wide = await get("&days=180");
    expect(wide.body.series[`${DISTRICT}|2`]).toHaveLength(3);
    const narrow = await get("&days=7");
    expect(narrow.body.series[`${DISTRICT}|2`].map((p: { v: number }) => p.v)).toEqual([8000, 8100, 8320]);
    const secondary = await get("&building=secondary");
    expect(secondary.body.building).toBe("secondary");
    expect(secondary.body.series[`${DISTRICT}|2`]).toEqual([{ day: dayAgo(1), v: 9900 }]);
  });

  it("предел: строк в базе больше SEGMENT_SERIES_ROW_LIMIT — ответ не больше предела, и берутся самые свежие сутки", async () => {
    const total = SEGMENT_SERIES_ROW_LIMIT + 100;
    await prisma.marketMedianDaily.createMany({
      data: Array.from({ length: total }, (_, i) => ({
        day: i < 100 ? dayAgo(30) : dayAgo(1), city: CITY_LIMIT, districtName: `Пред-${i}`, rooms: 1, building: "ANY", audience: "ALL", count: 12, medianPerSqmTjs: 7000,
      })),
    });
    resetSegmentSeriesCache();
    const res = await request(app).get(`/api/v1/market/history/segments?city=${encodeURIComponent(CITY_LIMIT)}`).set("Authorization", `Bearer ${directorToken}`);
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    const keys = Object.keys(res.body.series);
    expect(keys).toHaveLength(SEGMENT_SERIES_ROW_LIMIT);
    // Старые сутки (первые 100 строк) отброшены предельной выборкой раньше свежих.
    for (let n = 0; n < 100; n++) expect(res.body.series[`Пред-${n}|1`]).toBeUndefined();
  }, 60_000);
});

describe("GET /market/overpriced: поля карточки", () => {
  it("отдаёт первое фото по порядку и получателя просьбы (ответственный, а без него принимавший)", async () => {
    resetOverpricedCache();
    const res = await request(app).get("/api/v1/market/overpriced").set("Authorization", `Bearer ${agentToken}`);
    expect(res.status).toBe(200);
    const item = (res.body.items as Array<{ propertyId: string; coverThumbUrl: string | null; reviewRecipientId: string | null }>).find((i) => i.propertyId === ids.high);
    expect(item).toMatchObject({ coverThumbUrl: "/uploads/a-t.jpg", reviewRecipientId: owner.id });
    const noPhoto = (res.body.items as Array<{ propertyId: string; coverThumbUrl: string | null }>).find((i) => i.propertyId === ids.mine);
    expect(noPhoto?.coverThumbUrl).toBeNull();
    const intake = (res.body.items as Array<{ propertyId: string; reviewRecipientId: string | null }>).find((i) => i.propertyId === ids.intake);
    expect(intake?.reviewRecipientId).toBe(owner.id);
    const none = (res.body.items as Array<{ propertyId: string; reviewRecipientId: string | null }>).find((i) => i.propertyId === ids.noAgent);
    expect(none?.reviewRecipientId).toBeNull();
  });
});

describe("POST /market/overpriced/:propertyId/price-review", () => {
  const post = (id: string, token: string | null = directorToken) => {
    const r = request(app).post(`/api/v1/market/overpriced/${id}/price-review`).send({});
    return token ? r.set("Authorization", `Bearer ${token}`) : r;
  };

  it("без входа 401; агент и монтажёр (у него есть editForeign) — 403 и ничего не отправлено; РОП — 200", async () => {
    expect((await post(ids.high, null)).status).toBe(401);
    expect((await post(ids.high, agentToken)).status).toBe(403);
    expect((await post(ids.high, editorToken)).status).toBe(403);
    expect(sendPushToAgent).not.toHaveBeenCalled();
    const byRop = await post(ids.high, ropToken);
    expect(byRop.status).toBe(200);
    expect(byRop.body.delivered).toBe(true);
    expect(sendPushToAgent).toHaveBeenCalledTimes(1);
  });

  it("у объекта нет ответственного — 409; свой объект — 400; нет объекта или проданный — 404", async () => {
    const none = await post(ids.noAgent);
    expect(none.status).toBe(409);
    expect(none.body.error).toBe("У объекта нет ответственного агента");
    expect((await post(ids.mine)).status).toBe(400);
    expect((await post("net-takogo-obekta")).status).toBe(404);
    expect((await post(ids.sold)).status).toBe(404);
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("цена в рынке или похожа на ошибку в карточке (suspect) — 409, уведомления нет", async () => {
    expect((await post(ids.inMarket)).status).toBe(409);
    const suspect = await post(ids.suspect);
    expect(suspect.status).toBe(409);
    expect(suspect.body.error).toMatch(/ошибку в карточке/);
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("первое нажатие: одно уведомление ответственному нужного вида с адресом карточки и tag; ответ с именем получателя", async () => {
    const res = await post(ids.high);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ alreadySent: false, delivered: true, recipientName: "Агент" });
    expect(sendPushToAgent).toHaveBeenCalledTimes(1);
    const [recipient, payload] = sendPushToAgent.mock.calls[0] as unknown as [string, { kind: string; title: string; body: string; url: string; tag: string }];
    const prop = await prisma.property.findUniqueOrThrow({ where: { id: ids.high }, select: { shortId: true } });
    expect(recipient).toBe(owner.id);
    expect(payload).toMatchObject({
      kind: "market_price_review",
      title: `Цена выше рынка: №${prop.shortId}`,
      url: `/properties/${prop.shortId}`,
      tag: `market-price-review:${ids.high}`,
    });
    expect(payload.body).toBe("Просят на 18% выше похожих объявлений. Обсудите цену с собственником.");
  });

  it("второе нажатие за 24 часа ничего не шлёт и отвечает alreadySent", async () => {
    expect((await post(ids.high)).body.alreadySent).toBe(false);
    const second = await post(ids.high);
    expect(second.status).toBe(200);
    expect(second.body.alreadySent).toBe(true);
    expect(sendPushToAgent).toHaveBeenCalledTimes(1);
  });

  it("повтор после перезапуска (память пуста): строка ленты с тем же tag за сутки гасит отправку; старше суток — не гасит", async () => {
    const tag = priceReviewTag(ids.intake);
    const old = await prisma.notification.create({
      data: { agentId: owner.id, kind: "market_price_review", title: "Старое", body: "Старое", tag, createdAt: new Date(Date.now() - 25 * 3600_000) },
    });
    const first = await post(ids.intake);
    expect(first.body.alreadySent).toBe(false);
    expect(sendPushToAgent).toHaveBeenCalledTimes(1);

    sendPushToAgent.mockClear();
    resetPriceReviewMemory();
    await prisma.notification.update({ where: { id: old.id }, data: { createdAt: new Date() } });
    const again = await post(ids.intake);
    expect(again.body.alreadySent).toBe(true);
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("нет ответственного, но есть принимавший — просьба уходит принимавшему", async () => {
    const res = await post(ids.intakeOnly);
    expect(res.status).toBe(200);
    expect(sendPushToAgent).toHaveBeenCalledTimes(1);
    expect((sendPushToAgent.mock.calls[0] as unknown as [string])[0]).toBe(owner.id);
  });

  it("получатель отключён (isActive=false) — 409, уведомления нет", async () => {
    const res = await post(ids.inactiveOwner);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("У объекта нет ответственного агента");
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("после исправления площади просьба снизить цену не уходит", async () => {
    const p = await makeProperty("area", { areaSqm: 50, price: estimate(60) });
    resetOverpricedCache();
    const list = await request(app).get("/api/v1/market/overpriced").set("Authorization", `Bearer ${directorToken}`);
    expect(list.body.items).toContainEqual(expect.objectContaining({ propertyId: p.id, diffPercent: 20 }));
    await prisma.property.update({ where: { id: p.id }, data: { areaSqm: 60 } });
    expect((await post(p.id)).status).toBe(409);
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("цену снизили после расчёта списка (кэш ещё старый) — 409 «Цена уже в рынке», уведомления нет", async () => {
    resetOverpricedCache();
    const list = await request(app).get("/api/v1/market/overpriced").set("Authorization", `Bearer ${directorToken}`);
    expect((list.body.items as Array<{ propertyId: string }>).some((i) => i.propertyId === ids.repriced)).toBe(true);
    await prisma.property.update({ where: { id: ids.repriced }, data: { price: estimate(60) } });
    const res = await post(ids.repriced);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Цена уже в рынке");
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("процент в тексте — по свежей цене, а не по кэшу списка", async () => {
    await prisma.property.update({ where: { id: ids.audited }, data: { price: Math.round(estimate(60) * 1.12) } });
    const res = await post(ids.audited);
    expect(res.status).toBe(200);
    const payload = (sendPushToAgent.mock.calls[0] as unknown as [string, { body: string }])[1];
    expect(payload.body).toBe("Просят на 12% выше похожих объявлений. Обсудите цену с собственником.");
    await prisma.property.update({ where: { id: ids.audited }, data: { price: Math.round(estimate(60) * 1.18) } });
  });

  it("запись в журнал действий: PRICE_REVIEW_REQUEST с получателем и процентом; повтор новой записи не пишет", async () => {
    await prisma.auditLog.deleteMany({ where: { action: "PRICE_REVIEW_REQUEST", entityId: ids.muted } });
    const first = await post(ids.muted);
    expect(first.status).toBe(200);
    const rec = await waitFor(() => prisma.auditLog.findFirst({ where: { action: "PRICE_REVIEW_REQUEST", entityId: ids.muted } }), { label: "запись журнала" });
    expect(rec.agentId).toBe(director.id);
    expect(rec.meta).toMatchObject({ recipientAgentId: owner.id, diffPercent: 18 });
    expect((await post(ids.muted)).body.alreadySent).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(await prisma.auditLog.count({ where: { action: "PRICE_REVIEW_REQUEST", entityId: ids.muted } })).toBe(1);
  });

  it("агент отключил такие уведомления (отправка вернула 0) — delivered=false, отметки повтора нет: следующее нажатие пробует снова", async () => {
    sendPushToAgent.mockResolvedValueOnce(0);
    const first = await post(ids.high);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ alreadySent: false, delivered: false, recipientName: "Агент" });
    const second = await post(ids.high);
    expect(second.body).toMatchObject({ alreadySent: false, delivered: true });
    expect(sendPushToAgent).toHaveBeenCalledTimes(2);
  });

  it("два клика подряд одновременно — одно уведомление", async () => {
    const [a, b] = await Promise.all([post(ids.high), post(ids.high)]);
    const flags = [a.body.alreadySent, b.body.alreadySent].sort();
    expect(flags).toEqual([false, true]);
    expect(sendPushToAgent).toHaveBeenCalledTimes(1);
  });
});
