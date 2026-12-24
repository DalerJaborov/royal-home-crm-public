import { describe, expect, it } from "vitest";
import { headerSubtitle } from "./agentCardText";
import type { TeamMember } from "../hooks/useTeam";

// Стажёр (24.12.2026): в карточке сотрудника пометка видна сразу под именем,
// иначе директор не отличит стажёра от агента, которому идут заявки.
describe("headerSubtitle: стажёр", () => {
  const base = { frozen: false, leadsPausedUntil: null, weeklyDaysOff: [] } as unknown as TeamMember;

  it("стажёру дописывает «стажёр» к роли", () => {
    expect(headerSubtitle("Агент", undefined, { ...base, isTrainee: true })).toBe("Агент, стажёр");
  });

  it("обычному агенту роль без пометки", () => {
    expect(headerSubtitle("Агент", undefined, { ...base, isTrainee: false })).toBe("Агент");
    expect(headerSubtitle("Агент", undefined, undefined)).toBe("Агент");
  });
});
