import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ДНЕВНОЙ ПРЕДЕЛ РАСХОДОВ НА ИИ (19.12.2026) — общее правило ai/dailySpendCap.ts.
 *
 * База подменена: настоящая строка Settings общая для всех тестов прогона, и
 * поставленный здесь предел заглушил бы чужие вызовы ИИ в соседнем процессе.
 */

const settingsFindUnique = vi.fn();
const aiLogAggregate = vi.fn();
vi.mock("../src/db.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/db.js")>()),
  prisma: {
    settings: { findUnique: (...a: unknown[]) => settingsFindUnique(...a) },
    aiLog: { aggregate: (...a: unknown[]) => aiLogAggregate(...a) },
    $disconnect: () => Promise.resolve(),
  },
}));

const logSystemError = vi.fn();
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: (...a: unknown[]) => logSystemError(...a),
}));

import {
  AI_DAILY_CAP_CACHE_MS,
  aiDailySpendCapBlocks,
  checkAiDailySpendCap,
  normalizeAiDailyCap,
  readAiSpendTodayUsd,
  resetAiDailySpendCapCacheForTests,
} from "../src/ai/dailySpendCap.js";

type AggregateArgs = { where: { createdAt: { gte: Date }; settledUsd?: unknown }; _sum: Record<string, true> };

/** Две строки журнала за сегодня: управляемая (settledUsd) и обычная (costUsd). */
function mockSpend(managedUsd: number | null, legacyUsd: number | null) {
  aiLogAggregate.mockImplementation(async (args: AggregateArgs) =>
    args._sum.settledUsd ? { _sum: { settledUsd: managedUsd } } : { _sum: { costUsd: legacyUsd } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAiDailySpendCapCacheForTests();
});

describe("normalizeAiDailyCap", () => {
  it("пусто, 0, отрицательное и не число — без предела", () => {
    for (const v of [null, undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, "abc"]) {
      expect(normalizeAiDailyCap(v), String(v)).toBeNull();
    }
  });
  it("положительное число — предел", () => {
    expect(normalizeAiDailyCap(7.5)).toBe(7.5);
    expect(normalizeAiDailyCap("3")).toBe(3);
  });
});

describe("readAiSpendTodayUsd", () => {
  it("складывает settledUsd управляемых строк и costUsd остальных, без двойного счёта", async () => {
    mockSpend(1.25, 0.5);
    expect(await readAiSpendTodayUsd(new Date("2026-12-19T10:00:00Z"))).toBeCloseTo(1.75, 9);
    const calls = aiLogAggregate.mock.calls.map((c) => c[0] as AggregateArgs);
    expect(calls).toHaveLength(2);
    const managed = calls.find((c) => c._sum.settledUsd)!;
    const legacy = calls.find((c) => c._sum.costUsd)!;
    // Управляемые — только строки с settledUsd; обычные — только без него: каждая строка один раз.
    expect(managed.where.settledUsd).toEqual({ not: null });
    expect(legacy.where.settledUsd).toBeNull();
  });

  it("Decimal из базы (строка) и пустые суммы считаются как числа", async () => {
    aiLogAggregate.mockImplementation(async (args: AggregateArgs) =>
      args._sum.settledUsd ? { _sum: { settledUsd: null } } : { _sum: { costUsd: "2.000001" } },
    );
    expect(await readAiSpendTodayUsd()).toBeCloseTo(2.000001, 9);
  });

  it("сутки начинаются в полночь по Душанбе (UTC+5), а не по часам сервера", async () => {
    mockSpend(0, 0);
    // 01:30 по Душанбе 20.12 = 20:30 UTC 19.12 — уже новые сутки, начало в 19:00 UTC 19.12.
    await readAiSpendTodayUsd(new Date("2026-12-19T20:30:00Z"));
    for (const [args] of aiLogAggregate.mock.calls as [AggregateArgs][]) {
      expect(args.where.createdAt.gte.toISOString()).toBe("2026-12-19T19:00:00.000Z");
    }
    aiLogAggregate.mockClear();
    // 23:30 по Душанбе 19.12 = 18:30 UTC 19.12 — ещё прежние сутки, начало в 19:00 UTC 18.12.
    await readAiSpendTodayUsd(new Date("2026-12-19T18:30:00Z"));
    for (const [args] of aiLogAggregate.mock.calls as [AggregateArgs][]) {
      expect(args.where.createdAt.gte.toISOString()).toBe("2026-12-18T19:00:00.000Z");
    }
  });
});

describe("checkAiDailySpendCap", () => {
  it("предел не задан — журнал не читается, разрешено", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: null });
    const state = await checkAiDailySpendCap();
    expect(state.reached).toBe(false);
    expect(state.capUsd).toBeNull();
    expect(aiLogAggregate).not.toHaveBeenCalled();
  });

  it("предел 0 — тоже без предела (так обещает экран Настроек)", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: 0 });
    expect((await checkAiDailySpendCap()).reached).toBe(false);
    expect(aiLogAggregate).not.toHaveBeenCalled();
  });

  it("расход ниже предела — разрешено; ровно на пределе и выше — исчерпан", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: 5 });
    mockSpend(2, 2.99);
    expect((await checkAiDailySpendCap()).reached).toBe(false);
    mockSpend(2, 3);
    expect((await checkAiDailySpendCap()).reached).toBe(true);
    // Управляемая часть тоже считается: одна она выводит за предел.
    mockSpend(6, null);
    const state = await checkAiDailySpendCap();
    expect(state).toMatchObject({ reached: true, capUsd: 5, spentUsd: 6 });
  });

  it("ошибка чтения базы — разрешено (не блокируем работу) и одна запись в журнал ошибок", async () => {
    settingsFindUnique.mockRejectedValue(new Error("connection refused"));
    const state = await checkAiDailySpendCap(new Date("2026-12-19T10:00:00Z"));
    expect(state.reached).toBe(false);
    expect(logSystemError).toHaveBeenCalledTimes(1);
    expect(logSystemError.mock.calls[0][2]).toMatchObject({ dedupKey: "ai-daily-cap-check-failed:2026-12-19" });
  });
});

describe("aiDailySpendCapBlocks (горячий путь callAiText)", () => {
  const T0 = Date.parse("2026-12-19T10:00:00Z");

  it("исчерпан — блокирует; запись в журнал одна на сутки, с суммой и пределом", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: 3 });
    mockSpend(1, 2.5);
    expect(await aiDailySpendCapBlocks("call-analysis", T0)).toBe(true);
    expect(await aiDailySpendCapBlocks("card-fill", T0 + 1000)).toBe(true);
    expect(logSystemError).toHaveBeenCalledTimes(1);
    const [source, message, ctx] = logSystemError.mock.calls[0];
    expect(source).toBe("ai");
    expect(message).toContain("$3.50");
    expect(message).toContain("$3.00");
    expect(message).toContain("call-analysis");
    expect(ctx).toMatchObject({ dedupKey: "ai-daily-cap:2026-12-19" });
    // Текст не должен притворяться «кончились деньги у поставщика» (lib/paymentReminders.ts, BILLING_RE).
    const { BILLING_RE } = await import("../src/lib/paymentReminders.js");
    expect(BILLING_RE.test(message as string)).toBe(false);
  });

  it("не исчерпан — не блокирует и ничего не пишет", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: 10 });
    mockSpend(1, 1);
    expect(await aiDailySpendCapBlocks("call-analysis", T0)).toBe(false);
    expect(logSystemError).not.toHaveBeenCalled();
  });

  it("решение кэшируется на минуту: сотня вызовов подряд — один поход в базу", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: 10 });
    mockSpend(1, 1);
    await Promise.all(Array.from({ length: 100 }, (_, i) => aiDailySpendCapBlocks("x", T0 + i)));
    expect(settingsFindUnique).toHaveBeenCalledTimes(1);
    // Через минуту — свежее чтение: поднятый в Настройках предел снимает паузу не позже.
    await aiDailySpendCapBlocks("x", T0 + AI_DAILY_CAP_CACHE_MS + 1);
    expect(settingsFindUnique).toHaveBeenCalledTimes(2);
  });

  it("новые сутки по Душанбе сбрасывают кэш сразу и снова пишут одну запись", async () => {
    settingsFindUnique.mockResolvedValue({ aiDailyCostCapUsd: 1 });
    mockSpend(2, 0);
    const beforeMidnight = Date.parse("2026-12-19T18:59:30Z"); // 23:59:30 по Душанбе
    expect(await aiDailySpendCapBlocks("a", beforeMidnight)).toBe(true);
    // 31 секунда спустя кэш ещё «свежий», но сутки другие — читаем заново.
    mockSpend(0, 0);
    expect(await aiDailySpendCapBlocks("a", beforeMidnight + 31_000)).toBe(false);
    expect(settingsFindUnique).toHaveBeenCalledTimes(2);
    mockSpend(5, 0);
    expect(await aiDailySpendCapBlocks("a", beforeMidnight + 31_000 + AI_DAILY_CAP_CACHE_MS + 1)).toBe(true);
    expect(logSystemError.mock.calls.map((c) => (c[2] as { dedupKey: string }).dedupKey)).toEqual([
      "ai-daily-cap:2026-12-19",
      "ai-daily-cap:2026-12-20",
    ]);
  });

  it("ошибка базы — не блокирует", async () => {
    settingsFindUnique.mockRejectedValue(new Error("db down"));
    expect(await aiDailySpendCapBlocks("x", T0)).toBe(false);
  });
});
