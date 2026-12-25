import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * «СКОЛЬКО ПОТРАТИЛИ СЕГОДНЯ» — ТОЛЬКО СЕГОДНЯ (жалоба владельца 25.12.2026). Шабнам назвала за сегодня
 * сумму двух дней: граница-момент (начало суток Душанбе = 19:00 UTC накануне) отбрасывалась до вчерашней даты.
 * Время выдуманное и далёкое: общие тестовые строки других файлов в окно не попадают.
 */
vi.mock("../src/lib/automationSwitches.js", async (orig) => ({
  ...(await orig<typeof import("../src/lib/automationSwitches.js")>()),
  automationSwitchOn: async () => true,
}));

const { prisma } = await import("../src/db.js");
const { adSpendLastDays, buildAdSpendReport } = await import("../src/lib/ads/adSpendReport.js");
const { collectDailyRecap } = await import("../src/lib/shabnamRoles/dailyRecap.js");
const { getAdPerformanceTool } = await import("../src/ai/assistant/tools/shabnamBrainTools.js");
const { dushanbeDayRange } = await import("../src/lib/dushanbeTime.js");
const { loadMoneyContext } = await import("../src/lib/money.js");

const runId = Date.now();
const director = { id: "d", role: "DIRECTOR", permissions: new Set(), surface: "telegram", canViewPhone: true } as never;
/** 23:41 по Душанбе и 02:30 ночи: по UTC это разные сутки, день обязан быть одним и тем же. */
const EVENING = new Date("2031-03-15T18:41:00.000Z");
const NIGHT = new Date("2031-03-14T21:30:00.000Z");
let adId = "";

beforeAll(async () => {
  adId = (await prisma.ad.create({ data: { externalId: `ad-days-${runId}`, name: "Реклама дней" } })).id;
  await prisma.adSpendDaily.createMany({
    data: [
      { day: "2031-03-08", spend: 1000, conversations: 100 },
      { day: "2031-03-09", spend: 1, conversations: 1 },
      { day: "2031-03-14", spend: 20, conversations: 21 },
      { day: "2031-03-15", spend: 10, conversations: 28 },
    ].map((r) => ({ adId, date: new Date(`${r.day}T00:00:00.000Z`), spend: r.spend, conversations: r.conversations })),
  });
});

afterAll(async () => {
  vi.useRealTimers();
  await prisma.adSpendDaily.deleteMany({ where: { adId } });
  await prisma.ad.deleteMany({ where: { id: adId } });
  await prisma.$disconnect();
});

const ask = async (now: Date, args: object) => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    return (await getAdPerformanceTool.run(args, { actor: director } as never)) as {
      from: string; to: string; totals: { spendOriginal: number; conversations: number };
    };
  } finally {
    vi.useRealTimers();
  }
};

describe("расход рекламы по дням", () => {
  it.each([["вечером", EVENING], ["ночью", NIGHT]])("Шабнам, %s: «сегодня» без вчерашнего, и словом, и числом", async (_n, now) => {
    for (const args of [{ day: "today" }, { days: 1 }]) {
      const res = await ask(now, args);
      expect(res).toMatchObject({ from: "2031-03-15", to: "2031-03-15", totals: { spendOriginal: 10, conversations: 28 } });
    }
  });

  it("«вчера» — только вчера, неделя — ровно семь дней", async () => {
    expect(await ask(EVENING, { day: "yesterday" })).toMatchObject({
      from: "2031-03-14", to: "2031-03-14", totals: { spendOriginal: 20, conversations: 21 },
    });
    expect(await ask(EVENING, {})).toMatchObject({ from: "2031-03-09", to: "2031-03-15", totals: { spendOriginal: 31, conversations: 50 } });
  });

  it("«Итог дня» считает рекламу одного дня", async () => {
    const recap = await collectDailyRecap(EVENING);
    const { usdToTjs } = await loadMoneyContext();
    expect(recap.adConversations).toBe(28);
    expect(recap.adSpendTjs).toBe(Math.round(10 * usdToTjs));
  });

  it("граница-момент в общем отчёте не добавляет соседний день, полночь UTC остаётся собой", async () => {
    const { start } = dushanbeDayRange(EVENING);
    expect(await buildAdSpendReport({ from: start, to: EVENING })).toMatchObject({ from: "2031-03-15", to: "2031-03-15" });
    const day = new Date("2031-03-15T00:00:00.000Z");
    expect(await buildAdSpendReport({ from: day, to: day })).toMatchObject({ from: "2031-03-15", to: "2031-03-15" });
    expect(adSpendLastDays(1, NIGHT)).toEqual({ from: day, to: day });
  });
});
