import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * «ЗА СЕГОДНЯ» — С ПОЛУНОЧИ ДУШАНБЕ, А НЕ ПОСЛЕДНИЕ 24 ЧАСА (тот же класс, что расход рекламы 25.12.2026), и итог —
 * по всем записям, а не по показанному списку. Время выдуманное и далёкое: чужие тестовые строки в окно не попадают.
 */
vi.mock("../src/lib/automationSwitches.js", async (orig) => ({
  ...(await orig<typeof import("../src/lib/automationSwitches.js")>()),
  automationSwitchOn: async () => true,
}));

const { prisma } = await import("../src/db.js");
const { getPropertyInterestTool, getScoreEventsTool } = await import("../src/ai/assistant/tools/shabnamBrainTools.js");

const runId = Date.now();
const EVENING = new Date("2031-05-15T18:41:00.000Z"); // 23:41 по Душанбе
const NIGHT = new Date("2031-05-14T21:30:00.000Z"); // 02:30 того же 15 мая
let agentId = "", propertyId = "", districtId = "";

beforeAll(async () => {
  agentId = (await prisma.agent.create({
    data: { fullName: `Дни ${runId}`, email: `days-${runId}@example.test`, phone: `+99290${String(runId).slice(-7)}`, passwordHash: "x", role: "AGENT" },
  })).id;
  districtId = (await prisma.district.create({ data: { name: `Дни ${runId}` } })).id;
  propertyId = (await prisma.property.create({
    data: { title: "Дни", type: "APARTMENT", price: 1000, currency: "TJS", areaSqm: 50, condition: "GOOD", address: "Тест", districtId, createdById: agentId, assignedAgentId: agentId, intakeAgentId: agentId },
  })).id;
  const midnight = (day: string) => new Date(new Date(`${day}T00:00:00.000Z`).getTime() - 5 * 3600_000);
  await prisma.sitePropertyDay.createMany({
    data: [["2031-05-08", 1000], ["2031-05-09", 1], ["2031-05-14", 20], ["2031-05-15", 10]].map(([day, views]) => ({ propertyId, day: midnight(day as string), views: views as number })),
  });
  // 14 мая вечером — 45 событий по баллу (больше показанных сорока), 15 мая ночью — одно на три балла.
  await prisma.royalScoreEvent.createMany({
    data: [
      ...Array.from({ length: 45 }, (_, i) => ({ agentId, kind: "test", reason: "вчера", delta: 1, sourceId: `days-${runId}-${i}`, at: new Date("2031-05-14T15:00:00.000Z") })),
      { agentId, kind: "test", reason: "сегодня", delta: 3, sourceId: `days-${runId}-t`, at: new Date("2031-05-14T20:00:00.000Z") },
    ],
  });
});

afterAll(async () => {
  vi.useRealTimers();
  await prisma.royalScoreEvent.deleteMany({ where: { agentId } });
  await prisma.sitePropertyDay.deleteMany({ where: { propertyId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.$disconnect();
});

const ask = async (tool: typeof getScoreEventsTool, now: Date, args: object) => {
  const actor = { id: agentId, role: "AGENT", permissions: new Set(["score.view", "score.viewOwn"]), surface: "telegram" };
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    return (await tool.run(args, { actor } as never)) as { total: number; days: number; totals: { views: number }; events: unknown[] };
  } finally {
    vi.useRealTimers();
  }
};

describe("Шабнам считает календарными днями", () => {
  it.each([["вечером", EVENING], ["ночью", NIGHT]])("%s «сегодня» без вчерашнего", async (_n, now) => {
    for (const args of [{ days: 1 }, { day: "today" }]) {
      expect((await ask(getScoreEventsTool, now, args)).total).toBe(3);
      expect((await ask(getPropertyInterestTool, now, { ...args, propertyId })).totals.views).toBe(10);
    }
  });

  it("«вчера» — только вчера, и итог по всем 45 событиям, а не по 40 показанным", async () => {
    const res = await ask(getScoreEventsTool, EVENING, { day: "yesterday" });
    expect(res.total).toBe(45);
    expect(res.events).toHaveLength(40);
    expect((await ask(getPropertyInterestTool, EVENING, { day: "yesterday", propertyId })).totals.views).toBe(20);
  });

  it("неделя — ровно семь дней", async () => {
    expect(await ask(getPropertyInterestTool, EVENING, { days: 7, propertyId })).toMatchObject({ days: 7, totals: { views: 31 } });
  });
});
