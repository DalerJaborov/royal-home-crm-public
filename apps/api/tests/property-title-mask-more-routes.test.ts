/**
 * Название объекта (туда вписывают номер собственника) идёт через маску и в ответах вне карточки
 * объекта (23.12.2026): доска сделок, подсказки ИИ, «Зависшая работа», уведомления сайта, карточка
 * сотрудника, автопродвижение роликов, Главная (задачи и лента), заявки на удаление.
 * Без `properties.viewOwners` (у всех, кроме директора) — «[текст скрыт]», у директора — как есть.
 * Дверь — maskPropertyTextForViewer (lib/ownerContact.ts); сторож — scripts/audit-property-text-mask.mjs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");

const runId = Date.now().toString().slice(-7);
const TITLE = "3-комн Шохмансур, хозяин 93 765 43 22";
const PHONE = /93\s?765\s?43\s?22/u;
const OLD = new Date("2001-01-01T00:00:00Z");
const ids = { agents: [] as string[], district: "", property: "", client: "", deal: "", container: "", siteNote: "", boost: "", deleteRequest: "" };
const tokens = { AGENT: "", ADMIN: "", DIRECTOR: "" };

async function bodyFor(path: string, token: string) {
  const res = await request(app).get(path).set("Authorization", `Bearer ${token}`);
  expect(res.status, path).toBe(200);
  return typeof res.body === "object" && res.body !== null && Object.keys(res.body).length ? JSON.stringify(res.body) : res.text;
}

beforeAll(async () => {
  for (const [i, role] of (["AGENT", "ADMIN", "DIRECTOR"] as const).entries()) {
    const a = await prisma.agent.create({ data: { fullName: `Маска названия ${role} ${runId}`, phone: `+99294${i}${runId}`, role, passwordHash: "x" } });
    ids.agents.push(a.id);
    tokens[role] = signAccessToken({ sub: a.id, role });
  }
  const agentId = ids.agents[0];
  ids.district = (await prisma.district.create({ data: { name: `Район маски названия ${runId}` } })).id;
  ids.property = (await prisma.property.create({
    data: {
      title: TITLE, type: "APARTMENT", rooms: 3, areaSqm: 80, price: 700000, currency: "TJS", districtId: ids.district,
      address: "Тестовая, 2", condition: "GOOD", status: "AVAILABLE", publishedOnSite: true, viewsCount: 0, createdAt: OLD,
      assignedAgentId: agentId, intakeAgentId: agentId, createdById: agentId,
    } as never,
  })).id;
  ids.client = (await prisma.client.create({ data: {
    fullName: `Покупатель маски ${runId}`, phone: `+99290${runId}`, source: "PHONE_CALL", kind: "BUYER",
    assignedAgentId: agentId, acceptedAt: new Date(),
  } as never })).id;
  ids.deal = (await prisma.deal.create({ data: { clientId: ids.client, propertyId: ids.property, agentId, stage: "NEGOTIATION", startedAt: OLD } })).id;
  await prisma.interaction.create({ data: { clientId: ids.client, propertyId: ids.property, agentId, type: "CALL", notes: "звонок" } as never });
  ids.container = (await prisma.pendingInstagramContainer.create({ data: { propertyId: ids.property, containerId: `mask-${runId}`, kind: "FEED", status: "EXPIRED" } })).id;
  ids.siteNote = (await prisma.siteEditNotification.create({ data: { propertyId: ids.property, action: "UPDATE" } })).id;
  ids.deleteRequest = (await prisma.propertyDeleteRequest.create({ data: { propertyId: ids.property, requestedById: agentId, reason: "OTHER" } })).id;
  ids.boost = (await prisma.reelAutoBoostAd.create({ data: { propertyId: ids.property, instagramMediaId: `mask-${runId}`, status: "SKIPPED", reason: "тест" } as never })).id;
});

afterAll(async () => {
  await prisma.reelAutoBoostAd.deleteMany({ where: { id: ids.boost } });
  await prisma.propertyDeleteRequest.deleteMany({ where: { id: ids.deleteRequest } });
  await prisma.siteEditNotification.deleteMany({ where: { id: ids.siteNote } });
  await prisma.pendingInstagramContainer.deleteMany({ where: { id: ids.container } });
  await prisma.interaction.deleteMany({ where: { clientId: ids.client } });
  await prisma.deal.deleteMany({ where: { id: ids.deal } });
  await prisma.client.deleteMany({ where: { id: ids.client } });
  await prisma.property.deleteMany({ where: { id: ids.property } });
  await prisma.district.deleteMany({ where: { id: ids.district } });
  await prisma.agent.deleteMany({ where: { id: { in: ids.agents } } });
  await prisma.$disconnect();
});

describe("название объекта с номером вне карточки объекта", () => {
  it("доска сделок: агент на своей сделке и администратор видят маску, директор — название", async () => {
    expect(await bodyFor("/api/v1/deals", tokens.AGENT)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/deals", tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/deals", tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("подсказки ИИ: давно не двигается, без показов, не просматривали", async () => {
    expect(await bodyFor("/api/v1/ai/insights", tokens.AGENT)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/ai/insights", tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/ai/insights", tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("«Зависшая работа»: контейнеры Instagram", async () => {
    expect(await bodyFor("/api/v1/stuck-work", tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/stuck-work", tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("уведомления сайта", async () => {
    expect(await bodyFor("/api/v1/site-notifications?pageSize=100", tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/site-notifications?pageSize=100", tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("карточка сотрудника: сделки и последние действия", async () => {
    expect(await bodyFor(`/api/v1/agents/${ids.agents[0]}/overview`, tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor(`/api/v1/agents/${ids.agents[0]}/overview`, tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("автопродвижение роликов", async () => {
    expect(await bodyFor("/api/v1/ads/reels-autoboost", tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/ads/reels-autoboost", tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("Главная: задачи на сегодня и лента активности агента", async () => {
    expect(await bodyFor("/api/v1/dashboard/summary", tokens.AGENT)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/dashboard/summary", tokens.DIRECTOR)).toMatch(PHONE);
  });

  it("заявки на удаление объекта", async () => {
    expect(await bodyFor("/api/v1/properties/delete-requests", tokens.ADMIN)).not.toMatch(PHONE);
    expect(await bodyFor("/api/v1/properties/delete-requests", tokens.DIRECTOR)).toMatch(PHONE);
  });
});
