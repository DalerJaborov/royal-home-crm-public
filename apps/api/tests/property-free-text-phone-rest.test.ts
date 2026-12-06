import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

/**
 * КАРТОЧКА ОБЪЕКТА В CRM: НОМЕР СОБСТВЕННИКА И СВОБОДНЫЙ ТЕКСТ БЕЗ ПРАВА (30.11.2026, переделка маски).
 * Без `properties.viewOwners`: поле телефона — последние три цифры максимум, свободный текст с номером
 * (название, адрес, ориентир, описание) — «[текст скрыт]» целиком; с правом (директор) — всё полностью.
 * Форма возвращает «[текст скрыт]» при сохранении — PATCH это значение не пишет.
 */

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");

const runId = Date.now().toString().slice(-7);
const OWNER = "+992 93 765 43 21"; // 12 цифр, не пересекаются с runId в названиях района и агентов
const DESCRIPTION = "Светлая квартира, хозяин Алишер 93 765 43 21, звонить вечером";
const LANDMARK = "Напротив парка";
const agentIds: string[] = [];
let districtId = "";
let propertyId = "";
let shortId = 0;
const tokens = { AGENT: "", DIRECTOR: "" };
const auth = (r: request.Test, t: string) => r.set("Authorization", `Bearer ${t}`);

beforeAll(async () => {
  for (const [i, role] of (["AGENT", "DIRECTOR"] as const).entries()) {
    const a = await prisma.agent.create({ data: { fullName: `Текст объекта ${role} ${runId}`, phone: `+99297${i}${runId}`, role, passwordHash: "x" } });
    agentIds.push(a.id);
    tokens[role] = signAccessToken({ sub: a.id, role });
  }
  districtId = (await prisma.district.create({ data: { name: `Район текста объекта ${runId}` } })).id;
  const p = await prisma.property.create({
    data: {
      title: `Объект текста ${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 500000, currency: "TJS", districtId,
      address: "Тестовая, 1", landmark: LANDMARK, description: DESCRIPTION, condition: "GOOD", status: "AVAILABLE",
      assignedAgentId: agentIds[0], intakeAgentId: agentIds[0], createdById: agentIds[0], ownerContact: OWNER,
    } as never,
  });
  propertyId = p.id;
  shortId = p.shortId;
});

afterAll(async () => {
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
});

const ownerDigits = OWNER.replace(/\D/g, "");

describe("GET /properties/:id — свободный текст и номер собственника по праву properties.viewOwners", () => {
  it("агент без права: описание с номером — «[текст скрыт]», чистый ориентир — как есть, телефон — три цифры", async () => {
    const res = await auth(request(app).get(`/api/v1/properties/${shortId}`), tokens.AGENT);
    expect(res.status).toBe(200);
    expect(res.body.description).toBe("[текст скрыт]");
    expect(res.body.landmark).toBe(LANDMARK);
    expect(res.body.ownerContact).toBeNull();
    expect(res.body.ownerContactMasked).toBe(`${"•".repeat(ownerDigits.length - 3)}${ownerDigits.slice(-3)}`);
    // Нигде в ответе нет 4+ цифр номера собственника подряд.
    expect(JSON.stringify(res.body)).not.toContain(ownerDigits.slice(-7));
  });

  it("директор: описание и телефон полностью", async () => {
    const res = await auth(request(app).get(`/api/v1/properties/${shortId}`), tokens.DIRECTOR);
    expect(res.status).toBe(200);
    expect(res.body.description).toBe(DESCRIPTION);
    expect(res.body.ownerContact).toBe(OWNER);
  });

  it("список объектов агенту — тоже без номера в тексте", async () => {
    const res = await auth(request(app).get(`/api/v1/properties?districtId=${districtId}`), tokens.AGENT);
    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    const at = body.indexOf(ownerDigits.slice(-7));
    expect(at, body.slice(Math.max(0, at - 200), at + 50)).toBe(-1);
  });
});

describe("PATCH /properties/:id — «[текст скрыт]» из формы не перетирает текст", () => {
  it("директор шлёт обратно «[текст скрыт]» — описание в базе прежнее", async () => {
    const res = await auth(request(app).patch(`/api/v1/properties/${propertyId}`), tokens.DIRECTOR).send({ description: "[текст скрыт]", landmark: "Напротив сквера" });
    expect(res.status).toBeLessThan(300);
    const row = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, select: { description: true, landmark: true } });
    expect(row.description).toBe(DESCRIPTION);
    expect(row.landmark).toBe("Напротив сквера");
  });

  it("правка поверх маски («[текст скрыт] + балкон», «•••») — 400, исходный текст цел", async () => {
    for (const description of ["[текст скрыт] + балкон", "Светлая, хозяин ••••••321, звонить вечером"]) {
      const res = await auth(request(app).patch(`/api/v1/properties/${propertyId}`), tokens.AGENT).send({ description });
      expect(res.status, description).toBe(400);
      expect(res.body.code).toBe("MASKED_TEXT");
      expect(res.body.error).toMatch(/скрытый кусок/);
    }
    const row = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, select: { description: true } });
    expect(row.description).toBe(DESCRIPTION);
  });

  it("текст, уже лежащий в базе с «•••», форма шлёт как есть — правка цены проходит", async () => {
    const stored = "Светлая, вход со двора, ориентир •••";
    await prisma.property.update({ where: { id: propertyId }, data: { description: stored } });
    try {
      const res = await auth(request(app).patch(`/api/v1/properties/${propertyId}`), tokens.AGENT).send({ description: stored, price: 510000 });
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      const row = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, select: { description: true, price: true } });
      expect(row.description).toBe(stored);
      expect(Number(row.price)).toBe(510000);
      // Изменённое поле с остатком маски по-прежнему не пишется.
      const changed = await auth(request(app).patch(`/api/v1/properties/${propertyId}`), tokens.AGENT).send({ description: `${stored}, балкон` });
      expect(changed.status).toBe(400);
      expect(changed.body.code).toBe("MASKED_TEXT");
    } finally {
      await prisma.property.update({ where: { id: propertyId }, data: { description: DESCRIPTION, price: 500000 } });
    }
  });
});
