/**
 * Название и описание объекта идут через маску номера и вне routes/properties:
 *   — на ПУБЛИЧНЫЙ сайт (lib/siteSync.ts toSitePayload);
 *   — в REST вне routes/properties: календарь задач, сделки в карточке клиента, «переданные мне»,
 *     подбор объектов клиенту (findMatchingPropertiesForClient).
 * Без `properties.viewOwners` — «[текст скрыт]», с правом — как есть; на сайт — номер вон всегда.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { toSitePayload } = await import("../src/lib/siteSync.js");
const { HIDDEN_TEXT } = await import("../src/lib/phoneTextMask.js");

const runId = Date.now().toString().slice(-7);
const TITLE = "2-комн Сино, хозяин 93 765 43 21";
const ids = { agents: [] as string[], district: "", property: "", client: "", deal: "" };
const tokens = { AGENT: "", DIRECTOR: "" };
const auth = (r: request.Test, t: string) => r.set("Authorization", `Bearer ${t}`);
const PHONE = /93\s?765\s?43\s?21/u;

beforeAll(async () => {
  for (const [i, role] of (["AGENT", "DIRECTOR"] as const).entries()) {
    const a = await prisma.agent.create({ data: { fullName: `Вне ветки ${role} ${runId}`, phone: `+99295${i}${runId}`, role, passwordHash: "x" } });
    ids.agents.push(a.id);
    tokens[role] = signAccessToken({ sub: a.id, role });
  }
  const agentId = ids.agents[0];
  ids.district = (await prisma.district.create({ data: { name: `Район вне ветки ${runId}` } })).id;
  const p = await prisma.property.create({
    data: {
      title: TITLE, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 500000, currency: "TJS", districtId: ids.district,
      address: "Тестовая, 1", description: "Светлая, звонить 93 765 43 21", condition: "GOOD", status: "AVAILABLE",
      assignedAgentId: agentId, intakeAgentId: agentId, createdById: agentId, ownerContact: "+992 93 765 43 21",
      handoverPendingSince: new Date(), handoverReason: "Передаю, собственник 93 765 43 21",
    } as never,
  });
  ids.property = p.id;
  const c = await prisma.client.create({ data: {
    fullName: `Покупатель вне ветки ${runId}`, phone: `+99291${runId}`, source: "PHONE_CALL", kind: "BUYER",
    assignedAgentId: agentId, acceptedAt: new Date(),
  } as never });
  ids.client = c.id;
  ids.deal = (await prisma.deal.create({ data: { clientId: c.id, propertyId: p.id, agentId, stage: "NEGOTIATION" } })).id;
  await prisma.interaction.create({ data: {
    clientId: c.id, propertyId: p.id, agentId, type: "CALL", notes: "звонок", nextAction: "Показ", nextActionDate: new Date(Date.now() + 3600_000),
  } as never });
});

afterAll(async () => {
  await prisma.interaction.deleteMany({ where: { clientId: ids.client } });
  await prisma.deal.deleteMany({ where: { id: ids.deal } });
  await prisma.client.deleteMany({ where: { id: ids.client } });
  await prisma.property.deleteMany({ where: { id: ids.property } });
  await prisma.district.deleteMany({ where: { id: ids.district } });
  await prisma.agent.deleteMany({ where: { id: { in: ids.agents } } });
});

describe("публичный сайт: номер вон из названия и описания", () => {
  it("toSitePayload", async () => {
    const p = await prisma.property.findUniqueOrThrow({ where: { id: ids.property }, include: { district: true, photos: true } });
    const payload = toSitePayload(p as never, null);
    expect(payload.title).not.toMatch(PHONE);
    expect(payload.description ?? "").not.toMatch(PHONE);
    expect(payload.title).toContain("2-комн Сино");
  });
});

describe("REST вне routes/properties: название объекта по праву properties.viewOwners", () => {
  it("календарь задач", async () => {
    const agentRes = await auth(request(app).get("/api/v1/calendar/tasks"), tokens.AGENT);
    expect(agentRes.status).toBe(200);
    const mine = (agentRes.body as Array<{ property?: { id: string; title: string } }>).find((t) => t.property?.id === ids.property);
    expect(mine?.property?.title).toBe(HIDDEN_TEXT);
    const dirRes = await auth(request(app).get("/api/v1/calendar/tasks"), tokens.DIRECTOR);
    const dir = (dirRes.body as Array<{ property?: { id: string; title: string } }>).find((t) => t.property?.id === ids.property);
    expect(dir?.property?.title).toBe(TITLE);
  });

  it("«переданные мне» — название, адрес, причина передачи", async () => {
    const res = await auth(request(app).get("/api/v1/properties/handover/pending"), tokens.AGENT);
    expect(res.status).toBe(200);
    const row = (res.body as Array<{ id: string; title: string; handoverReason: string }>).find((r) => r.id === ids.property);
    expect(row?.title).toBe(HIDDEN_TEXT);
    expect(JSON.stringify(row)).not.toMatch(PHONE);
  });

  it("сделки в карточке клиента", async () => {
    const res = await auth(request(app).get(`/api/v1/clients/${ids.client}`), tokens.AGENT);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.deals)).not.toMatch(PHONE);
    const dir = await auth(request(app).get(`/api/v1/clients/${ids.client}`), tokens.DIRECTOR);
    expect(JSON.stringify(dir.body.deals)).toMatch(PHONE);
  });

  it("подбор объектов клиенту: зритель неизвестен — номер закрыт всем", async () => {
    const { findMatchingPropertiesForClient } = await import("../src/routes/matching.js");
    const rows = await findMatchingPropertiesForClient(ids.client);
    expect(JSON.stringify(rows)).not.toMatch(PHONE);
  });
});
