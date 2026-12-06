import { describe, expect, it } from "vitest";
import { buildOriginLine, formatDushanbeDate, groundInsightDates, stripForeignDates, withOriginLine } from "../src/ai/insightDates.js";

/**
 * Сводка «Всё о клиенте»: даты из базы, а не от модели (06.12.2026).
 * Живой случай: клиент пришёл 05.12, сводка написала «Откуда: WhatsApp, 20.12.2026».
 */
const createdAt = new Date("2026-12-05T05:30:00.000Z"); // 10:30 по Душанбе
const input = "ФАКТЫ О КЛИЕНТЕ: обратился: 2026-12-05 10:30; последний контакт: 2026-12-05\nХРОНОЛОГИЯ:\n2026-12-05 [CALL]: звонок";

describe("дата прихода — из базы", () => {
  it("формат ДД.ММ.ГГГГ по Душанбе, а не по UTC", () => {
    expect(formatDushanbeDate(createdAt)).toBe("05.12.2026");
    // 23:30 UTC 4 декабря — уже 5 декабря по Душанбе
    expect(formatDushanbeDate(new Date("2026-12-04T23:30:00.000Z"))).toBe("05.12.2026");
    expect(buildOriginLine("WhatsApp", createdAt)).toBe("Откуда: WhatsApp, 05.12.2026");
  });

  it("строка «Откуда» модели заменяется, выдуманная дата уходит", () => {
    const model = "Ищет: 2-комнатную в Сомони.\nОткуда: WhatsApp, 20.12.2026.\nСейчас: ждёт ответа.";
    const out = groundInsightDates({ insight: model, sourceLabel: "WhatsApp", createdAt, input });
    expect(out).toBe("Ищет: 2-комнатную в Сомони.\nОткуда: WhatsApp, 05.12.2026\nСейчас: ждёт ответа.");
    expect(out).not.toContain("20.12");
  });

  it("нет строки «Откуда» — добавляется после «Ищет», иначе первой", () => {
    expect(withOriginLine("Ищет: дом.\nСейчас: ждёт.", "Откуда: Сайт, 05.12.2026")).toBe("Ищет: дом.\nОткуда: Сайт, 05.12.2026\nСейчас: ждёт.");
    expect(withOriginLine("Сейчас: ждёт.", "Откуда: Сайт, 05.12.2026")).toBe("Откуда: Сайт, 05.12.2026\nСейчас: ждёт.");
  });
});

describe("чужие даты вырезаются, свои остаются", () => {
  it("дата из хронологии остаётся, выдуманная (с годом, без года, словами) уходит вместе с приставкой", () => {
    const text = "Что было: звонок 05.12.2026. Показ назначен на 20.12.2026 г. Ждёт ответа до 14 декабря, потом 5 декабря снова звонил.";
    const out = stripForeignDates(text, input);
    expect(out).toContain("звонок 05.12.2026");
    expect(out).not.toContain("20.12");
    expect(out).not.toContain("14 декабря");
    expect(out).toContain("5 декабря снова звонил");
    expect(out).not.toContain("на .");
  });

  it("год должен совпасть: 05.12.2025 при входе 05.12.2026 — чужая дата", () => {
    expect(stripForeignDates("Пришёл 05.12.2025.", input)).not.toContain("2025");
  });

  it("не принимает за даты цены, комнаты и номера: «2.5 млн», «3.5», «10.50»", () => {
    const text = "Бюджет 2.5 млн, ищет 3.5 комнаты, цена 10.50.";
    expect(stripForeignDates(text, input)).toBe(text);
  });

  it("дата, названная в самой переписке клиента, разрешена", () => {
    const chat = `${input}\nКлиент: покажите квартиру 18 декабря`;
    expect(stripForeignDates("Хочет показ 18 декабря.", chat)).toBe("Хочет показ 18 декабря.");
  });

  it("текст без дат не меняется", () => {
    const text = "Ищет: 2-комнатную.\nСейчас: ждёт ответа.";
    expect(stripForeignDates(text, input)).toBe(text);
  });
});

describe("withOriginLine: разметка вокруг «Откуда»", () => {
  const origin = "Откуда: WhatsApp, 05.12.2026";
  it("«**Откуда:** …» с жирным заменяется, а не даёт вторую строку «Откуда»", () => {
    const out = withOriginLine("Ищет: 2-комнатную.\n**Откуда:** Instagram, 20.12.2026\nСейчас: ждёт ответа.", origin);
    expect(out.split("\n").filter((l) => /Откуда/u.test(l))).toEqual([origin]);
  });
  it("«- Откуда: …» и «**Откуда**: …» тоже заменяются", () => {
    for (const line of ["- Откуда: Сайт", "**Откуда**: Сайт", "_Откуда:_ Сайт"]) {
      const out = withOriginLine(`Ищет: 2к.\n${line}`, origin);
      expect(out.split("\n").filter((l) => /Откуда/u.test(l))).toEqual([origin]);
    }
  });
  it("«**Ищет:**» с жирным — строка «Откуда» встаёт второй, а не первой", () => {
    expect(withOriginLine("**Ищет:** 2к.\nСейчас: ждёт.", origin).split("\n")[1]).toBe(origin);
  });
});
