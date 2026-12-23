import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * ОТКАЗ GOOGLE (402/403) — СОТРУДНИКУ НЕ «ПРОВЕРЬТЕ КЛЮЧ» (охота за ошибками 22.12.2026).
 *
 * Во время отказа карты Google восемь сотрудников за день прочитали «проверьте ключ Gemini в
 * Настройках»: чинить им нечего, а правки цен так и не сделались. Теперь сотруднику: «сейчас не
 * могу ответить, руководитель уже знает» (+ «цену можно поменять в карточке объекта», если речь о
 * цене), руководству — пуш раз в сутки (ключ дня в журнале), про ключ — только администратору.
 */
vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: async () => ({
    keys: ["fake-gemini-key"],
    model: "gemini-3.6-flash",
    fallbackModels: [],
    transcribeModels: [],
    imageModel: "unused",
    liteModel: "",
    explicitCaching: false,
  }),
}));
const logSystemError = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: (...args: unknown[]) => logSystemError(...args),
}));

const {
  runAssistantDetailed, assistantErrorMessage, ASSISTANT_ERROR_MESSAGES, ASSISTANT_ERROR_MESSAGES_TG, ASSISTANT_ADMIN_ERROR_MESSAGES,
} = await import("../src/ai/assistant.js");
const { resetAssistantRuntimeCache } = await import("../src/ai/assistant/runtime.js");

const actor = {
  id: "provider-refusal-test-actor",
  role: "AGENT",
  canViewAllClients: false,
  canViewPhone: false,
  canViewReports: false,
  canViewFinance: false,
  canViewAllDeals: false,
};
const KEY_WORDS = /(?<!\p{L})(?:ключ|калид|модел)|Gemini|Настройк|Танзимот/iu;
const ru = (content: string) => [{ role: "user", content }];

afterEach(() => {
  vi.unstubAllGlobals();
  logSystemError.mockClear();
});

describe("текст отказа поставщика", () => {
  it("сотруднику ни один отказ не отправляет его в Настройки и к ключу (класс)", () => {
    for (const [code, text] of [...Object.entries(ASSISTANT_ERROR_MESSAGES), ...Object.entries(ASSISTANT_ERROR_MESSAGES_TG)]) {
      expect(text, code).not.toMatch(KEY_WORDS);
    }
    for (const table of [ASSISTANT_ERROR_MESSAGES, ASSISTANT_ERROR_MESSAGES_TG]) {
      for (const code of ["no_key", "provider_rejected"] as const) expect(table[code], code).not.toMatch(/ — |лутфан/iu);
    }
    expect(assistantErrorMessage("provider_rejected", ru("Сводка за неделю"))).toBe(ASSISTANT_ERROR_MESSAGES.provider_rejected);
    expect(ASSISTANT_ERROR_MESSAGES.provider_rejected).toContain("Руководитель уже знает");
    expect(assistantErrorMessage("no_key", ru("Нарх чанд аст? Объекти ман"))).toContain("Роҳбар аллакай медонад");
  });

  it("про ключ и оплату — только администратору", () => {
    const admin = assistantErrorMessage("provider_rejected", ru("Сводка"), { settingsAdmin: true });
    expect(admin).toBe(ASSISTANT_ADMIN_ERROR_MESSAGES.provider_rejected?.ru);
    expect(admin).toMatch(/Настройки/);
    // Остальные отказы администратору — общим текстом: «перегружен» ключом не лечится.
    expect(assistantErrorMessage("provider_unavailable", ru("Сводка"), { settingsAdmin: true })).toBe(ASSISTANT_ERROR_MESSAGES.provider_unavailable);
  });

  it("подсказка про карточку объекта — только когда просили про цену", () => {
    const hint = /карточке объекта/;
    expect(assistantErrorMessage("provider_rejected", ru("Поменяй цену ОБ-000120 на 520000"))).toMatch(hint);
    expect(assistantErrorMessage("provider_rejected", ru("нархи ОБ-120-ро 520000 кун"))).toMatch(/корти объект/);
    expect(assistantErrorMessage("provider_rejected", ru("Покажи мои задачи"))).not.toMatch(hint);
    expect(assistantErrorMessage("provider_rejected", ru("Как оценка звонка?"))).not.toMatch(hint);
    // Справка, приклеенная к реплике, не решает: решают слова человека.
    expect(assistantErrorMessage("provider_rejected", ru("[цена объекта 100] Покажи задачи"), { ownRequest: "Покажи задачи" })).not.toMatch(hint);
    expect(assistantErrorMessage("provider_unavailable", ru("Поменяй цену ОБ-120"))).not.toMatch(hint);
  });
});

describe("403 от Google на настоящем ходе", () => {
  it("код provider_rejected и запись в журнал с ключом дня — пуш руководству каждый день, а не раз в истории", async () => {
    resetAssistantRuntimeCache();
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => String(url).endsWith(":countTokens")
      ? new Response(JSON.stringify({ totalTokens: 1000 }))
      : new Response("PERMISSION_DENIED: billing account disabled", { status: 403 })));

    const outcome = await runAssistantDetailed(ru("Поменяй цену ОБ-000120"), actor);

    expect(outcome).toEqual({ ok: false, code: "provider_rejected", retryable: false });
    const call = logSystemError.mock.calls.find((c) => String(c[1]).startsWith("Ассистент CRM не ответил (provider_rejected"));
    expect(call?.[1]).toContain("HTTP 403");
    expect((call?.[2] as { dedupKey?: string } | undefined)?.dedupKey).toMatch(/^assistant-provider_rejected:\d{4}-\d{2}-\d{2}$/);
  });
});
