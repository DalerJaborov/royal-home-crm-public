import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { prisma } from "../src/db.js";
import { heldShowingsWhere, upcomingShowingsWhere } from "../src/lib/conductedShowing.js";

/**
 * ПОКАЗ СЧИТАЕТСЯ В СВОЙ ДЕНЬ И ТОЛЬКО ЕСЛИ СОСТОЯЛСЯ (25.12.2026, lib/conductedShowing.ts).
 */
const stamp = String(Date.now()).slice(-7);
const now = new Date("2031-06-10T09:00:00Z");
const june = { gte: new Date("2031-05-31T19:00:00Z"), lt: new Date("2031-06-30T19:00:00Z") };
const may = { gte: new Date("2031-04-30T19:00:00Z"), lt: june.gte };
let agentId = "", clientId = "", token = "";

const show = (data: Record<string, unknown>) =>
  prisma.interaction.create({ data: { clientId, agentId, type: "SHOWING", notes: "Показ", ...data } as never });
const count = (where: object) => prisma.interaction.count({ where: { AND: [where, { clientId }] } });

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: `Показы ${stamp}`, phone: `+992970${stamp}`, role: "DIRECTOR", passwordHash: "x" } })).id;
  token = signAccessToken({ sub: agentId, role: "DIRECTOR" });
  clientId = (await prisma.client.create({ data: { fullName: `Клиент показов ${stamp}`, phone: `+992971${stamp}`, source: "WALK_IN" } })).id;
  // Записали в мае, состоялся в июне.
  await show({ createdAt: new Date("2031-05-30T08:00:00Z"), nextAction: "Показ", nextActionDate: new Date("2031-06-05T08:00:00Z") });
  // Назначен вперёд: ещё не показ.
  await show({ createdAt: new Date("2031-06-09T08:00:00Z"), nextAction: "Показ", nextActionDate: new Date("2031-06-20T08:00:00Z") });
  // Отменён.
  await show({ createdAt: new Date("2031-06-01T08:00:00Z"), nextActionDate: new Date("2031-06-04T08:00:00Z"), declinedAt: new Date("2031-06-03T08:00:00Z") });
  // Старая запись без дня показа: день записи.
  await show({ createdAt: new Date("2031-05-20T08:00:00Z") });
});
afterAll(async () => {
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

describe("состоявшиеся показы по дню показа", () => {
  it("показ стоит в месяце, когда он был, а не когда его записали", async () => {
    expect(await count(heldShowingsWhere(june, now))).toBe(1);
    expect(await count(heldShowingsWhere(may, now))).toBe(1);
    expect(await count(upcomingShowingsWhere(now))).toBe(1);
  });

  it("назначенный вперёд показ отчёт называет отдельной строкой, а не состоявшимся", async () => {
    const get = async () =>
      ((await request(app).get("/api/v1/reports/funnel").set("Authorization", `Bearer ${token}`)).body.funnel as { key: string; count: number; upcoming?: number }[]).find((s) => s.key === "showings")!;
    const before = await get();
    const row = await show({ nextAction: "Показ", nextActionDate: new Date(Date.now() + 86_400_000) });
    const after = await get();
    expect(after.count).toBe(before.count);
    expect(after.upcoming).toBe(before.upcoming! + 1);
    await prisma.interaction.update({ where: { id: row.id }, data: { nextActionDate: new Date(Date.now() - 60_000) } });
    const held = await get();
    expect(held.count).toBe(before.count + 1);
    expect(held.upcoming).toBe(before.upcoming);
  });
});

describe("сторож: отчёты не считают показы по дню записи", () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  /** Здесь COUNTED_SHOWING_WHERE уместен, и почему. Новый файл добавлять сюда только с причиной. */
  const ALLOWED: Record<string, string> = {
    "lib/tasks.ts": "само определение",
    "lib/conductedShowing.ts": "упоминание",
    "lib/directorDashboard.ts": "встречи (MEETING), не показы",
    "lib/monthlyPublicProjection.ts": "старые снимки месяца: числа прошлых отчётов не меняем",
    "lib/agentOccupancyShield.ts": "занятость агента сейчас",
    "lib/mustReach.ts": "очередь звонков",
    "lib/postShowingCohort.ts": "сам отбирает день показа через showingMomentOf",
    "lib/showingBooking.ts": "упоминание",
    "ai/assistant/tools/getClientCard.ts": "карточка одного клиента",
  };
  it("COUNTED_SHOWING_WHERE не появляется в новых местах", () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "generated") walk(full); }
        else if (e.name.endsWith(".ts") && fs.readFileSync(full, "utf8").includes("COUNTED_SHOWING_WHERE")) found.push(path.relative(src, full).replace(/\\/g, "/"));
      }
    };
    walk(src);
    expect(found.filter((f) => !(f in ALLOWED)), "показы за период считает heldShowingsWhere").toEqual([]);
  });
});
