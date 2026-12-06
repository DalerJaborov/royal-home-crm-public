import { describe, expect, it } from "vitest";
import { hidePhonesCompletely, textHasPhone } from "../src/lib/phoneTextMask.js";
import { stripPhonesForPublic } from "../src/lib/publicPropertyText.js";
import { cardField } from "../src/telegram/assistantPropertyCardText.js";
import { maskedTextField } from "../src/lib/ownerContact.js";
import { parseCardPatch } from "../src/lib/propertyChangeRequests.js";

/**
 * Края номера в тексте объекта: дом рядом с номером, цена рядом с комнатами и этажом, пустая метка после
 * вырезанного номера, остаток маски в правке. Все номера и адреса выдуманы.
 */

const digits = (s: string) => s.replace(/\D/g, "");
/** Девять цифр номера подряд (без разделителей) в тексте не осталось. */
const noPhone = (out: string, phone: string) => expect(digits(out)).not.toContain(digits(phone).slice(-7));

describe("дом и номер через запятую: закрывается номер, дом остаётся", () => {
  const cases: Array<[string, string, string]> = [
    // [текст, адрес без номера, номер]
    ["Рудаки 45, 93 555 12 34", "Рудаки 45", "93 555 12 34"],
    ["Сомони 58, 98 765 43 21", "Сомони 58", "98 765 43 21"],
    ["Айни 12, 931 11 22 33", "Айни 12", "931 11 22 33"],
    ["кв 12, 93 555 12 34", "кв 12", "93 555 12 34"],
    ["дом 7, 98 765 43 21", "дом 7", "98 765 43 21"],
    ["ул. Фирдавси 99, 90 123 45 67", "ул. Фирдавси 99", "90 123 45 67"],
  ];
  for (const [text, address, phone] of cases) {
    it(text, () => {
      expect(textHasPhone(text)).toBe(true);
      const group = hidePhonesCompletely(text);
      expect(group.startsWith(`${address},`), group).toBe(true);
      noPhone(group, phone);
      expect(stripPhonesForPublic(text)).toBe(address);
      expect(cardField(text, 200)).toBe(address);
    });
  }
});

describe("цена по метке рядом с комнатами и этажом — не номер", () => {
  for (const text of ["Цена 135000 2 комн", "Цена 520000 9/12 этаж", "Бюджет до 500000 2 комн", "Стоимость 480000 3 к"]) {
    it(text, () => {
      expect(textHasPhone(text)).toBe(false);
      expect(hidePhonesCompletely(text)).toBe(text);
      expect(stripPhonesForPublic(text)).toBe(text);
    });
  }
  it("номер за меткой цены по-прежнему закрыт", () => {
    for (const [text, phone] of [
      ["Цена 9355512 34 комн", "935551234"],
      ["Цена 93 555 12 34 комн", "93 555 12 34"],
      ["Цена 135000 93 555 12 34", "93 555 12 34"],
      ["Бюджет 93 555 12 3 к", "93 555 12 3"],
    ] as const) {
      expect(textHasPhone(text), text).toBe(true);
      const out = hidePhonesCompletely(text);
      expect(digits(out), text).not.toContain(digits(phone).slice(0, 7));
      expect(digits(out), text).not.toContain(digits(phone).slice(-4));
    }
  });
});

describe("метка без номера после вырезания уходит", () => {
  it("сайт и карточка", () => {
    expect(stripPhonesForPublic("хозяин 93 555 12 34")).toBe("");
    expect(stripPhonesForPublic("Хозяин: 93 555 12 34, 3 комнаты")).toBe("3 комнаты");
    expect(stripPhonesForPublic("Светлая, тел. 90 123 45 67")).toBe("Светлая");
    expect(cardField("ул. Айни 12, хозяин 93 555 12 34", 200)).toBe("ул. Айни 12");
  });
  it("группа показывает, что номер был закрыт", () => {
    expect(hidePhonesCompletely("хозяин 93 555 12 34")).toBe("хозяин •••");
  });
  it("текст без номера не тронут, слово «хозяин» в нём остаётся", () => {
    expect(stripPhonesForPublic("Хозяин живёт рядом, 3 комнаты")).toBe("Хозяин живёт рядом, 3 комнаты");
    expect(cardField("Хозяин живёт рядом", 200)).toBe("Хозяин живёт рядом");
  });
});

describe("остаток маски в правке: только изменённые поля", () => {
  const existing = { description: "Светлая, ориентир •••", address: "[текст скрыт]" };
  it("неизменённое поле с «•••» — не отказ", () => {
    expect(maskedTextField({ description: existing.description, price: 1 }, existing)).toBeNull();
  });
  it("изменённое поле с «•••» или «[текст скрыт] + …» — отказ", () => {
    expect(maskedTextField({ description: `${existing.description}, балкон` }, existing)).toBe("description");
    expect(maskedTextField({ address: "[текст скрыт], кв 5" }, existing)).toBe("address");
  });
  it("без сравнения (создание) — отказ по любому остатку", () => {
    expect(maskedTextField({ description: existing.description })).toBe("description");
  });
});

describe("заявка на правку данных: исходный адрес не затирается заглушкой", () => {
  const property = { type: "APARTMENT", address: "Рудаки 45, 93 555 12 34", rooms: 2, floor: 2, totalFloors: 9 };
  it("«[текст скрыт]» целиком — эхо, не правка", () => {
    const r = parseCardPatch({ address: "[текст скрыт]" }, property);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.noop).toBe(true);
  });
  it("эхо рядом с настоящей правкой — пишется только правка", () => {
    const r = parseCardPatch({ address: "[текст скрыт]", rooms: 3 }, property);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.patch)).toEqual(["rooms"]);
  });
  it("правка поверх заглушки — отказ", () => {
    const r = parseCardPatch({ address: "[текст скрыт], кв 5" }, property);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.noop).toBeUndefined();
      expect(r.error).toMatch(/скрытый кусок/);
    }
  });
});
