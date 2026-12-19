import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AiDailySpendCapSection } from "../MoneyTab";
import { aiDailyCapFromInput, AI_DAILY_CAP_MAX_USD } from "../../../lib/aiDailyCap";

/** Дневной предел расходов на ИИ (19.12.2026): поле в «Деньгах» и перевод ввода в значение для сервера. */

const state = vi.hoisted(() => ({ cap: null as number | null, error: false }));

vi.mock("../../../hooks/useSettings", () => ({
  useSettings: () => ({ data: { aiDailyCostCapUsd: state.cap } }),
  useUpdateSettings: () => ({ mutateAsync: vi.fn(), isPending: false, isSuccess: false, isError: state.error, error: new Error("Предел отклонён сервером") }),
  useRefreshExchangeRate: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("../ExchangeRateWatchPanel", () => ({ ExchangeRateWatchPanel: () => null }));

describe("aiDailyCapFromInput", () => {
  it("пусто и 0 — без предела (null)", () => {
    expect(aiDailyCapFromInput("")).toBeNull();
    expect(aiDailyCapFromInput("   ")).toBeNull();
    expect(aiDailyCapFromInput("0")).toBeNull();
  });
  it("число, в том числе с запятой, — предел", () => {
    expect(aiDailyCapFromInput("7")).toBe(7);
    expect(aiDailyCapFromInput("2,5")).toBe(2.5);
  });
  it("мусор, отрицательное и больше допустимого — неверный ввод", () => {
    expect(aiDailyCapFromInput("abc")).toBeUndefined();
    expect(aiDailyCapFromInput("-1")).toBeUndefined();
    expect(aiDailyCapFromInput(String(AI_DAILY_CAP_MAX_USD + 1))).toBeUndefined();
  });
});

describe("AiDailySpendCapSection", () => {
  it("без предела говорит об этом и объясняет, что ответы клиентам не останавливаются", () => {
    state.cap = null;
    const html = renderToStaticMarkup(<AiDailySpendCapSection />);
    expect(html).toContain("Дневной предел расходов на ИИ");
    expect(html).toContain("Сейчас предела нет.");
    expect(html).toContain("Ответы бота клиентам");
  });
  it("показывает действующий предел и ошибку сохранения рядом с формой", () => {
    state.cap = 5;
    state.error = true;
    const html = renderToStaticMarkup(<AiDailySpendCapSection />);
    expect(html).toContain("Сейчас: $5 в сутки.");
    expect(html).toContain("Предел отклонён сервером");
  });
});
