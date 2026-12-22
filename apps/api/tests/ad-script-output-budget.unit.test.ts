import { describe, expect, it, vi } from "vitest";

const calls: Array<Record<string, unknown>> = [];
let script = "Рудаки Тауэр. Звоните, расскажем подробнее.";
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGeminiTools: vi.fn(async (params: Record<string, unknown>) => { calls.push(params); return { calls: [{ name: "write_ad_script", args: { script } }] }; }),
}));
vi.mock("../src/ai/assistant/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant/runtime.js")>()),
  loadAssistantGeminiRuntime: vi.fn(async () => ({ keys: ["test-key"], model: "gemini-3.6-flash", fallbackModels: [], liteModel: "" })),
}));
vi.mock("../src/ai/assistant/attemptBudget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant/attemptBudget.js")>()),
  reserveAssistantGeminiAttempt: vi.fn(async () => true),
}));

import { AD_SCRIPT_MAX_OUTPUT_TOKENS, generateAdScript, generateTopicScript } from "../src/ai/assistant/adScript.js";
import { MAX_ASSISTANT_OUTPUT_TOKENS } from "../src/ai/assistant/moneyPolicy.js";

describe("рекламный текст: потолок ответа модели (прод 24.11: MAX_TOKENS три раза подряд)", () => {
  it("модели отдаётся достаточно токенов на мысли и текст, но не больше предела помощницы", async () => {
    expect(AD_SCRIPT_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(6_000);
    expect(AD_SCRIPT_MAX_OUTPUT_TOKENS).toBeLessThanOrEqual(MAX_ASSISTANT_OUTPUT_TOKENS);
    await generateAdScript({ facts: "Рудаки Тауэр, район Рудаки, звоните", wallet: { reserve: async () => {} }, maxChars: 1500 });
    expect(calls[0]?.maxTokens).toBe(AD_SCRIPT_MAX_OUTPUT_TOKENS);
  });
});

describe("написание слов в тексте для озвучки (22.12.2026)", () => {
  it("«миҷоз» модели уходит в озвучку как «мизоҷ»: и в рекламе, и в тексте на тему", async () => {
    script = "Миҷозони азиз, ба Рудаки Тауэр биёед ва хонаро бинед.";
    const wallet = { reserve: async () => {} };
    const ad = await generateAdScript({ facts: "Рудаки Тауэр, ноҳияи Рӯдакӣ, занг занед", wallet, maxChars: 1500 });
    const topic = await generateTopicScript({ request: "Табрикот барои мизоҷон бо забони тоҷикӣ, Рудаки Тауэр", wallet, maxChars: 1500 });
    for (const result of [ad, topic]) expect(result).toMatchObject({ status: "OK", script: "Мизоҷони азиз, ба Рудаки Тауэр биёед ва хонаро бинед." });
  });
});
