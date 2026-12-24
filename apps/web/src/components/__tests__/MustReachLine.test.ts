import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mustReachLineText } from "../MustReachLine";

const now = new Date("2026-12-24T05:00:00Z"); // 10:00 в Душанбе
const line = (deadlineAt: string, missedDays = 0) => {
  const t = mustReachLineText({ deadlineAt, missedDays }, now);
  return `${t.text} ${t.strong}`;
};

describe("строка срока дозвона у кнопки «Позвонить» (24.12.2026)", () => {
  it("сегодня, завтра, дата — по Душанбе", () => {
    expect(line("2026-12-24T13:00:00Z")).toBe("Дозвониться сегодня до 18:00");
    expect(line("2026-12-25T13:00:00Z")).toBe("Дозвониться завтра до 18:00");
    expect(line("2026-12-28T13:00:00Z")).toBe("Дозвониться 28 декабря до 18:00");
  });

  it("не дозвонились — сколько дней", () => {
    expect(line("2026-12-24T13:00:00Z", 1)).toBe("Не дозвонились 1 день");
    expect(line("2026-12-24T13:00:00Z", 3)).toBe("Не дозвонились 3 дня");
    expect(line("2026-12-24T13:00:00Z", 5)).toBe("Не дозвонились 5 дней");
  });

  it("одна строка на обоих видах карточки, без отметки «с личного телефона»", () => {
    const read = (f: string) => readFileSync(path.resolve(__dirname, "../..", f), "utf8");
    expect(read("pages/ClientDetail.tsx").match(/\{mustReachLine\}|&& mustReachLine\}/g)).toHaveLength(3);
    expect(read("components/mobile/MobileClientCard.tsx")).toContain("{mustReachLine}");
    expect(read("components/MustReachLine.tsx")).not.toMatch(/Поговорил/);
  });
});
