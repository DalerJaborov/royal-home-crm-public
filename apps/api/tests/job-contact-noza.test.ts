import { describe, it, expect } from "vitest";
import { JOB_CONTACT_REPLY, JOB_ACCEPTED_REPLY, JOB_TELL_ABOUT_YOURSELF } from "../src/messengers/leadAcceptedReply.js";

describe("кандидатам отдаём контакт Нозы (владелец 12.12.2026)", () => {
  it("оба языка содержат оба номера и имя", () => {
    for (const text of [JOB_CONTACT_REPLY.ru, JOB_CONTACT_REPLY.tg]) {
      expect(text).toContain("Ноза");
      expect(text).toContain("777 070 100");
      expect(text).toContain("788 264 444");
    }
  });
  it("запасные фразы кандидатам — тот же контакт, без анкеты", () => {
    expect(JOB_ACCEPTED_REPLY).toBe(JOB_CONTACT_REPLY);
    expect(JOB_TELL_ABOUT_YOURSELF).toBe(JOB_CONTACT_REPLY);
  });
});
