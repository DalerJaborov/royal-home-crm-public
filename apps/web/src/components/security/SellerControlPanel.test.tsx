// @vitest-environment jsdom
import { cleanup, fireEvent, render as mount, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { canViewInvestigations, isSellerControlRopRole, type SellerControlConfig } from "@royal-home/shared";
vi.mock("../../lib/api", () => ({ api: vi.fn() }));
vi.mock("../../hooks/useAgents", () => ({ useAgents: () => ({ data: [
  { id: "00000000-0000-4000-8000-000000000001", fullName: "Старый менеджер", role: "MANAGER", isActive: true },
  { id: "00000000-0000-4000-8000-000000000002", fullName: "РОП", role: "HEAD_OF_SALES", isActive: true },
  { id: "00000000-0000-4000-8000-000000000003", fullName: "Администратор", role: "ADMIN", isActive: true },
  { id: "00000000-0000-4000-8000-000000000004", fullName: "Директор", role: "DIRECTOR", isActive: true },
  { id: "00000000-0000-4000-8000-000000000005", fullName: "Агент", role: "AGENT", isActive: true },
  { id: "00000000-0000-4000-8000-000000000006", fullName: "Служба безопасности", role: "SECURITY", isActive: true },
] }) }));
import { SellerControlPanel } from "./SellerControlPanel";

function render(config: SellerControlConfig | null) {
  const client = new QueryClient();
  client.setQueryData(["seller-control-episodes"], { config, mode: "PREVIEW", episodes: [] });
  client.setQueryData(["seller-control-candidates"], { items: [] });
  return renderToStaticMarkup(<QueryClientProvider client={client}><SellerControlPanel /></QueryClientProvider>);
}

afterEach(cleanup);
const ROP_PICKER = /^Руководитель для автоматических задач по показам:/;

describe("seller control configuration editing", () => {
  it("allows ROP and legacy leadership roles, without widening the investigation role ceiling", () => {
    for (const role of ["HEAD_OF_SALES", "MANAGER", "ADMIN", "DIRECTOR"] as const) expect(isSellerControlRopRole(role)).toBe(true);
    for (const role of ["AGENT", "SECURITY"] as const) expect(isSellerControlRopRole(role)).toBe(false);
    expect(canViewInvestigations("HEAD_OF_SALES")).toBe(false);
    // Выбор из списка нового вида (RoyalPicker): варианты — радиокнопки в шторке.
    const client = new QueryClient();
    client.setQueryData(["seller-control-episodes"], { config: null, mode: "PREVIEW", episodes: [] });
    client.setQueryData(["seller-control-candidates"], { items: [] });
    mount(<QueryClientProvider client={client}><SellerControlPanel /></QueryClientProvider>);
    fireEvent.click(screen.getAllByRole("button", { name: ROP_PICKER })[0]);
    const names = screen.getAllByRole("radio").map((r) => r.textContent);
    expect(names).toEqual(expect.arrayContaining(["РОП", "Старый менеджер", "Администратор", "Директор"]));
    expect(names).not.toContain("Агент");
    expect(names).not.toContain("Служба безопасности");
  });

  it("loads saved deadlines, optional follow-up and responsible manager into their controls", () => {
    const html = render({ agentDueWorkingDays: 3, ropReceiptDueWorkingDays: 1, ropActionDueWorkingDays: 2,
      buyerCandidateFollowupWorkingDays: 4, defaultRopAgentId: "00000000-0000-4000-8000-000000000001" });
    for (const value of [1, 2, 3, 4]) expect(html).toMatch(new RegExp(`<input[^>]+value="${value}"`));
    expect(html).toMatch(/aria-label="Руководитель для автоматических задач по показам: Старый менеджер"/);
  });
  it("offers the approved starter values without claiming they are saved or starting control", () => {
    const html = render(null);
    expect(html).toContain("Стартовые сроки подготовлены, но не сохранены");
    expect(html).toContain("Эпизоды не запускаются");
    expect(html.match(/<input[^>]+value="2"/g)).toHaveLength(3);
    expect(html.match(/<input[^>]+value="1"/g)).toHaveLength(1);
    expect(html).toContain("задач по показам: Не выбран");
  });
  it("keeps optional settings deliberately absent in a saved configuration", () => {
    const html = render({ agentDueWorkingDays: 5, ropReceiptDueWorkingDays: 2, ropActionDueWorkingDays: 3 });
    expect(html.match(/<input[^>]+value=""/g)).toHaveLength(1);
    expect(html).toContain("задач по показам: Не выбран");
    expect(html).not.toContain("Стартовые сроки подготовлены, но не сохранены");
  });
});
