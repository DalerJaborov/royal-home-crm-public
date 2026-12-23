import { describe, expect, it } from "vitest";

/**
 * ОБЩАЯ ГРУППА TELEGRAM — СПИСОК РАЗРЕШЁННОГО (охота за ошибками 22.12.2026).
 *
 * Было: список запретов. Всё новое открывалось в группе само, и list_my_tasks назвал личные задачи
 * сотрудника при всех; разборы звонков, баллы и рейтинги тоже были открыты. Теперь в группе только
 * то, что стоит в GROUP_TOOLS (telegram/assistantBot.ts). Сторож: каждый инструмент помощника отнесён
 * к группе или к личке, и незнакомый инструмент в группе закрыт сам.
 */
const { listAssistantToolPlugins, registerAssistantToolPlugin } = await import("../src/ai/assistant/tools/index.js");
const { ASSISTANT_CORE_TOOL_NAMES, pluginDeclarations } = await import("../src/ai/assistant.js");
const { assistantActorFor, groupHiddenToolsForTests, groupToolListsForTests } = await import("../src/telegram/assistantBot.js");

const allTools = () => [...ASSISTANT_CORE_TOOL_NAMES, ...listAssistantToolPlugins().map((p) => p.name)];
const access = { role: "DIRECTOR" as const, permissions: new Set<never>() };

describe("инструменты в общей группе — список разрешённого", () => {
  it("каждый инструмент отнесён ровно к одному списку: группе или личке; лишних имён в списках нет", () => {
    const { group, privateOnly } = groupToolListsForTests();
    const known = new Set(allTools());
    expect(allTools().filter((name) => !group.has(name) && !privateOnly.has(name)), "добавьте инструмент в GROUP_TOOLS или GROUP_PRIVATE_TOOLS").toEqual([]);
    expect([...group].filter((name) => privateOnly.has(name)), "имя сразу в двух списках").toEqual([]);
    expect([...group].filter((name) => !known.has(name)), "в GROUP_TOOLS имя, которого нет в реестре").toEqual([]);
  });

  it("личное сотрудника закрыто в группе, а то, чем в группе пользуются, открыто", () => {
    const hidden = groupHiddenToolsForTests();
    for (const name of ["list_my_tasks", "find_open_tasks", "get_call_coaching", "get_score_events", "get_upcoming_showings", "complete_task", "answer_showing_question"]) {
      expect(hidden.has(name), name).toBe(true);
    }
    // Пользовались в группе за 30 дней до 22.12.2026.
    for (const name of ["find_clients", "find_properties_by_place", "shabnam_subscription", "search_company_knowledge", "get_property_work_status",
      "send_lesson", "find_lessons", "find_property", "send_all_lessons", "change_property_price", "search_properties"]) {
      expect(hidden.has(name), name).toBe(false);
    }
  });

  it("новый инструмент без решения в группе закрыт сам: не объявляется модели", () => {
    const unregister = registerAssistantToolPlugin({
      name: "zz_group_allowlist_probe", level: "A", description: "проба", statusPhrase: "…", run: async () => ({}),
    });
    try {
      expect(groupHiddenToolsForTests().has("zz_group_allowlist_probe")).toBe(true);
      const group = assistantActorFor("probe-agent", access, "group");
      const declared = pluginDeclarations(group, true, "telegram").map((d) => d.name);
      expect(declared).not.toContain("zz_group_allowlist_probe");
      expect(declared).not.toContain("list_my_tasks");
      expect(declared).toContain("find_property");
      const privateActor = assistantActorFor("probe-agent", access, "private");
      expect(pluginDeclarations(privateActor, true, "telegram").map((d) => d.name)).toContain("zz_group_allowlist_probe");
    } finally {
      unregister();
    }
  });
});
