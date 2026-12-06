// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * ОКНО «КОГДА ВАШ ДЕНЬ РОЖДЕНИЯ?» (28.11.2026): анкета новичка и напоминание, три кнопки,
 * год необязателен, неверная дата не отправляется. Сервер подменён.
 */
const calls = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api")>()),
  api: (...args: unknown[]) => calls.api(...args),
}));

import { useAuthStore } from "../store/auth";
import { BirthdayPromptDialog } from "./BirthdayPromptDialog";
import { birthDraftProblem, birthDraftToInput, birthDraftFrom } from "./BirthdayFields";

let root: Root | null = null;
let host: HTMLElement | null = null;
const view = (kind: "onboarding" | "reminder", initialBirth: { day: number; month: number; year: number | null } | null = null) => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <BirthdayPromptDialog kind={kind} initialName="Сорбон Тестов" initialBirth={initialBirth} />
      </QueryClientProvider>,
    );
  });
};
const cleanup = () => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
};
/** Поиск по подписи и тексту во всём документе (окно живёт в портале). */
const byLabel = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name) ?? null;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function waitFor(check: () => void) {
  for (let i = 0; i < 40; i++) {
    try { check(); return; } catch { await flush(); }
  }
  check();
}
const screen = {
  getByLabelText: (l: string) => { const el = byLabel(l); if (!el) throw new Error("нет поля " + l); return el; },
  queryByLabelText: (l: string) => byLabel(l),
  getByRole: (_r: string, o: { name: string } | undefined) => { if (!o) { const a = document.querySelector('[role="alert"]'); if (!a) throw new Error("нет alert"); return a as HTMLElement; } const b = button(o.name); if (!b) throw new Error("нет кнопки " + o.name); return b; },
  queryByRole: (_r: string, o: { name: string }) => button(o.name),
};
const fireEvent = {
  change: (el: HTMLElement, init: { target: { value: string } }) => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    act(() => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, init.target.value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  },
  click: (el: HTMLElement) => act(() => { el.click(); }),
};

beforeEach(() => {
  window.scrollTo = (() => {}) as never;
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as never;
  calls.api.mockReset();
  calls.api.mockResolvedValue({ id: "a1", fullName: "Сорбон Тестов", phone: "+992900000000", avatarUrl: null, birthDate: { day: 5, month: 3, year: null } });
  useAuthStore.setState({ agent: { id: "a1", role: "AGENT", fullName: "Сорбон Тестов" } as never, sessionEpoch: 1 });
});
afterEach(cleanup);

const pick = (label: string, value: string) => {
  // Месяц — сетка кнопок-переключателей (29.11.2026), число и год — как раньше.
  if (label === "День рождения, месяц") return fireEvent.click(document.querySelector<HTMLElement>(`[role="radio"][data-month="${value}"]`)!);
  // Число — выбор из списка (RoyalPicker, 06.12.2026): кнопка открывает шторку, вариант — радиокнопка.
  if (label === "День рождения, число") {
    fireEvent.click(document.querySelector<HTMLElement>(".bd-day-sel")!);
    const option = [...document.querySelectorAll<HTMLElement>(".ry-picker-sheet [role=\"radio\"]")].find((r) => r.textContent?.trim() === value);
    return fireEvent.click(option!);
  }
  return fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

describe("помощники поля даты", () => {
  it("год необязателен, день и месяц обязательны", () => {
    expect(birthDraftToInput({ day: "5", month: "3", year: "" })).toEqual({ day: 5, month: 3, year: null });
    expect(birthDraftToInput({ day: "", month: "3", year: "" })).toBeNull();
    expect(birthDraftFrom({ day: 29, month: 2, year: null })).toEqual({ day: "29", month: "2", year: "" });
  });
  it("ловит 31 февраля и странный год", () => {
    expect(birthDraftProblem({ day: "31", month: "2", year: "" })).toMatch(/нет такого числа/);
    expect(birthDraftProblem({ day: "29", month: "2", year: "" })).toBeNull();
    expect(birthDraftProblem({ day: "1", month: "1", year: "19" })).toMatch(/четырёх цифр/);
    expect(birthDraftProblem({ day: "1", month: "1", year: "1700" })).toMatch(/неверным/);
  });
});

describe("окно про день рождения", () => {
  it("новичку показывает имя и дату, «Сохранить» ждёт день и месяц", () => {
    view("onboarding");
    expect(screen.getByLabelText("Имя и фамилия")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement).disabled).toBe(true);
    pick("День рождения, число", "5");
    pick("День рождения, месяц", "3");
    expect((screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("старому сотруднику имени не показывает; сохраняет дату без года одним запросом", async () => {
    view("reminder");
    expect(screen.queryByLabelText("Имя и фамилия")).toBeNull();
    pick("День рождения, число", "5");
    pick("День рождения, месяц", "3");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(calls.api).toHaveBeenCalledWith("/me", { method: "PATCH", body: { birthDate: { day: 5, month: 3, year: null } } }));
  });

  it("«Позже» и «Не хочу указывать» шлют своё действие и закрывают окно", async () => {
    view("reminder");
    fireEvent.click(screen.getByRole("button", { name: "Позже" }));
    await waitFor(() => expect(calls.api).toHaveBeenCalledWith("/me/birthday-prompt", { method: "POST", body: { action: "later" } }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Позже" })).toBeNull());
    cleanup();
    calls.api.mockClear();
    view("reminder");
    fireEvent.click(screen.getByRole("button", { name: "Не хочу указывать" }));
    await waitFor(() => expect(calls.api).toHaveBeenCalledWith("/me/birthday-prompt", { method: "POST", body: { action: "decline" } }));
  });

  it("неверную дату не отправляет", () => {
    view("reminder");
    pick("День рождения, число", "31");
    pick("День рождения, месяц", "2");
    expect((screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert", undefined).textContent).toMatch(/нет такого числа/);
  });

  it("анкета подставляет дату, уже вписанную директором", () => {
    view("onboarding", { day: 12, month: 7, year: 1995 });
    expect(document.querySelector(".bd-day-sel")?.textContent).toBe("12");
    expect(document.querySelector('[role="radio"][aria-checked="true"]')?.getAttribute("data-month")).toBe("7");
    expect((screen.getByLabelText("Год, по желанию, день рождения") as HTMLInputElement).value).toBe("1995");
  });

  it("Esc и тап мимо не тратят попытку: закрывается только кнопками, главная кнопка первая", () => {
    view("reminder");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    act(() => { document.querySelector<HTMLElement>(".sheet-back")?.click(); });
    expect(calls.api).not.toHaveBeenCalled();
    expect(button("Закрыть")).toBeNull();
    const footer = [...document.querySelectorAll<HTMLButtonElement>(".sheet-f button")].map((b) => b.textContent?.trim());
    expect(footer[0]).toBe("Сохранить");
    expect(document.querySelector(".bd-day-sel")?.textContent).toBe("Число");
  });

  it("ошибка даты красная (state err)", () => {
    view("reminder");
    pick("День рождения, число", "31");
    pick("День рождения, месяц", "2");
    expect(screen.getByRole("alert", undefined).className).toContain("err");
  });

  it("живое превью: «Поздравим вас 5 марта», пока даты нет — подсказка", () => {
    view("reminder");
    expect(document.querySelector(".bd-preview")?.textContent).toMatch(/Выберите месяц и число/);
    pick("День рождения, число", "5");
    pick("День рождения, месяц", "3");
    expect(document.querySelector(".bd-preview")?.textContent).toMatch(/Поздравим вас 5 марта/);
  });

  it("месяцы — переключатель: стрелки двигают выбор, у выбранного tabindex 0", () => {
    view("reminder");
    const radios = () => [...document.querySelectorAll<HTMLElement>('[role="radio"]')];
    expect(radios()).toHaveLength(12);
    pick("День рождения, месяц", "3");
    act(() => { radios()[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(radios()[3].getAttribute("aria-checked")).toBe("true");
    expect(radios()[3].tabIndex).toBe(0);
    expect(radios()[2].tabIndex).toBe(-1);
  });

  it("после «Сохранить» показывает «Запомнили» и закрывает окно сам", async () => {
    view("reminder");
    pick("День рождения, число", "5");
    pick("День рождения, месяц", "3");
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await waitFor(() => expect(document.querySelector(".bd-done")?.textContent).toMatch(/Запомнили/));
    expect(document.querySelector(".bd-done")?.textContent).toMatch(/5 марта/);
  });

  it("анкета новичка: инициалы в кружке и «Шаг 1 из 1»", () => {
    view("onboarding");
    expect(document.querySelector(".bd-avatar")?.textContent).toBe("СТ");
    expect(document.querySelector(".bd-step")?.textContent).toMatch(/Шаг 1 из 1/);
  });
});
