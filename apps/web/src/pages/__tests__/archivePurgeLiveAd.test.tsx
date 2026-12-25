// @vitest-environment jsdom
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/apiError";

/** «Удалить навсегда», когда ролик ещё в рекламе, а Meta не отвечает (25.12.2026): выход есть только у директора. */

const api = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ role: "DIRECTOR" }));
vi.mock("../../lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../lib/api")>()), api }));
vi.mock("../../store/auth", () => {
  const state = () => ({ agent: { id: "a1", role: auth.role }, hasSession: true });
  return { useAuthStore: Object.assign((pick: (s: unknown) => unknown) => pick(state()), { getState: state, subscribe: () => () => {} }) };
});
vi.mock("../../lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/permissions")>()),
  useCan: () => () => true,
}));
vi.mock("../../components/PropertyChangeRequestsInbox", () => ({ PropertyChangeRequestsInbox: () => null }));

const { Archive } = await import("../Archive");

const calls = () => api.mock.calls.map(([path, options]) => `${options?.method ?? "GET"} ${path}`).filter((c) => !c.startsWith("GET"));
let stopped = false;
let code = "REEL_AD_LIVE";
let stillOn = false;

beforeEach(() => {
  vi.stubGlobal("scrollTo", () => {});
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  stopped = false;
  code = "REEL_AD_LIVE";
  stillOn = false;
  auth.role = "DIRECTOR";
  api.mockReset();
  api.mockImplementation(async (path: string, options?: { method?: string }) => {
    if (options?.method === "POST") {
      if (stillOn) throw new ApiError("Объявление ещё идёт, остановите его в Ads Manager", 409, { code });
      stopped = true;
      return { ok: true };
    }
    if (options?.method === "DELETE") {
      if (stopped) return undefined;
      throw new ApiError("Meta не отвечает, попробуйте позже.", 409, { code });
    }
    if (path.startsWith("/properties/trash")) {
      return { items: [{ id: "p1", shortId: 7, title: "Объект из Корзины", deletedAt: "2026-12-20T07:00:00.000Z", photos: [], price: 1, currency: "USD", type: "APARTMENT", status: "WITHDRAWN" }], total: 1, page: 1, pageSize: 20 };
    }
    return path.includes("?") || path.startsWith("/audit") ? { items: [], total: 0, page: 1, pageSize: 20 } : [];
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function purge() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={["/archive"]}><Archive /></MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole("button", { name: "Стереть навсегда" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Удалить навсегда" }).at(-1)!);
}

describe("удалить навсегда при идущей рекламе", () => {
  it("директор: сначала отметка, потом подтверждение и удаление", async () => {
    await purge();
    const button = await screen.findByRole("button", { name: "Я остановил рекламу в Ads Manager" });
    fireEvent.click(button);
    expect(calls()).toEqual(["DELETE /properties/p1/permanent"]);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Я остановил рекламу в Ads Manager" }));
    await waitFor(() =>
      expect(calls()).toEqual(["DELETE /properties/p1/permanent", "POST /properties/p1/reel-ad-stopped", "DELETE /properties/p1/permanent"])
    );
  });

  it("Meta ответила «ещё идёт» → окно остаётся с этим текстом, отметка снята, удаления нет", async () => {
    stillOn = true;
    await purge();
    await screen.findByRole("button", { name: "Я остановил рекламу в Ads Manager" });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Я остановил рекламу в Ads Manager" }));
    expect(await screen.findByText(/Объявление ещё идёт, остановите его/)).toBeTruthy();
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect(calls().filter((c) => c.startsWith("DELETE"))).toHaveLength(1);
  });

  it("идёт проверка рекламы → отказ без кнопки «я остановил», даже у директора", async () => {
    code = "REEL_AD_BUSY";
    await purge();
    await screen.findByText(/Meta не отвечает, попробуйте позже/);
    expect(screen.queryByRole("button", { name: "Я остановил рекламу в Ads Manager" })).toBeNull();
  });

  it("не директор: только понятный отказ, без кнопки", async () => {
    auth.role = "HEAD_OF_SALES";
    await purge();
    expect(await screen.findByText(/Meta не отвечает, попробуйте позже/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Я остановил рекламу в Ads Manager" })).toBeNull();
  });
});
