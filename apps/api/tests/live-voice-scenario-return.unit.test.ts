import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Задание на возврат канала к роботу (19.12.2026, автодозвон «сначала клиент»): живёт, пока агент не подтвердил,
 * и его не снимает чужой таймер (таймер Originate того же канала, 60 с после набора).
 */
const bridge = await import("../src/lib/telephony/liveVoiceBridge.js");
const task = { systemInstruction: "x", greetingTrigger: "y", tools: [bridge.END_CALL_TOOL] };

afterEach(() => {
  vi.useRealTimers();
  bridge.cancelScenarioReturn("ch-1");
});

describe("возврат канала к роботу", () => {
  it("кладётся и снимается подтверждением агента", () => {
    bridge.expectScenarioReturn("ch-1", task, 180_000);
    expect(bridge.hasScenarioReturn("ch-1")).toBe(true);
    bridge.cancelScenarioReturn("ch-1");
    expect(bridge.hasScenarioReturn("ch-1")).toBe(false);
  });
  it("таймер исходного набора робота его не снимает (иначе клиент вернулся бы в тишину)", () => {
    bridge.expectScenarioReturn("ch-1", task, 180_000);
    bridge.dropOriginatePending("ch-1");
    expect(bridge.hasScenarioReturn("ch-1")).toBe(true);
  });
  it("через срок снимается сама", () => {
    vi.useFakeTimers();
    bridge.expectScenarioReturn("ch-1", task, 180_000);
    vi.advanceTimersByTime(179_000);
    expect(bridge.hasScenarioReturn("ch-1")).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(bridge.hasScenarioReturn("ch-1")).toBe(false);
  });
});
