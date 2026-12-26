import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { isDuplicateDelivery, markProcessedMessageComplete, releaseProcessedMessage } from "../src/lib/webhookDedupe.js";

/**
 * ПОВТОР ПОСЛЕ СБОЯ И ПОВТОР КАК НОВОЕ СОБЫТИЕ (26.12.2026).
 * №1: заявка знакомого клиента, упавшая на поиске района, при повторе считалась дублем и терялась.
 * №4: «удалили на сайте → директор откатил → удалили снова» принималось за старый дубль: CRM считала объявление живым.
 */
const runId = Date.now();
const API_KEY = `test-repeat-${runId}`;
let districtId = "";
let clientId = "";
const propertyIds: string[] = [];
let savedHours: { workHoursStart: string; workHoursEnd: string } | null = null;

beforeAll(async () => {
  process.env.WEBSITE_LEAD_API_KEY = API_KEY;
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  savedHours = { workHoursStart: s.workHoursStart, workHoursEnd: s.workHoursEnd };
  await prisma.settings.update({ where: { id: "singleton" }, data: { workHoursStart: "00:00", workHoursEnd: "24:00" } });
  districtId = (await prisma.district.create({ data: { name: `Район повтора ${runId}` } })).id;
});

afterEach(() => { vi.restoreAllMocks(); });

afterAll(async () => {
  delete process.env.WEBSITE_LEAD_API_KEY;
  if (savedHours) await prisma.settings.update({ where: { id: "singleton" }, data: savedHours });
  await prisma.siteEditNotification.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.processedMessage.deleteMany({ where: { channel: { in: ["WEBSITE_LEAD", "SITE_LISTING_CHANGED", `REPEAT_${runId}`] } } });
});

const lead = (body: object) => request(app).post("/api/v1/webhooks/website-lead").set("X-Api-Key", API_KEY).send(body);
const changed = (body: object) => request(app).post("/api/v1/webhooks/site-listing-changed").set("X-Api-Key", API_KEY).send(body);
const events = (propertyId: string) => prisma.siteEditNotification.count({ where: { propertyId } });

async function listed() {
  const p = await prisma.property.create({ data: { title: `Объект повтора ${runId}-${propertyIds.length}`, type: "APARTMENT", areaSqm: 55, price: 50000,
    currency: "USD", districtId, address: "Повторная, 1", condition: "GOOD", status: "AVAILABLE", publishedOnSite: true, siteListingId: null } });
  propertyIds.push(p.id);
  return p.id;
}
async function reject(propertyId: string) {
  const last = await prisma.siteEditNotification.findFirstOrThrow({ where: { propertyId, resolvedAt: null }, orderBy: { createdAt: "desc" } });
  await prisma.siteEditNotification.update({ where: { id: last.id }, data: { resolution: "REJECTED", resolvedAt: new Date() } });
}

describe("заявка с сайта: сбой базы до заведения карточки", () => {
  it("повтор после сбоя проходит, а не считается дублем; третий такой же — уже дубль", async () => {
    const phone = `+992883${String(runId).slice(-6)}`;
    const first = await lead({ fullName: "Знакомый клиент", phone, comment: "Первая заявка" });
    expect(first.status).toBe(201);
    clientId = first.body.clientId;
    const payload = { fullName: "Знакомый клиент", phone, comment: "Хочу посмотреть вторую квартиру", districtName: `Район повтора ${runId}` };
    const notes = () => prisma.interaction.count({ where: { clientId, notes: { contains: "Хочу посмотреть вторую квартиру" } } });

    const broken = vi.spyOn(prisma.district, "findMany").mockRejectedValue(new Error("соединение с базой потеряно"));
    const brokenFirst = vi.spyOn(prisma.district, "findFirst").mockRejectedValue(new Error("соединение с базой потеряно"));
    expect((await lead(payload)).status).toBeGreaterThanOrEqual(500);
    expect(broken.mock.calls.length + brokenFirst.mock.calls.length).toBeGreaterThan(0);
    broken.mockRestore();
    brokenFirst.mockRestore();
    expect(await notes()).toBe(0);

    expect((await lead(payload)).status).toBeLessThan(300);
    expect(await notes()).toBeGreaterThan(0);
    const after = await notes();
    await lead(payload);
    expect(await notes()).toBe(after);
  });

  it("отметка снимается и тогда, когда база не ответила на само снятие с первого раза", async () => {
    const channel = `REPEAT_${runId}`;
    expect(await isDuplicateDelivery(channel, "m1")).toBe(false);
    const spy = vi.spyOn(prisma.processedMessage, "deleteMany").mockRejectedValueOnce(new Error("соединение с базой потеряно"));
    await releaseProcessedMessage(channel, "m1");
    spy.mockRestore();
    expect(await isDuplicateDelivery(channel, "m1")).toBe(false);
  });
});

describe("та же правка на сайте как новое событие", () => {
  it("удалили → директор откатил → удалили снова: второе уведомление есть, объект снят; повтор без отката — дубль", async () => {
    const id = await listed();
    const body = { externalId: id, action: "deleted", editedBy: "admin-repeat" };
    expect((await changed(body)).body.duplicate).toBeUndefined();
    expect((await changed(body)).body.duplicate).toBe(true);
    expect(await events(id)).toBe(1);

    // Откат директора (routes/siteNotifications.ts): событие закрыто, версия CRM снова на сайте.
    await reject(id);
    await prisma.property.update({ where: { id }, data: { publishedOnSite: true } });

    const again = await changed(body);
    expect(again.status).toBe(201);
    expect(again.body.duplicate).toBeUndefined();
    expect(await events(id)).toBe(2);
    expect((await prisma.property.findUniqueOrThrow({ where: { id } })).publishedOnSite).toBe(false);
    expect((await changed(body)).body.duplicate).toBe(true);
    expect(await events(id)).toBe(2);
  });

  it("правка: откаченная или сменённая другой — приходит снова; две доставки разом — одно событие", async () => {
    const id = await listed();
    const price = (n: number) => ({ externalId: id, action: "updated", changes: { price: n, address: "Повторная, 2" }, editedBy: "admin-repeat" });
    await changed(price(100));
    await changed(price(120));
    expect((await changed(price(100))).body.duplicate).toBeUndefined(); // 100 → 120 → 100
    expect(await events(id)).toBe(3);
    expect((await changed(price(100))).body.duplicate).toBe(true);

    await reject(id);
    const both = await Promise.all([changed(price(100)), changed(price(100))]);
    expect(both.filter((r) => r.body.duplicate === true)).toHaveLength(1);
    expect(await events(id)).toBe(4);
  });

  it("правку приняли, в CRM потом поменяли цену — та же цена с сайта снова новая; пока цена та же — дубль", async () => {
    const id = await listed();
    await prisma.property.update({ where: { id }, data: { currency: "TJS" } });
    const body = { externalId: id, action: "updated", changes: { price: 100000, title: "Поле, которого CRM не берёт" }, editedBy: "admin-repeat" };
    await changed(body);
    await prisma.property.update({ where: { id }, data: { price: 90000 } });
    expect((await changed(body)).body.duplicate).toBe(true); // ещё не разобрана: директор её и так видит
    await prisma.siteEditNotification.updateMany({ where: { propertyId: id }, data: { resolution: "ACCEPTED", resolvedAt: new Date() } });
    await prisma.property.update({ where: { id }, data: { price: 100000 } });
    expect((await changed(body)).body.duplicate).toBe(true);
    await prisma.property.update({ where: { id }, data: { price: 120000 } });
    expect((await changed(body)).body.duplicate).toBeUndefined();
    expect(await events(id)).toBe(2);
  });

  it("незавершённая отметка новым событием не считается", async () => {
    const channel = `REPEAT_${runId}`;
    const isNewEvent = vi.fn(async () => true);
    expect(await isDuplicateDelivery(channel, "m2", { isNewEvent })).toBe(false);
    expect(await isDuplicateDelivery(channel, "m2", { isNewEvent })).toBe(true);
    expect(isNewEvent).not.toHaveBeenCalled();
    await markProcessedMessageComplete(channel, "m2");
    expect(await isDuplicateDelivery(channel, "m2", { isNewEvent })).toBe(false);
  });
});
