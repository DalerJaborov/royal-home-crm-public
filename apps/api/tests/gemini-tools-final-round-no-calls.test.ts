import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * ПОСЛЕДНИЙ РАУНД ХОДА — ЗАПРЕТ ВЫЗОВОВ НА ПРОВОДЕ (прод 16.12.2026, `round_limit`).
 *
 * Ядро (ai/customerAgentCore.ts) говорило модели «это последний раунд» только подсказкой serverTurnBudget.finalRound, а
 * инструменты передавались по-прежнему: модель звала инструмент и в последнем раунде, и ход кончался молчанием
 * (`managed_core:failed:round_limit`). Теперь последний раунд уходит с toolConfig mode NONE (режим из документации Gemini
 * function calling: AUTO/ANY/NONE): объявления остаются — в истории есть их вызовы, — а вызвать нельзя. Сеть к Google
 * подменена; проверяется ровно тело запроса.
 */

vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: async () => ({ keys: ["fake-gemini-key"], model: "gemini-3.6-flash", fallbackModels: [], transcribeModels: [],
    imageModel: "unused", liteModel: "", explicitCaching: false }),
}));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(async () => {}),
}));

const { callGeminiTools } = await import("../src/ai/geminiClient.js");

afterEach(() => vi.unstubAllGlobals());

async function bodyFor(forbidFunctionCalls?: boolean): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith(":countTokens")) return new Response(JSON.stringify({ totalTokens: 100 }));
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  await callGeminiTools({ apiKey: "fake-gemini-key", system: "s", contents: [{ role: "user", parts: [{ text: "Салом" }] }],
    tools: [{ name: "get_property_facts", description: "Read public facts" }],
    ...(forbidFunctionCalls === undefined ? {} : { forbidFunctionCalls }) });
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

describe("toolConfig на последнем раунде", () => {
  it("forbidFunctionCalls → mode NONE, объявления инструментов остаются", async () => {
    const body = await bodyFor(true);
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
    expect(JSON.stringify(body.tools)).toContain("get_property_facts");
  });
  it("обычный раунд — без toolConfig (AUTO по умолчанию), как раньше", async () => {
    expect(await bodyFor()).not.toHaveProperty("toolConfig");
    expect(await bodyFor(false)).not.toHaveProperty("toolConfig");
  });
});
