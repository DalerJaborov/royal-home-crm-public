import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * callAiText и дневной предел расходов на ИИ (19.12.2026).
 *
 * Предел останавливает только обычные вызовы. Управляемые операции клиентского
 * агента (providerOperation) считают свой бюджет сами (ai/providerBudget.ts), а
 * вызовы с пометкой customerCritical — живой ответ клиенту и приём заявки — не
 * глушатся никогда.
 */

const capBlocks = vi.fn<(endpoint: string) => Promise<boolean>>();
vi.mock("../src/ai/dailySpendCap.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/dailySpendCap.js")>()),
  aiDailySpendCapBlocks: (endpoint: string) => capBlocks(endpoint),
}));

const callGemini = vi.fn();
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: (...a: unknown[]) => callGemini(...a),
}));

vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(),
}));

import { callAiText } from "../src/ai/client.js";
import type { ProviderOperation } from "../src/ai/providerContract.js";

const BASE = { endpoint: "call-analysis", system: "s", user: "u" };

/** Достаточно для client.ts: он зовёт только check() и передаёт объект дальше. */
function fakeOperation(): ProviderOperation {
  return { check: vi.fn() } as unknown as ProviderOperation;
}

beforeEach(() => {
  capBlocks.mockReset();
  callGemini.mockReset();
  callGemini.mockResolvedValue({ ok: true });
});

describe("callAiText — дневной предел", () => {
  it("предел исчерпан, обычный вызов — null без единого обращения к Google", async () => {
    capBlocks.mockResolvedValue(true);
    expect(await callAiText(BASE)).toBeNull();
    expect(callGemini).not.toHaveBeenCalled();
    expect(capBlocks).toHaveBeenCalledWith("call-analysis");
  });

  it("предел не исчерпан — вызов идёт как обычно", async () => {
    capBlocks.mockResolvedValue(false);
    expect(await callAiText(BASE)).toEqual({ ok: true });
    expect(callGemini).toHaveBeenCalledTimes(1);
  });

  it("управляемая операция клиентского агента — предел не применяется вовсе (у неё свой бюджет)", async () => {
    capBlocks.mockResolvedValue(true);
    const operation = fakeOperation();
    expect(await callAiText({ ...BASE, providerOperation: operation })).toEqual({ ok: true });
    expect(capBlocks).not.toHaveBeenCalled();
    expect(callGemini).toHaveBeenCalledTimes(1);
    expect(callGemini.mock.calls[0][0]).toMatchObject({ providerOperation: operation });
  });

  it("customerCritical (живой ответ клиенту, приём заявки) — предел не применяется", async () => {
    capBlocks.mockResolvedValue(true);
    expect(await callAiText({ ...BASE, endpoint: "lead-qualify", customerCritical: true })).toEqual({ ok: true });
    expect(capBlocks).not.toHaveBeenCalled();
    expect(callGemini).toHaveBeenCalledTimes(1);
  });

  it("заблокированный вызов не уходит в повтор и не пишет «Gemini не ответил»", async () => {
    capBlocks.mockResolvedValue(true);
    const { logSystemError } = await import("../src/lib/systemError.js");
    await callAiText(BASE);
    expect(callGemini).not.toHaveBeenCalled();
    expect(vi.mocked(logSystemError)).not.toHaveBeenCalledWith("ai", expect.stringContaining("Gemini не ответил"));
  });
});
