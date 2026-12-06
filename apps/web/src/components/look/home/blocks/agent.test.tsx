// @vitest-environment jsdom
import type { ReactElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

/** «Позвонить сейчас»: клиент из «первого звонка» и «назначил руководитель» — одной строкой (ревью #326). */
const day = vi.hoisted(() => ({ tasks: [] as unknown[], pending: 0, calls: true }));
vi.mock("../../../../hooks/useClients", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../hooks/useClients")>(),
  useClients: () => ({ data: { items: [], total: day.pending }, isError: false, isPending: false }),
}));
vi.mock("../../../../hooks/useDashboard", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../../hooks/useDashboard")>(),
  useDashboardSummary: () => ({
    data: {
      tasksToday: day.tasks,
      firstCallDue: !day.calls ? [] : [{ id: "c1", shortId: 11, fullName: "Фарход Каримов", phone: "x", dueAt: new Date(Date.now() + 3_600_000).toISOString() }],
      assignedBySupervisor: !day.calls ? [] : [
        { id: "c1", shortId: 11, fullName: "Фарход Каримов", phone: "x", assignedAt: new Date().toISOString(), byName: "РОП" },
        { id: "c2", shortId: 12, fullName: "Мадина Рахимова", phone: "x", assignedAt: new Date().toISOString(), byName: "РОП" },
      ],
    },
    isPending: false, isError: false, refetch: vi.fn(),
  }),
}));

import { AgentFirstCalls, AgentFollowUps, AgentTiles } from "./agent";

afterEach(() => { cleanup(); day.tasks = []; day.pending = 0; day.calls = true; });
const wrap = (node: ReactElement) => <QueryClientProvider client={new QueryClient()}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>;

describe("«Позвонить сейчас»", () => {
  it("клиент, назначенный руководителем и ждущий первого звонка, стоит один раз — строкой срока", () => {
    render(wrap(<AgentFirstCalls />));
    expect(screen.getAllByText("Фарход Каримов")).toHaveLength(1);
    expect(screen.getByText(/первый звонок до/)).toBeTruthy();
    expect(screen.getByText("Мадина Рахимова")).toBeTruthy();
  });

  it("в строке срока — трубка «Позвонить» рядом со ссылкой, не внутри неё (пачка D1)", () => {
    const { container } = render(wrap(<AgentFirstCalls />));
    const button = screen.getByRole("button", { name: "Позвонить: Фарход Каримов" });
    expect(button.closest("a")).toBeNull();
    expect(button.closest(".ry-agent-call-row")?.querySelector("a[href='/clients/11']")).toBeTruthy();
    expect(container.textContent).not.toContain("срок первого звонка прошёл");
  });

  it("у строки «назначил руководитель» тоже своя трубка (ревью PR 331)", () => {
    render(wrap(<AgentFirstCalls />));
    const button = screen.getByRole("button", { name: "Позвонить: Мадина Рахимова" });
    expect(button.closest("a")).toBeNull();
    expect(button.closest(".ry-agent-call-row")?.querySelector("a[href='/clients/12']")).toBeTruthy();
  });
});

const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const task = (id: string, type: string, shortId: number, name: string, over: Record<string, unknown> = {}) => ({
  id, type, nextAction: "Позвонить", nextActionDate: at(1), completedAt: null, declinedAt: null,
  client: { id: `c-${shortId}`, shortId, fullName: name, phone: "x" }, ...over,
});

describe("«На сегодня всё спокойно» (волна D, 06.12.2026)", () => {
  it("три нуля и нет срочных звонков — одна спокойная строка, а не три серые плитки", () => {
    day.calls = false;
    const { container } = render(wrap(<AgentTiles />));
    expect(screen.getByText("На сегодня всё спокойно")).toBeTruthy();
    expect(container.querySelector(".ry-strip-tiles")).toBeNull();
  });
  it("три нуля, но есть первый звонок или «назначил руководитель» — не «спокойно», плитки остаются", () => {
    const { container } = render(wrap(<AgentTiles />));
    expect(screen.queryByText("На сегодня всё спокойно")).toBeNull();
    expect(container.querySelector(".ry-strip-tiles")).toBeTruthy();
  });
  it("есть хотя бы одно дело — плитки как раньше", () => {
    day.tasks = [task("t1", "CALL", 1, "Фарход")];
    const { container } = render(wrap(<AgentTiles />));
    expect(screen.queryByText("На сегодня всё спокойно")).toBeNull();
    expect(container.querySelector(".ry-strip-tiles")).toBeTruthy();
  });
  it("есть новая заявка — плитки как раньше", () => {
    day.pending = 2;
    render(wrap(<AgentTiles />));
    expect(screen.queryByText("На сегодня всё спокойно")).toBeNull();
  });
});

describe("«Мои клиенты на сегодня» (волна D)", () => {
  it("клиенты с шагом на сегодня, без показов, один клиент — одна строка, у строки своя трубка", () => {
    day.tasks = [
      task("t1", "CALL", 21, "Мадина Рахимова"),
      task("t2", "CALL", 21, "Мадина Рахимова", { nextActionDate: at(2) }),
      task("t3", "SHOWING", 22, "Шерали Назаров"),
      task("t4", "CALL", 23, "Закрытая задача", { completedAt: at(-1) }),
    ];
    const { container } = render(wrap(<AgentFollowUps />));
    expect(screen.getAllByText("Мадина Рахимова")).toHaveLength(1);
    expect(screen.queryByText("Шерали Назаров")).toBeNull();
    expect(screen.queryByText("Закрытая задача")).toBeNull();
    const button = screen.getByRole("button", { name: "Позвонить: Мадина Рахимова" });
    expect(button.closest("a")).toBeNull();
    expect(container.querySelector("a[href='/clients/21']")).toBeTruthy();
  });
  it("не больше шести строк; пусто — блока нет", () => {
    day.tasks = Array.from({ length: 9 }, (_, i) => task(`t${i}`, "CALL", 100 + i, `Клиент ${i}`));
    const { container, unmount } = render(wrap(<AgentFollowUps />));
    expect(container.querySelectorAll(".ry-agent-call-row")).toHaveLength(6);
    unmount();
    day.tasks = [];
    const empty = render(wrap(<AgentFollowUps />));
    expect(empty.container.textContent).toBe("");
  });
});
