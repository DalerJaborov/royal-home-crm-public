import { describe, it, expect } from "vitest";
import { maskPhones, RECRUITMENT_CONTACT, recruitmentPhoneLine } from "@royal-home/shared";
import { JOB_CONTACT_REPLY, JOB_ACCEPTED_REPLY, JOB_TELL_ABOUT_YOURSELF } from "../src/messengers/leadAcceptedReply.js";
import { candidatePhones } from "../src/ai/customerAgentLiveWording.js";

describe("кандидатам отдаём контакт Баходура (владелец 16.12.2026, раньше — Ноза)", () => {
  it("контакт один: Баходур, 788 264 444; номер Нозы кандидатам больше не уходит", () => {
    expect(RECRUITMENT_CONTACT).toEqual({ name: "Баходур", phone: "788 264 444" });
    for (const text of [JOB_CONTACT_REPLY.ru, JOB_CONTACT_REPLY.tg, recruitmentPhoneLine("ru"), recruitmentPhoneLine("tg")]) {
      expect(text).toContain("Баходур");
      expect(text).toContain("788 264 444");
      expect(text).not.toContain("777 070 100");
      expect(text).not.toContain("Ноза");
      expect(text.toLowerCase()).not.toContain("директор");
    }
  });
  it("номер для кандидатов не прячется маской «****»", () => {
    expect(maskPhones(recruitmentPhoneLine("ru")).masked).toBe(false);
    expect(maskPhones("+992 788 264 444").text).toBe("+992 788 264 444");
  });
  it("кандидат повторил номер Баходура или старый номер Нозы — это не его номер", () => {
    expect(candidatePhones("позвонил на 788 264 444, мой номер 93 555 12 34")).toHaveLength(1);
    expect(candidatePhones("звонил на 777 070 100")).toHaveLength(0);
  });
  it("запасные фразы кандидатам — тот же контакт, без анкеты", () => {
    expect(JOB_ACCEPTED_REPLY).toBe(JOB_CONTACT_REPLY);
    expect(JOB_TELL_ABOUT_YOURSELF).toBe(JOB_CONTACT_REPLY);
  });
});
