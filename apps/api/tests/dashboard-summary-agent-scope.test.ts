import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";

/**
 * Волна D (06.12.2026), безопасность: GET /dashboard/summary открыт любому
 * вошедшему (requireAuth). Агент без finance.view не должен получать данные
 * компании — план комиссии, топ объектов компании, разбивку по районам и число
 * ВСЕХ объектов; директор получает всё как раньше.
 */
const runId = Date.now();
let agentId: string;
let directorId: string;
let managerId: string;
let managerToken: string;
let agentToken: string;
let directorToken: string;

beforeAll(async () => {
  agentId = (
    await prisma.agent.create({
      data: { fullName: "Агент сводки без денег", phone: `+992970${String(runId).slice(-8)}`, role: "AGENT", passwordHash: "x" },
    })
  ).id;
  directorId = (
    await prisma.agent.create({
      data: { fullName: "Директор сводки", phone: `+992971${String(runId).slice(-8)}`, role: "DIRECTOR", passwordHash: "x" },
    })
  ).id;
  managerId = (
    await prisma.agent.create({
      data: { fullName: "Менеджер сводки без денег", phone: `+992972${String(runId).slice(-8)}`, role: "MANAGER", passwordHash: "x" },
    })
  ).id;
  managerToken = signAccessToken({ sub: managerId, role: "MANAGER" });
  agentToken = signAccessToken({ sub: agentId, role: "AGENT" });
  directorToken = signAccessToken({ sub: directorId, role: "DIRECTOR" });
});

afterAll(async () => {
  await prisma.agent.deleteMany({ where: { id: { in: [agentId, directorId, managerId] } } });
  await prisma.$disconnect();
});

describe("GET /dashboard/summary: данные компании только с правом", () => {
  it("агент без finance.view: нет плана, топ объектов пуст, районов нет, портфель 0, свои объекты 0", async () => {
    const res = await request(app).get("/api/v1/dashboard/summary").set("Authorization", `Bearer ${agentToken}`);
    expect(res.status).toBe(200);
    expect(res.body.kpis.commissionPlan).toBeNull();
    expect(res.body.topProperties).toEqual([]);
    expect(res.body.districtBreakdown).toEqual([]);
    expect(res.body.kpis.portfolioValue).toBe(0);
    expect(res.body.kpis.potentialCommission).toBe(0);
    // у свежего агента своих объектов нет — чужие в счётчик не попадают
    expect(res.body.kpis.availableProperties).toBe(0);
  });

  it("менеджер (видит всех клиентов, но без finance.view): ни плана, ни топа, ни районов, ни портфеля", async () => {
    const res = await request(app).get("/api/v1/dashboard/summary").set("Authorization", `Bearer ${managerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.kpis.commissionPlan).toBeNull();
    expect(res.body.topProperties).toEqual([]);
    expect(res.body.districtBreakdown).toEqual([]);
    expect(res.body.kpis.portfolioValue).toBe(0);
    expect(res.body.kpis.potentialCommission).toBe(0);
  });

  it("директор: план числом, остальное как раньше", async () => {
    const res = await request(app).get("/api/v1/dashboard/summary").set("Authorization", `Bearer ${directorToken}`);
    expect(res.status).toBe(200);
    expect(typeof res.body.kpis.commissionPlan).toBe("number");
    expect(Array.isArray(res.body.topProperties)).toBe(true);
    expect(Array.isArray(res.body.districtBreakdown)).toBe(true);
  });
});
