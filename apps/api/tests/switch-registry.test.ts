import { describe, expect, it } from "vitest";

/** Все рубильники Настроек для Шабнам (29.11.2026): реестр из схемы, классы, поиск по смыслу. */

const reg = await import("../src/lib/switchRegistry.js");
const { switchRegistryTools, SWITCH_REGISTRY_TOOL_NAMES } = await import("../src/ai/assistant/tools/switchRegistryTools.js");
const { groupHiddenToolsForTests } = await import("../src/telegram/assistantBot.js");
const { ADMIN_TOOL_NAMES } = await import("../src/lib/assistantAdminGuard.js");

describe("реестр рубильников", () => {
  it("берёт каждое булево поле Settings (их больше сотни)", () => {
    const all = reg.switchRegistry();
    expect(all.length).toBeGreaterThan(100);
    expect(new Set(all.map((s) => s.key)).size).toBe(all.length);
  });

  it("общий рубильник Шабнам, вход и расследования — только в CRM", () => {
    expect(reg.switchTier("directorShabnamAdminEnabled")).toBe("blocked");
    expect(reg.switchTier("assistantStaffTotpEnabled")).toBe("blocked");
    expect(reg.switchTier("securityAutomationEnabled")).toBe("blocked");
  });

  it("клиентское — опасное, внутреннее — обычное", () => {
    expect(reg.switchTier("botRepliesAfterLeadEnabled")).toBe("dangerous");
    const white = reg.switchRegistry().find((s) => s.key === "notifyTrashAnomalyEnabled");
    expect(white?.tier).toBe("safe");
  });

  it("поиск по смыслу находит рубильник по русским словам", () => {
    const found = reg.searchSwitches("выключи ответы бота после заявки");
    expect(found.map((s) => s.key)).toContain("botRepliesAfterLeadEnabled");
  });

  it("заблокированный не переключается даже прямым вызовом", async () => {
    const out = await reg.setRegistrySwitch({ key: "directorShabnamAdminEnabled", on: false, actor: { id: "x", name: "x" } });
    expect(out.ok).toBe(false);
  });
});

describe("инструменты", () => {
  it("скрыты в группе Telegram, запись — в админ-классе", () => {
    const hidden = groupHiddenToolsForTests();
    for (const name of SWITCH_REGISTRY_TOOL_NAMES) expect(hidden.has(name)).toBe(true);
    expect(switchRegistryTools.map((t) => t.name)).toEqual([...SWITCH_REGISTRY_TOOL_NAMES]);
    expect(ADMIN_TOOL_NAMES).toContain("set_switch_by_meaning");
  });
});
