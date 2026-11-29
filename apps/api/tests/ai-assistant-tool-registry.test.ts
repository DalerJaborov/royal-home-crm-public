import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_IDS, type PermissionId } from "@royal-home/shared";

/**
 * СОГЛАСОВАННОСТЬ РЕЕСТРА ИНСТРУМЕНТОВ ПОМОЩНИКА (сборка П3, 31.10.2026).
 *
 * Четыре группы (read, owner, prop, show) писали свои плагины параллельно, и
 * каждая в одиночку была зелёной. Здесь — то, что видно только на СВЕДЁННОМ
 * реестре: одно имя у модели на один инструмент (встроенные + плагины), у
 * записи исполнитель под тем же именем, описание и схема, которые Gemini
 * примет, запись не объявляется без карточки подтверждения и не объявляется в
 * Telegram, если исполнитель пускает только CRM (step-up там не ввести).
 * Проверяется на НАСТОЯЩЕМ `pluginDeclarations`, а не на копии фильтра.
 */

await import("../src/ai/assistant/tools/index.js");
const { listAssistantToolPlugins } = await import("../src/ai/assistant/tools/index.js");
const { BUILTIN_ASSISTANT_TOOL_NAMES, pluginDeclarations } = await import("../src/ai/assistant.js");
const { getAssistantActionExecutor } = await import("../src/lib/assistantActions.js");
const { actorFromAccess } = await import("../src/ai/assistant/actor.js");

// set_group_quiet объявляется только при прямом обращении в общей группе (actor.groupChat) — проверка ниже отдельно.
// set_team_group (роли Шабнам) — то же: только директор/администратор прямым обращением в группе.
const GROUP_ONLY = new Set(["set_group_quiet", "set_team_group"]);
const allPlugins = listAssistantToolPlugins();
const plugins = allPlugins.filter((p) => !GROUP_ONLY.has(p.name));
const writePlugins = plugins.filter((p) => p.level !== "A");
/** Все права директора; feature flags проверяются отдельно от прав и каналов. */
const fullActor = actorFromAccess("registry-test-director", {
  role: "DIRECTOR",
  permissions: new Set<PermissionId>(PERMISSION_IDS),
}, "crm-private");

type Schema = Record<string, unknown>;

/** Пустая схема объекта (без свойств) где угодно в дереве — Gemini отвечает 400. */
function emptyObjectSchemas(schema: unknown, path = "parameters"): string[] {
  if (!schema || typeof schema !== "object") return [];
  const node = schema as Schema;
  const found: string[] = [];
  if (node.type === "object") {
    const props = node.properties as Schema | undefined;
    if (!props || Object.keys(props).length === 0) found.push(path);
    for (const [key, child] of Object.entries(props ?? {})) found.push(...emptyObjectSchemas(child, `${path}.${key}`));
    const required = (node.required as string[] | undefined) ?? [];
    for (const name of required) if (!props || !(name in props)) found.push(`${path}.required:${name}`);
  }
  if (node.type === "array") found.push(...emptyObjectSchemas(node.items, `${path}[]`));
  return found;
}

describe("реестр инструментов помощника", () => {
  beforeEach(() => vi.stubEnv("ASSISTANT_KNOWLEDGE_SEMANTIC_INDEX_ENABLED", "false"));
  afterEach(() => vi.unstubAllEnvs());

  it("в сводном реестре есть инструменты всех четырёх групп", () => {
    const names = plugins.map((p) => p.name);
    for (const name of [
      "find_clients",
      "find_property",
      "get_client_card",
      "get_client_last_call",
      "get_property_card",
      "get_property_work_status",
      "list_my_tasks",
      "change_client_agent",
      "delete_client",
      "restore_client",
      "transfer_property",
      "change_property_price",
      "change_property_status",
      "complete_property_editing",
      "request_property_change",
      "send_to_remake",
      // Озвучка словами (18.11.2026, tools/narrationTools.ts).
      "narration_status",
      "send_narration_audio",
      "request_narration",
      "approve_narration",
      "book_showing",
      "reschedule_showing",
      "cancel_showing",
      "add_client_note",
      "index_company_knowledge",
      // «Мозг компании» (17.11.2026, tools/brainReadTools.ts).
      "get_day_snapshot",
      "get_unworked",
      "get_my_day",
      "get_missed_calls",
      "get_team_load",
      "get_stuck_work",
      "get_construction_registry",
      // Разбор клиентской базы и сообщение коллеге (17.11.2026).
      "get_client_base_overview",
      "send_staff_message",
      // «Режим директора» (17.11.2026, tools/directorTools.ts).
      "list_pending_requests",
      "decide_request",
      "get_error_log",
      "resolve_error",
      "get_system_health",
      "list_switches",
      "set_switch",
    ]) {
      expect(names).toContain(name);
    }
  });

  it("имена уникальны среди встроенных и плагинов; snake_case латиницей", () => {
    const all = [...BUILTIN_ASSISTANT_TOOL_NAMES, ...plugins.map((p) => p.name)];
    const dupes = all.filter((name, i) => all.indexOf(name) !== i);
    expect(dupes).toEqual([]);
    for (const name of all) expect(name).toMatch(/^[a-z][a-z0-9_]{1,63}$/);
  });

  it("последний звонок объявляется только в личных режимах", () => {
    expect(pluginDeclarations(fullActor, false, "crm").some(d => d.name === "get_client_last_call")).toBe(true);
    expect(pluginDeclarations({ ...fullActor, surface: "telegram-private" }, false, "telegram")
      .some(d => d.name === "get_client_last_call")).toBe(true);
    expect(pluginDeclarations({ ...fullActor, surface: "telegram-group" }, false, "telegram")
      .some(d => d.name === "get_client_last_call")).toBe(false);
  });

  it("у каждого плагина записи исполнитель под тем же именем и он зарегистрирован в брокере", () => {
    expect(writePlugins.length).toBeGreaterThan(0);
    for (const plugin of writePlugins) {
      expect(plugin.executor.tool, plugin.name).toBe(plugin.name);
      expect(getAssistantActionExecutor(plugin.name), plugin.name).toBe(plugin.executor);
    }
  });

  it("описание не пустое; схема параметров без пустых объектов, required — из свойств", () => {
    for (const plugin of plugins) {
      expect(plugin.description.trim().length, plugin.name).toBeGreaterThan(20);
      expect(plugin.statusPhrase.trim().length, plugin.name).toBeGreaterThan(0);
      if (plugin.parameters !== undefined) {
        expect(plugin.parameters.type, plugin.name).toBe("object");
        expect(emptyObjectSchemas(plugin.parameters), plugin.name).toEqual([]);
      }
    }
  });

  it.each([false, true])("без confirmUi модели объявляется только чтение — в обоих каналах; index flag=%s", (indexEnabled) => {
    vi.stubEnv("ASSISTANT_KNOWLEDGE_SEMANTIC_INDEX_ENABLED", String(indexEnabled));
    const readNames = plugins.filter((p) => p.level === "A").map((p) => p.name).sort();
    for (const channel of ["crm", "telegram"] as const) {
      const declared = pluginDeclarations(fullActor, false, channel).map((d) => d.name).sort();
      expect(declared).toEqual(readNames);
    }
    // По умолчанию (без явного канала) — тоже.
    expect(pluginDeclarations(fullActor, false).map((d) => d.name).sort()).toEqual(readNames);
  });

  it.each([false, true])("с confirmUi объявлены все применимые инструменты; index flag=%s", (indexEnabled) => {
    vi.stubEnv("ASSISTANT_KNOWLEDGE_SEMANTIC_INDEX_ENABLED", String(indexEnabled));
    const applicable = plugins.filter((p) => indexEnabled || p.name !== "index_company_knowledge");
    const crm = pluginDeclarations(fullActor, true, "crm").map((d) => d.name);
    // При включённом флаге сверяем ВЕСЬ реестр, без фильтра по allowed.
    expect(crm.sort()).toEqual(applicable.map((p) => p.name).sort());

    const telegram = new Set(pluginDeclarations(fullActor, true, "telegram").map((d) => d.name));
    for (const plugin of writePlugins) {
      const allowsTelegram = (plugin.executor.channels ?? ["crm"]).includes("telegram");
      expect(telegram.has(plugin.name), `${plugin.name} (каналы: ${plugin.executor.channels ?? "только crm"})`).toBe(
        allowsTelegram && (indexEnabled || plugin.name !== "index_company_knowledge"),
      );
    }
    // Передача клиента в Telegram — только личка (решение владельца 10.11.2026): объявлена, а
    // в группе её закрывает privateTelegram брокера (tests/assistant-change-client-agent.test.ts).
    expect(telegram.has("change_client_agent")).toBe(true);
  });

  it.each([false, true])("объявление модели совпадает с плагином: имя, описание, схема; index flag=%s", (indexEnabled) => {
    vi.stubEnv("ASSISTANT_KNOWLEDGE_SEMANTIC_INDEX_ENABLED", String(indexEnabled));
    const declared = new Map(pluginDeclarations(fullActor, true, "crm").map((d) => [d.name, d]));
    for (const plugin of plugins) {
      if (plugin.name === "index_company_knowledge" && !indexEnabled) {
        expect(declared.has(plugin.name)).toBe(false);
        continue;
      }
      const d = declared.get(plugin.name)!;
      expect(d, plugin.name).toBeDefined();
      expect(d.description).toBe(plugin.description);
      if (plugin.parameters) expect(d.parameters).toEqual(plugin.parameters);
      else expect("parameters" in d).toBe(false);
    }
  });

  it("set_group_quiet — только прямое обращение в общей группе, описание как у плагина", () => {
    const plugin = allPlugins.find((p) => p.name === "set_group_quiet")!;
    expect(plugin).toBeDefined();
    const group = { ...fullActor, surface: "telegram-group" as const, groupChat: { chatId: "-100test", registeredAt: 0 } };
    const declared = pluginDeclarations(group, false, "telegram").find((d) => d.name === "set_group_quiet");
    expect(declared?.description).toBe(plugin.description);
    expect(pluginDeclarations(fullActor, true, "crm").some((d) => d.name === "set_group_quiet")).toBe(false);
    expect(pluginDeclarations({ ...fullActor, surface: "telegram-group" }, true, "telegram").some((d) => d.name === "set_group_quiet")).toBe(false);
  });
});
