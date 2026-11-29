import { describe, expect, it } from "vitest";
import { ACADEMY_BOT_DEFAULT, academyHomeLink, academyInviteText, normalizeAcademyBot } from "@royal-home/shared";

/** ССЫЛКА В АКАДЕМИЮ (29.11.2026): одно правило в packages/shared, формат разбирает Mini App школы (startapp=home). */
describe("academyHomeLink", () => {
  it("по умолчанию — бот Академии, параметр home", () => {
    expect(academyHomeLink()).toBe("https://t.me/royalhomeacademy_bot?startapp=home");
    expect(ACADEMY_BOT_DEFAULT).toBe("royalhomeacademy_bot");
  });

  it("имя бота из настройки в любом написании", () => {
    expect(academyHomeLink("@other_bot")).toBe("https://t.me/other_bot?startapp=home");
    expect(academyHomeLink("https://t.me/other_bot?start=1")).toBe("https://t.me/other_bot?startapp=home");
    expect(academyHomeLink("  other_bot  ")).toBe("https://t.me/other_bot?startapp=home");
  });

  it("мусор, пусто, слишком короткое и опасные знаки — безопасное значение по умолчанию", () => {
    for (const bad of [undefined, null, 42, "", "   ", "ab", "a b c d e", "bot/../x?y=1&z", "1abcde", "x".repeat(40), "бот_академии", "a$b#c&d"]) {
      expect(normalizeAcademyBot(bad), String(bad)).toBe(ACADEMY_BOT_DEFAULT);
    }
  });

  it("граница длины имени: 5 и 32 знака можно, 4 и 33 нельзя", () => {
    expect(normalizeAcademyBot("a" + "b".repeat(4))).toBe("abbbb".padEnd(5, "b"));
    expect(normalizeAcademyBot("a" + "b".repeat(31))).toHaveLength(32);
    expect(normalizeAcademyBot("abcd")).toBe(ACADEMY_BOT_DEFAULT);
    expect(normalizeAcademyBot("a" + "b".repeat(32))).toBe(ACADEMY_BOT_DEFAULT);
  });
});

describe("academyInviteText", () => {
  it("русский и таджикский, без тире и без слова «лид»", () => {
    for (const lang of ["ru", "tj"] as const) {
      const t = academyInviteText(lang);
      expect(t.length).toBeGreaterThan(20);
      expect(t).not.toMatch(/[—–]/);
      expect(t.toLowerCase()).not.toContain("лид");
    }
    expect(academyInviteText("ru")).toContain("Откройте");
    expect(academyInviteText("tj")).toMatch(/[ғӣқӯҳҷ]/u);
  });
});
