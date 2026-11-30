import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { stripEmbedding } from "../src/lib/ownerContact.js";

/**
 * Оба вектора объекта (embedding — gemini-embedding-001, embeddingV2 — gemini-embedding-2,
 * по 768 чисел ≈ 15 КБ каждый) не уходят в ответы API: ни в список, ни в карточку.
 * Ревью 30.11.2026: глобальный omit в db.ts и stripEmbedding знали только про старый вектор.
 */

const runId = Date.now();
const password = "testpass123";
let districtId = "";
let agentId = "";
let agentPhone = "";
let propertyId = "";

function hasVectorKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasVectorKey);
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => k === "embedding" || k === "embeddingV2" || hasVectorKey(v));
  }
  return false;
}

beforeAll(async () => {
  districtId = (await prisma.district.create({ data: { name: `Тест-район-вектор2-${runId}` } })).id;
  agentPhone = `+992955${String(runId).slice(-7)}`;
  agentId = (
    await prisma.agent.create({
      data: { fullName: `Вектор2 Агент ${runId}`, phone: agentPhone, role: "AGENT", passwordHash: await bcrypt.hash(password, 10) },
    })
  ).id;
  propertyId = (
    await prisma.property.create({
      data: {
        title: `Объект вектора два ${runId}`,
        type: "APARTMENT",
        areaSqm: 50,
        price: 40000,
        currency: "TJS",
        districtId,
        address: "Тестовая вектора два, 3",
        condition: "GOOD",
        status: "AVAILABLE",
        createdById: agentId,
        assignedAgentId: agentId,
        intakeAgentId: agentId,
        embedding: [1, 0, 0],
        embeddingUpdatedAt: new Date(),
        embeddingV2: [0, 1, 0],
        embeddingV2UpdatedAt: new Date(),
      },
    })
  ).id;
});

afterAll(async () => {
  if (propertyId) await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("векторы объекта не попадают в ответы API", () => {
  it("stripEmbedding вырезает оба вектора", () => {
    const out = stripEmbedding({ id: "x", embedding: [1], embeddingV2: [2], title: "t" });
    expect(out).toEqual({ id: "x", title: "t" });
  });

  it("список и карточка объекта не отдают embedding и embeddingV2", async () => {
    const login = await request(app).post("/api/v1/auth/login").send({ phone: agentPhone, password });
    expect(login.status).toBe(200);
    const token = login.body.accessToken ?? login.body.token;

    const list = await request(app)
      .get(`/api/v1/properties?q=${encodeURIComponent(`Объект вектора два ${runId}`)}`)
      .set("Authorization", `Bearer ${token}`);
    expect(list.status).toBe(200);
    const found = (list.body.items as Array<{ id: string }>).find((p) => p.id === propertyId);
    expect(found, "объект есть в списке").toBeTruthy();
    expect(hasVectorKey(list.body)).toBe(false);

    const card = await request(app).get(`/api/v1/properties/${propertyId}`).set("Authorization", `Bearer ${token}`);
    expect(card.status).toBe(200);
    expect(card.body.id).toBe(propertyId);
    expect(hasVectorKey(card.body)).toBe(false);
  });
});
