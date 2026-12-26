// @vitest-environment jsdom
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/apiError";

/** Директор снял блок входа (26.12.2026): форма обязана уметь спросить сервер снова, а не держать кнопку до старого срока. */
const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/api")>()), api }));
const { Login } = await import("../Login");

const block = () => new ApiError("Слишком много кодов", 503, { retryAt: new Date(Date.now() + 20 * 3_600_000).toISOString(), telegramAvailable: false });
const code = { pendingToken: "p1", channel: "sms", phoneHint: "…01", resendAfterSec: 60, telegramAvailable: false };
let answers: Array<() => unknown> = [];
const requests = () => api.mock.calls.filter(([path]) => path === "/auth/login/code").length;

beforeEach(() => {
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  api.mockReset();
  api.mockImplementation(async (path: string) => {
    if (path !== "/auth/login/code") return {};
    return answers.shift()!();
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function open() {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter><Login /></MemoryRouter></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText("Рабочий телефон"), { target: { value: "900000001" } });
  fireEvent.click(screen.getByRole("button", { name: "Получить код" }));
}
const recheck = () => screen.findByRole("button", { name: "Директор снял блок, проверить снова" });

describe("блок входа на экране", () => {
  it("шаг телефона: блок → «проверить снова» → код пришёл без перезагрузки; часы ожидания не отсчитываются секундами", async () => {
    answers = [() => { throw block(); }, () => { throw block(); }, () => code];
    open();
    fireEvent.click(await recheck());
    await waitFor(() => expect(requests()).toBe(2)); // блок ещё стоит — кнопка остаётся
    expect(screen.queryByText(/через \d+ с/)).toBeNull();
    await waitFor(() => expect(((screen.getByRole("button", { name: /проверить снова/ })) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(await recheck());
    await screen.findByRole("heading", { name: "Код подтверждения" });
    expect(requests()).toBe(3);
    expect(screen.queryByRole("button", { name: /проверить снова/ })).toBeNull();
  });

  it("шаг кода: блок на повторной отправке тоже перепроверяется", async () => {
    answers = [() => ({ ...code, resendAfterSec: -1 }), () => { throw block(); }, () => code];
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Отправить ещё раз" }));
    fireEvent.click(await recheck());
    await waitFor(() => expect(requests()).toBe(3));
    await waitFor(() => expect(screen.queryByRole("button", { name: /проверить снова/ })).toBeNull());
  });

  it("обычная пауза между кодами обхода не даёт", async () => {
    answers = [() => { throw new ApiError("Подождите", 429, { resendAfterSec: 40 }); }];
    open();
    await screen.findByText(/через \d+ с/);
    expect(screen.queryByRole("button", { name: /проверить снова/ })).toBeNull();
    expect((screen.getByRole("button", { name: "Получить код" }) as HTMLButtonElement).disabled).toBe(true);
    expect(requests()).toBe(1);
  });
});
