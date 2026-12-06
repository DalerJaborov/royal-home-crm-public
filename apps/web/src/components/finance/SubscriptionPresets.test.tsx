// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUBSCRIPTION_PRESETS } from "@royal-home/shared";

const h = vi.hoisted(() => ({
  saveRecurring: vi.fn(async (value: unknown) => ({ id: "r1", title: "x", ...(value as { body: object }).body })),
  rows: [{ id: "s1", title: "Gemini (Google AI)", category: "OTHER", amount: "2000", currency: "TJS", dayOfMonth: 5, active: true, autoPay: true, period: "MONTH", vendor: "GEMINI", counterparty: "Google", startsOn: "2026-11-05", nextDate: "2026-12-05", note: null, lastCreatedMonth: null }],
}));
vi.mock("../../lib/permissions", () => ({ useIsReadOnly: () => false, useCan: () => () => false }));
vi.mock("../../hooks/useUndoToast", () => ({ useUndoToast: () => ({ showUndoToast: vi.fn() }) }));
vi.mock("../../hooks/useAgents", () => ({ useAgents: () => ({ data: [], isPending: false, isError: false }) }));
vi.mock("../../lib/claudeFinanceApi", async (importOriginal) => {
  const mutation = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    ...(await importOriginal<typeof import("../../lib/claudeFinanceApi")>()),
    useClaudeRecurring: () => ({ data: h.rows, isLoading: false, isError: false }),
    useClaudeExpenseCategories: () => ({ data: [], isError: false }),
    useClaudeExpensePage: () => ({ data: { items: [], total: 0, page: 1, pageSize: 6 }, isLoading: false, isError: false }),
    useSaveClaudeRecurring: () => ({ mutateAsync: h.saveRecurring, isPending: false }),
    useSaveClaudeExpense: mutation, useUploadClaudeReceipt: mutation, useDeleteClaudeExpense: mutation, useDeleteClaudeRecurring: mutation,
    useDeleteClaudeReceipt: mutation, useRestoreClaudeExpense: mutation, useRestoreClaudeRecurring: mutation,
    usePayClaudeRecurring: mutation, useSkipClaudeRecurring: mutation, useUndoClaudeRecurring: mutation,
  };
});
import { ClaudeSubscriptions } from "./ClaudeSubscriptions";
import { ClaudeExpenseSheet } from "./ClaudeExpenseSheet";

beforeEach(() => { vi.clearAllMocks(); window.scrollTo = vi.fn(); });
afterEach(cleanup);

// Выбор из списка нового вида (RoyalPicker, 06.12.2026): кнопка открывает шторку, вариант — радиокнопка.
const pickOption = (field: RegExp, option: string) => {
  fireEvent.click(screen.getByRole("button", { name: field }));
  fireEvent.click(screen.getByRole("radio", { name: option }));
};

describe("быстрое добавление подписок", () => {
  it("чип сервиса открывает добавление с заготовкой, а в строке виден сервис", () => {
    const onAddPreset = vi.fn();
    render(<ClaudeSubscriptions month="2026-11" canManage onAdd={vi.fn()} onAddPreset={onAddPreset} />);
    expect(screen.getByRole("group", { name: "Быстро добавить подписку" })).toBeTruthy();
    expect(screen.getAllByText(/Gemini \(Google AI\)/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Meta Verified \(синяя галочка\)/ }));
    expect(onAddPreset).toHaveBeenCalledWith(SUBSCRIPTION_PRESETS.find((p) => p.vendor === "META_VERIFIED"));
  });

  it("форма с заготовкой: поля подставлены, сумма пустая и обязательна, шаблон уходит с vendor и автоучётом", async () => {
    const preset = SUBSCRIPTION_PRESETS.find((p) => p.vendor === "ELEVENLABS")!;
    render(<ClaudeExpenseSheet month="2026-11" canManage initialRecurring initialPreset={preset} onClose={vi.fn()} />);
    expect((screen.getByLabelText("Название расхода") as HTMLInputElement).value).toBe(preset.title);
    expect((screen.getByLabelText("Кому платили") as HTMLInputElement).value).toBe(preset.counterparty);
    expect(screen.getByRole("button", { name: /^Сервис:/ }).textContent).toBe("ElevenLabs (голос)");
    expect((screen.getByLabelText("Сумма расхода") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Готово" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(h.saveRecurring).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Сумма расхода"), { target: { value: "55" } });
    pickOption(/^Валюта:/, "$");
    fireEvent.click(screen.getByRole("button", { name: "Готово" }));
    await waitFor(() => expect(h.saveRecurring).toHaveBeenCalledTimes(1));
    const { body } = h.saveRecurring.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(body).toMatchObject({ vendor: "ELEVENLABS", title: preset.title, counterparty: preset.counterparty, category: "OTHER", amount: 55, currency: "USD", period: "MONTH", autoPay: true, active: true });
  });

  it("Gemini: галочка «оплата ИИ CRM» стоит и уходит в шаблон", async () => {
    const preset = SUBSCRIPTION_PRESETS.find((p) => p.vendor === "GEMINI")!;
    render(<ClaudeExpenseSheet month="2026-11" canManage initialRecurring initialPreset={preset} onClose={vi.fn()} />);
    expect((screen.getByLabelText(/Это оплата ИИ, которым работает CRM/) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(screen.getByLabelText("Сумма расхода"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Готово" }));
    await waitFor(() => expect(h.saveRecurring).toHaveBeenCalledTimes(1));
    expect((h.saveRecurring.mock.calls[0][0] as { body: Record<string, unknown> }).body).toMatchObject({ vendor: "GEMINI", coversAiUsage: true });
  });

  it("ChatGPT: галочка видна, но снята, уходит false", async () => {
    const preset = SUBSCRIPTION_PRESETS.find((p) => p.vendor === "OPENAI")!;
    render(<ClaudeExpenseSheet month="2026-11" canManage initialRecurring initialPreset={preset} onClose={vi.fn()} />);
    expect((screen.getByLabelText(/Это оплата ИИ, которым работает CRM/) as HTMLInputElement).checked).toBe(false);
    fireEvent.change(screen.getByLabelText("Сумма расхода"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Готово" }));
    await waitFor(() => expect(h.saveRecurring).toHaveBeenCalledTimes(1));
    expect((h.saveRecurring.mock.calls[0][0] as { body: Record<string, unknown> }).body).toMatchObject({ vendor: "OPENAI", coversAiUsage: false });
  });

  it("не ИИ-сервис: галочки нет, а смена на него сбрасывает значение", async () => {
    const preset = SUBSCRIPTION_PRESETS.find((p) => p.vendor === "GEMINI")!;
    render(<ClaudeExpenseSheet month="2026-11" canManage initialRecurring initialPreset={preset} onClose={vi.fn()} />);
    pickOption(/^Сервис:/, "Сервер");
    expect(screen.queryByLabelText(/Это оплата ИИ, которым работает CRM/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Сумма расхода"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Готово" }));
    await waitFor(() => expect(h.saveRecurring).toHaveBeenCalledTimes(1));
    expect((h.saveRecurring.mock.calls[0][0] as { body: Record<string, unknown> }).body).toMatchObject({ vendor: "SERVER", coversAiUsage: false });
  });

  it("подробности подписки: подпись про ИИ CRM", () => {
    h.rows[0] = { ...h.rows[0], coversAiUsage: true } as typeof h.rows[0];
    render(<ClaudeSubscriptions month="2026-11" canManage onAdd={vi.fn()} />);
    expect(screen.getByText(/Оплачивает ИИ CRM: оценку этого сервиса за месяц не считаем/)).toBeTruthy();
  });

  it("у обычного расхода сервис по умолчанию не выбран", () => {
    render(<ClaudeExpenseSheet month="2026-11" canManage onClose={vi.fn()} />);
    expect(screen.getByRole("button", { name: /^Сервис:/ }).textContent).toBe("Не указан");
  });
});
