import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { chatDay, chatDisplayName } from "../src/lib/chatTitle.js";

/**
 * НАЗВАНИЕ ЧАТА — ОДНА ДВЕРЬ (владелец 24.12.2026: «почему чаты приходят без имени»). Список «Чатов» (сгруппированный),
 * плоский список (блоки «Сегодня» на главной), шапка открытой переписки и плашки «ждёт человека» называют один и тот же
 * чат одинаково; безымянный чат без собранного интереса всё равно различим («WhatsApp: номер по праву», «Instagram, 24 дек»).
 * Номера в тестах — служебные, не настоящие.
 */
const runId = Date.now();
const tail = String(runId).slice(-7);
const WA_ID = `99290${tail}`;
let adminToken = "";
let managerToken = "";
const agentIds: string[] = [];
const ids: Record<string, string> = {};
let propertyId = "";
let deletedPropertyId = "";
let propertyShortId = 0;
let clientId = "";

const op = (role: string, details: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  ({ version: 2, role, details, updatedAt: new Date().toISOString(), ...extra });

async function conv(key: string, data: Record<string, unknown>) {
  const row = await prisma.botConversation.create({
    data: { subscriberId: `title-${runId}-${key}`, messages: [{ role: "user", content: `реплика ${key}`, at: new Date().toISOString() }], lastMessageAt: new Date(), ...data } as never,
  });
  ids[key] = row.id;
}

async function listItem(token: string, id: string, grouped: boolean) {
  for (let page = 1; page <= 20; page++) {
    const r = await request(app).get(`/api/v1/conversations?${grouped ? "grouped=1&" : ""}page=${page}`).set("Authorization", `Bearer ${token}`);
    expect(r.status).toBe(200);
    const found = r.body.items.find((it: { id: string }) => it.id === id);
    if (found) return found;
    if (r.body.items.length === 0) break;
  }
  return null;
}

beforeAll(async () => {
  // Номер целиком видит только директор (clients.viewPhone), менеджер — маской.
  const admin = await prisma.agent.create({ data: { fullName: `Title director ${runId}`, phone: `+99292${tail}1`, role: "DIRECTOR", passwordHash: "x" } });
  const manager = await prisma.agent.create({ data: { fullName: `Title manager ${runId}`, phone: `+99292${tail}2`, role: "MANAGER", passwordHash: "x" } });
  agentIds.push(admin.id, manager.id);
  adminToken = signAccessToken({ sub: admin.id, role: "DIRECTOR" });
  managerToken = signAccessToken({ sub: manager.id, role: "MANAGER" });
  const district = await prisma.district.create({ data: { name: `Сино ${runId}` } });
  const p = await prisma.property.create({ data: { title: "Тест 2к", type: "APARTMENT", areaSqm: 50, condition: "GOOD", address: "Тестовая, 1", rooms: 2, landmark: "Дом печати", districtId: district.id, price: 50000 } as never });
  propertyId = p.id; propertyShortId = p.shortId;
  const gone = await prisma.property.create({ data: { title: "Тест 3к", type: "APARTMENT", areaSqm: 60, condition: "GOOD", address: "Тестовая, 2", districtId: district.id, rooms: 3, landmark: "Корзина", price: 1, createdById: admin.id, deletedAt: new Date() } as never });
  deletedPropertyId = gone.id;
  const client = await prisma.client.create({ data: { fullName: "Продавец ПР-000001", kind: "SELLER", phone: `fixture-title-${runId}`, source: "INSTAGRAM", acceptedAt: new Date(), assignedAgentId: admin.id } as never });
  clientId = client.id;

  await conv("buyer", { channel: "INSTAGRAM", leadOnlyPending: op("buyer", { rooms: "2", district: "Сино", budget: "650 тыс" }) });
  await conv("property", { channel: "INSTAGRAM", leadOnlyPending: op("buyer_property", {}, { propertyId }) });
  await conv("trash", { channel: "INSTAGRAM", leadOnlyPending: op("buyer_property", {}, { propertyId: deletedPropertyId }) });
  await conv("wa", { channel: "WHATSAPP", subscriberId: WA_ID });
  await conv("ig", { channel: "INSTAGRAM", createdAt: new Date("2026-12-24T08:00:00Z") });
  await conv("stub", { channel: "INSTAGRAM", clientId, leadOnlyPending: op("seller", { rooms: "6", district: "Варзоб" }) });
  await conv("named", { channel: "INSTAGRAM", name: "Мадина", leadOnlyPending: op("buyer", { rooms: "1" }) });
});

afterAll(async () => {
  await prisma.customerInquiry.deleteMany({ where: { conversationId: { in: Object.values(ids) } } }).catch(() => undefined);
  await prisma.botConversation.deleteMany({ where: { id: { in: Object.values(ids) } } });
  await prisma.client.deleteMany({ where: { id: clientId } }).catch(() => undefined);
  await prisma.property.deleteMany({ where: { id: { in: [propertyId, deletedPropertyId] } } }).catch(() => undefined);
  await prisma.district.deleteMany({ where: { name: `Сино ${runId}` } }).catch(() => undefined);
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } }).catch(() => undefined);
});

describe("что видно в списке вместо «Без имени»", () => {
  it("интерес из памяти оператора, объект разговора, запасное название", async () => {
    const buyer = await listItem(adminToken, ids.buyer!, true);
    expect(buyer).toMatchObject({ name: "Ищет 2к · Сино", unnamed: true, interest: { budget: "до 650 тыс.", badge: "2к" } });
    expect((await listItem(adminToken, ids.property!, true)).name).toBe(`Спрашивает №${propertyShortId} · 2к · Дом печати`);
    // Объект из Корзины в подпись не попадает: остаётся то, что известно о роли.
    expect((await listItem(adminToken, ids.trash!, true)).name).toBe("Покупатель");
    expect((await listItem(adminToken, ids.ig!, true)).name).toBe("Instagram, 24 дек");
    expect((await listItem(adminToken, ids.named!, true))).toMatchObject({ name: "Мадина", unnamed: false, interest: null });
  });

  it("WhatsApp без имени — номер, а без права на телефон — маской", async () => {
    expect((await listItem(adminToken, ids.wa!, true)).name).toBe(`+${WA_ID}`);
    const masked = (await listItem(managerToken, ids.wa!, true)).name as string;
    expect(masked).not.toContain(WA_ID.slice(3, 9));
    expect(masked).toMatch(/^\+992/u);
  });

  it("карточка-заглушка («Продавец …») уступает подписи по интересу", async () => {
    expect((await listItem(adminToken, `client:${clientId}`, true)).name).toBe("Продаёт 6к · Варзоб");
  });
});

describe("одно название на все экраны", () => {
  it("сгруппированный список, плоский список и открытая переписка совпадают", async () => {
    for (const key of ["buyer", "property", "wa", "ig", "named"]) {
      for (const token of [adminToken, managerToken]) {
        const grouped = await listItem(token, ids[key]!, true);
        const flat = await listItem(token, ids[key]!, false);
        const detail = await request(app).get(`/api/v1/conversations/${ids[key]}`).set("Authorization", `Bearer ${token}`);
        expect(detail.status).toBe(200);
        expect(flat?.name, key).toBe(grouped.name);
        expect(detail.body.name, key).toBe(grouped.name);
      }
    }
    const group = await request(app).get(`/api/v1/conversations/groups/client:${clientId}`).set("Authorization", `Bearer ${adminToken}`);
    expect(group.body.name).toBe("Продаёт 6к · Варзоб");
  });

  it("сторож: правило названия не копируется в маршруте и в экранах", () => {
    const route = fs.readFileSync(path.resolve(__dirname, "../src/routes/conversations.ts"), "utf8");
    expect(route).not.toContain("\"Без имени\"");
    expect(route.match(/chatDisplayName\(/g)?.length).toBe(1);
    const webDir = path.resolve(__dirname, "../../web/src");
    const offenders = ["components/look/chats/RoyalDialogRow.tsx", "components/mobile/MobileChatsList.tsx", "components/Rh2DialogRow.tsx",
      "components/home/ManagerHome.tsx", "components/home/mh/MobileManagerHome.tsx", "components/look/home/blocks/manager.tsx"]
      .filter((rel) => /name \?\? "Без имени"/u.test(fs.readFileSync(path.join(webDir, rel), "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("chatDisplayName: чистое правило", () => {
  const base = { name: null, interest: null, subscriberId: WA_ID, createdAt: new Date("2026-12-24T20:00:00Z"), phonesAllowed: true };
  it("без права на источник канал не называется и номер WhatsApp не показывается", () => {
    expect(chatDisplayName({ ...base, channel: "WHATSAPP", canSeeOrigin: false })).toEqual({ name: "Клиент, 25 дек", unnamed: true });
    expect(chatDisplayName({ ...base, channel: "INSTAGRAM", canSeeOrigin: false }).name).toBe("Клиент, 25 дек");
  });
  it("день — по Душанбе; новые ID WhatsApp (не цифры) номером не считаются", () => {
    expect(chatDay(new Date("2026-12-24T19:30:00Z"))).toBe("25 дек");
    expect(chatDisplayName({ ...base, channel: "WHATSAPP", subscriberId: "US.abc123", canSeeOrigin: true }).name).toBe("WhatsApp, 25 дек");
  });
  it("номер в подписи интереса закрывается по праву на телефон", () => {
    const interest = { title: "Ищет 2к · +992 90 123 4567", budget: null, badge: null, kind: "buy" as const };
    expect(chatDisplayName({ ...base, channel: "INSTAGRAM", canSeeOrigin: true, phonesAllowed: false, interest }).name).not.toContain("123 4567");
  });
});

describe("полоса «объект продавца» в переписке (BRIEF-N N1.5)", () => {
  it("продавец рассказал об объекте боту — полоса берёт ту же подпись, что и список, а не «пока не присылал»", async () => {
    const r = await request(app).get(`/api/v1/clients/${clientId}/seller-object`).set("Authorization", `Bearer ${adminToken}`);
    expect(r.status).toBe(200);
    expect(r.body.isSeller).toBe(true);
    expect(r.body.chatSummary).toBe("Продаёт 6к · Варзоб");
  });
});

describe("замечания ревью 24.12.2026", () => {
  const day = new Date("2026-12-24T08:00:00Z");
  it("без права на источник ник не превращается в «Клиент»: у безымянного видна подпись интереса", () => {
    const interest = { title: "Ищет 2к · Сино", budget: null, badge: "2к", kind: "buy" as const };
    expect(chatDisplayName({ name: "@some.nick", interest, channel: "INSTAGRAM", subscriberId: "x", createdAt: day, canSeeOrigin: false, phonesAllowed: false }))
      .toEqual({ name: "Ищет 2к · Сино", unnamed: true });
    expect(chatDisplayName({ name: "@some.nick", interest: null, channel: "INSTAGRAM", subscriberId: "x", createdAt: day, canSeeOrigin: false, phonesAllowed: false }).name)
      .toBe("Клиент, 24 дек");
    expect(chatDisplayName({ name: "Мадина", interest, channel: "INSTAGRAM", subscriberId: "x", createdAt: day, canSeeOrigin: false, phonesAllowed: false }).name).toBe("Мадина");
  });

  it("полоса продавца берёт только подпись продавца, не покупателя", async () => {
    const seller = await prisma.client.create({ data: { fullName: "Продавец ПР-000002", kind: "SELLER", phone: `fixture-title2-${runId}`, source: "INSTAGRAM", acceptedAt: new Date() } as never });
    const c = await prisma.botConversation.create({ data: { subscriberId: `title-${runId}-buyer-of-seller`, channel: "INSTAGRAM", clientId: seller.id, messages: [], lastMessageAt: new Date(), leadOnlyPending: op("buyer", { rooms: "2", district: "Сино" }) } as never });
    try {
      const r = await request(app).get(`/api/v1/clients/${seller.id}/seller-object`).set("Authorization", `Bearer ${adminToken}`);
      expect(r.status).toBe(200);
      expect(r.body.chatSummary ?? null).toBeNull();
    } finally {
      await prisma.botConversation.delete({ where: { id: c.id } });
      await prisma.client.delete({ where: { id: seller.id } });
    }
  });
});
