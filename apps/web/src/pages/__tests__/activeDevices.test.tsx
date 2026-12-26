// @vitest-environment jsdom
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/apiError";

/** Активные устройства (26.12.2026): пока неизвестно, какое из них текущее, «Выйти» нет ни у одного; срок называет сервер. */
const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/api")>()), api }));
const { ActiveSessionsSection } = await import("../Profile");

const row = (id: string, device: string) => ({ id, device, ip: null, createdAt: "2026-12-20T07:00:00.000Z", lastSeenAt: "2026-12-26T07:00:00.000Z" });
const list = (extra: object) => ({ maxDevices: 3, inactivityDays: 90, sessions: [row("s1", "Рабочий компьютер"), row("s2", "Старый телефон")], ...extra });
let answer: () => unknown = () => list({});

beforeEach(() => {
  api.mockReset();
  api.mockImplementation(async (path: string) => {
    if (path === "/me/sessions") return answer();
    throw new ApiError("Сервис перезапускается", 503, {}); // прежний второй запрос /auth/session: упал
  });
});
afterEach(cleanup);
const open = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ActiveSessionsSection /></QueryClientProvider>);

describe("активные устройства", () => {
  it("текущее отмечено и без кнопки, у чужого «Выйти» есть, срок — серверный", async () => {
    answer = () => list({ currentSessionId: "s1" });
    open();
    await screen.findByText("Вы сейчас здесь");
    expect(screen.getAllByRole("button", { name: "Выйти" })).toHaveLength(1);
    expect(screen.getByText(/не пользовались 90 дней подряд/)).toBeTruthy();
  });

  it("текущее неизвестно — ни одной кнопки «Выйти»", async () => {
    answer = () => list({ currentSessionId: null });
    open();
    await screen.findByText("Старый телефон");
    expect(screen.queryByRole("button", { name: "Выйти" })).toBeNull();
    expect(screen.getByRole("button", { name: "Проверить снова" })).toBeTruthy();
  });

  it("список не загрузился — это ошибка с повтором, а не «нет устройств»", async () => {
    answer = () => { throw new ApiError("Сервис перезапускается", 503, {}); };
    open();
    const again = await screen.findByRole("button", { name: "Повторить" });
    expect(screen.queryByText("Нет активных устройств.")).toBeNull();
    answer = () => list({ currentSessionId: "s1" });
    fireEvent.click(again);
    await screen.findByText("Вы сейчас здесь");
  });
});
