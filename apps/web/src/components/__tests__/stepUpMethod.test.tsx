// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/apiError";

/** Не узнали, чем подтверждать (26.12.2026): СМС наугад не шлём, показываем «Повторить». */
const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/api")>()), api }));
const { StepUpDialog } = await import("../StepUpDialog");
const { StepUpGate } = await import("../StepUpGate");

let fail = true;
let method: "totp" | "code" = "totp";
const sent = () => api.mock.calls.filter(([path]) => path === "/auth/step-up/send-code").length;

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  fail = true;
  method = "totp";
  api.mockReset();
  api.mockImplementation(async (path: string) => {
    if (path === "/auth/step-up" && fail) throw new ApiError("Сервис перезапускается", 503, {});
    if (path === "/auth/step-up") return { elevated: false, method, expiresAt: null, settingsMaintenanceUntil: null };
    return { channel: "sms", phoneHint: "…01", resendAfterSec: 60, telegramAvailable: false };
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe.each([
  ["окно подтверждения", () => <StepUpDialog description="Проверка" onConfirmed={() => {}} onCancel={() => {}} />],
  ["замок настроек", () => <StepUpGate><p>настройки</p></StepUpGate>],
])("%s", (_name, screenOf) => {
  it("сбой вопроса — СМС не уходит; после «Повторить» просит код из приложения", async () => {
    render(screenOf());
    const again = await screen.findByRole("button", { name: "Повторить" });
    expect(sent()).toBe(0);
    expect(screen.queryByPlaceholderText("000000")).toBeNull();
    fail = false;
    fireEvent.click(again);
    await screen.findByText(/^(Код подтверждения|Код из приложения)$/);
    expect(sent()).toBe(0);
  });

  it("сервер ответил «код» — СМС уходит как раньше", async () => {
    fail = false;
    method = "code";
    render(screenOf());
    await waitFor(() => expect(sent()).toBe(1));
  });
});
