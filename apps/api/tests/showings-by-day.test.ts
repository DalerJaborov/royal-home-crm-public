import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { prisma } from "../src/db.js";
import { heldShowingsWhere, upcomingShowingsWhere } from "../src/lib/conductedShowing.js";
import { loadClientCardActivity } from "../src/lib/clientCardActivity.js";
import { loadPulse30Days } from "../src/lib/missionControlGaps.js";
import { loadPropertyVoice } from "../src/lib/propertyVoice/loadPropertyVoice.js";
import { collectDailyRecap } from "../src/lib/shabnamRoles/dailyRecap.js";
import { collectWhyNotSelling } from "../src/lib/shabnamRoles/whyNotSelling.js";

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

describe("пульс, итог дня, голос объекта, карточка: тот же состоявшийся показ", () => {
  const today = new Date();
  const ago = (days: number) => new Date(today.getTime() - days * 86_400_000);
  let propertyId = "", districtId = "";
  const mine: string[] = [];
  const onProperty = async (data: Record<string, unknown>) => { mine.push((await show({ propertyId, ...data })).id); };

  beforeAll(async () => {
    districtId = (await prisma.district.create({ data: { name: `Район показов ${stamp}` } })).id;
    propertyId = (await prisma.property.create({ data: {
      title: `Объект показов ${stamp}`, type: "APARTMENT", areaSqm: 50, price: 100000, currency: "TJS", districtId, address: "Проверочная, 2", condition: "GOOD",
      status: "AVAILABLE", createdAt: ago(400), assignedAgentId: agentId, createdById: agentId, intakeAgentId: agentId,
    } })).id;
  });
  afterAll(async () => {
    await prisma.interaction.deleteMany({ where: { id: { in: mine } } });
    await prisma.property.deleteMany({ where: { id: propertyId } });
    await prisma.district.deleteMany({ where: { id: districtId } });
  });

  it("пульс 30 дней ставит показ в его день, а назначенные и отменённые не считает", async () => {
    const pulse = await loadPulse30Days(now, "DIRECTOR");
    expect(pulse.days.filter((d) => d.showings > 0)).toEqual([
      { date: "2031-05-20", leads: 0, showings: 1 },
      { date: "2031-06-05", leads: 0, showings: 1 },
    ]);
  });

  it("назначенный вперёд показ не считается прошедшим; записанный давно, но состоявшийся сегодня считается", async () => {
    const facts = async () => {
      const voice = (await loadPropertyVoice(propertyId, { now: today, windowDays: 30 } as never))!;
      return {
        stale: (await collectDailyRecap(today)).staleProperties,
        voice: voice.questions.showings.conducted,
        why: (await collectWhyNotSelling(propertyId, today))!.facts.showings,
        card: (await loadClientCardActivity(clientId, "DIRECTOR")).propertyActivitySummary.showingCount,
      };
    };
    const empty = await facts();
    await onProperty({ createdAt: ago(1), nextAction: "Показ", nextActionDate: ago(-3) });
    await onProperty({ createdAt: ago(1), nextActionDate: ago(2), completedAt: ago(1), declinedAt: ago(1) });
    expect(await facts()).toEqual(empty);
    await onProperty({ createdAt: ago(90), nextAction: "Показ", nextActionDate: ago(0.01) });
    expect(await facts()).toEqual({ stale: empty.stale - 1, voice: empty.voice + 1, why: empty.why + 1, card: empty.card + 1 });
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

  /** Обход двери: сырой SQL по показам или условие «день записи» и «отмечен выполненным» рядом с типом SHOWING. */
  const BYPASS = [
    /\btype"?\s*=\s*'SHOWING'/,
    /type:\s*"SHOWING"(?:\s+as const)?,[^{}]*(?:createdAt:\s*\{\s*(?:gte|lte?|gt)|completedAt:\s*\{\s*(?:not|gte|lte?|gt))/,
    /(?:createdAt:\s*\{\s*(?:gte|lte?|gt)|completedAt:\s*\{\s*(?:not|gte|lte?|gt))[^{}]*\}[^{}]*type:\s*"SHOWING"/,
  ];
  /** Здесь ищут одну конкретную запись или назначенную встречу, а не считают состоявшиеся. Новый файл только с причиной. */
  const BYPASS_ALLOWED: Record<string, string> = {
    "lib/conductedShowing.ts": "само определение",
    "jobs/customerShowingNotify.ts": "запись по номеру действия",
    "lib/buyerCandidateControl.ts": "нашлась ли запись по обещанию клиента",
    "lib/buyerShowingCandidates.ts": "нашлась ли запись по обещанию клиента",
    "lib/showingQuestions.ts": "записал ли человек показ после вопроса",
    "lib/postShowingCall.ts": "очередь звонков после показа, время показа считает сама",
    "lib/weeklyOperationalPreview.ts": "любой след по объекту, назначенный показ тоже след",
    "lib/propertyVoice/loadPropertyVoice.ts": "общее число с назначенными и отменёнными; состоявшиеся через дверь",
  };
  it("сторож видит и сырой SQL, и условие Prisma", () => {
    for (const bad of [
      `WHERE "type" = 'SHOWING' AND "createdAt" >= x`,
      `WHERE i.type='SHOWING' AND i."createdAt" >= x`,
      `count({ where: { type: "SHOWING", createdAt: { gte: from } } })`,
      `count({ where: { propertyId, type: "SHOWING", completedAt: { not: null } } })`,
      `count({ where: { createdAt: { gte: from }, type: "SHOWING" } })`,
    ]) expect(BYPASS.some((r) => r.test(bad)), bad).toBe(true);
    expect(BYPASS.some((r) => r.test(`{ type: "SHOWING", completedAt: null, nextActionDate: { gte: now } }`))).toBe(false);
  });
  it("показ не считают мимо lib/conductedShowing.ts", () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "generated") walk(full); continue; }
        if (!e.name.endsWith(".ts")) continue;
        const text = fs.readFileSync(full, "utf8");
        if (BYPASS.some((r) => r.test(text))) found.push(path.relative(src, full).replace(/\\/g, "/"));
      }
    };
    walk(src);
    expect(found.filter((f) => !(f in BYPASS_ALLOWED)), "состоявшийся показ: heldShowingsWhere или conductedShowingBaseWhere").toEqual([]);
  });
});
