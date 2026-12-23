import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MESSAGE_PHONE_MASK } from "@royal-home/shared";
import { humanizeAttachmentTags, tidyMessageLines } from "../botMessages";

/**
 * ПЕРЕНОСЫ СТРОК В ПЕРЕПИСКЕ (владелец 24.12.2026, BRIEF-N N1.3): клиент пишет адрес и параметры столбиком,
 * а пузырь склеивал всё в одну строку. Переносы сохраняем, а пачку пустых строк сводим к одной.
 */
describe("tidyMessageLines", () => {
  it("несколько пустых строк подряд — одна; \\r\\n — \\n; пустые края убраны", () => {
    expect(tidyMessageLines("\n\nСино\r\n\r\n\r\n  \n2 комнаты\n5 этаж\n\n")).toBe("Сино\n\n2 комнаты\n5 этаж");
  });
  it("одиночные переносы, ссылки и скрытый номер не трогает", () => {
    const text = `Вот ссылка https://example.test/a?b=1\nНомер ${MESSAGE_PHONE_MASK}`;
    expect(tidyMessageLines(text)).toBe(text);
  });
  it("лента получает текст уже прибранным (одна дверь — humanizeAttachmentTags)", () => {
    expect(humanizeAttachmentTags("а\n\n\n\nб")).toBe("а\n\nб");
  });
  it("пузырь переписки показывает переносы (white-space: pre-line)", () => {
    const css = readFileSync(join(__dirname, "..", "..", "theme-2026-clean-messages.css"), "utf8");
    expect(css).toMatch(/\.bub\s*\{[^}]*white-space:\s*pre-line/);
  });
});
