// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReelsAutoBoostHealth, ReelsAutoBoostOverview, ReelsAutoBoostSettings } from "@royal-home/shared";

/** Экран автопродвижения говорит правду (25.12.2026): причина сверху, «останавливаю N», потолок и потрачено. */

const mutate = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("../../../hooks/useReelsAutoBoost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../hooks/useReelsAutoBoost")>()),
  useReelsAutoBoost: () => ({ data: state.data }),
  useUpdateReelsAutoBoost: () => ({ mutate, isPending: false, error: null }),
  useRunReelsAutoBoost: () => ({ mutate: vi.fn(), isPending: false, error: null, data: undefined }),
}));
vi.mock("../../../hooks/useAds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../hooks/useAds")>()),
  useCanWriteAds: () => true,
}));
vi.mock("../../../lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/permissions")>()),
  useCan: () => () => true,
}));

const { ReelsAutoBoostSection } = await import("../ReelsAutoBoostSection");

function show(settings: Partial<ReelsAutoBoostSettings>, health: Partial<ReelsAutoBoostHealth>, active = 0) {
  state.data = {
    settings: {
      enabled: true, dryRun: false, adSetId: "120000000000001", maxActive: 30, maxAgeDays: 10, stopLossSpendUsd: 4, ctaType: "WHATSAPP_MESSAGE",
      dailyCapUsd: 10, monthlyCapUsd: 100, maxNewPerRun: 2, maxCostPerConversationUsd: 4, ...settings,
    },
    health: {
      lastRunAt: "2026-12-25T07:00:00.000Z", problem: null, spentTodayUsd: 1.5, spentMonthUsd: 12, spendReadAt: null, adSetDailyBudgetUsd: 5, stopping: 0, foreignAds: 0, ...health,
    },
    counts: { PLANNED: 22, ACTIVE: active, PAUSED: 0, FAILED: 0, SKIPPED: 0 },
    rows: [],
  } satisfies ReelsAutoBoostOverview;
  const view = render(<ReelsAutoBoostSection />);
  fireEvent.click(screen.getByRole("button", { name: /Автопродвижение роликов/ }));
  return view.container.textContent ?? "";
}

beforeEach(() => mutate.mockClear());
afterEach(cleanup);

describe("Автопродвижение роликов", () => {
  it("не работает → причина сверху, выше переключателей", () => {
    const text = show({}, { problem: "К рекламному кабинету не подключён Instagram" });
    expect(text).toContain("Не работает: К рекламному кабинету не подключён Instagram.");
    expect(text.indexOf("Не работает:")).toBeLessThan(text.indexOf("Пробный режим"));
  });

  it("идущие есть, новых нельзя → «новых не включаю», а не «не работает»", () => {
    expect(show({}, { problem: "Достигнут потолок дня" }, 3)).toContain("Новых не включаю: Достигнут потолок дня.");
  });

  it("выключено, но пауза не подтверждена → «останавливаю N» и траты видны", () => {
    const text = show({ enabled: false }, { stopping: 2 }, 2);
    expect(text).toContain("Останавливаю 2");
    expect(text).toContain("Потрачено сегодня 1.50 $ из 10.00 $, за месяц 12.00 $ из 100.00 $.");
  });

  it("траты ещё не прочитаны → «нет данных», а не ноль", () => {
    expect(show({}, { spentTodayUsd: null, spentMonthUsd: null })).toContain("Потрачено сегодня нет данных");
  });

  it("бюджет группы близок к потолку → мягкое предупреждение; ниже 57 % или выше потолка — нет", () => {
    for (const [budget, warns] of [[5.7, false], [5.8, true], [10, true], [12, false], [null, false]] as const) {
      expect(show({}, { adSetDailyBudgetUsd: budget }).includes("Бюджет группы близок к потолку"), String(budget)).toBe(warns);
      cleanup();
    }
  });

  it("в группе есть чужие объявления → строка с числом", () => {
    expect(show({}, { foreignAds: 2 })).toContain("В группе есть объявления, созданные не CRM: 2.");
  });

  it("потолок сохраняется при уходе из поля; пустое и вне границ — нет", () => {
    show({}, {});
    const input = screen.getByLabelText("Потолок в день, долларов");
    for (const bad of ["", "0", "5000"]) fireEvent.blur(input, { target: { value: bad } });
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.blur(input, { target: { value: "7.5" } });
    expect(mutate).toHaveBeenCalledWith({ dailyCapUsd: 7.5 });
  });
});
