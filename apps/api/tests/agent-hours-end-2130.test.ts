import { describe, expect, it } from "vitest";
import { AGENT_ASK_END, AGENT_ASK_START } from "../src/lib/showingQuestions.js";
import { isWithinDushanbeWindow } from "../src/lib/dushanbeTime.js";

/**
 * Владелец 17.12.2026: после 21:30 по Душанбе агентов не беспокоим — ни звонками,
 * ни вопросами о показах, ни напоминаниями. Душанбе = UTC+5.
 */
describe("часы агента заканчиваются в 21:30", () => {
  it("вопросы агенту о показах — до 21:30", () => {
    expect(AGENT_ASK_END).toBe("21:30");
    // 21:15 Душанбе = 16:15 UTC — ещё можно.
    expect(isWithinDushanbeWindow(AGENT_ASK_START, AGENT_ASK_END, new Date("2031-06-10T16:15:00Z"))).toBe(true);
    // 21:45 Душанбе = 16:45 UTC — уже нельзя (раньше окно шло до 22:00).
    expect(isWithinDushanbeWindow(AGENT_ASK_START, AGENT_ASK_END, new Date("2031-06-10T16:45:00Z"))).toBe(false);
  });
});
