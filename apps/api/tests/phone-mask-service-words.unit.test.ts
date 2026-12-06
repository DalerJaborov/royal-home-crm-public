import { describe, expect, it } from "vitest";
import { maskPhonesInText, propertyTextFor, textHasPhone } from "../src/lib/phoneTextMask.js";
import { stripPhonesForPublic } from "../src/lib/publicPropertyText.js";
import { reelsCaptionValuesFromProperty } from "../src/lib/reelsCaptionTemplate.js";
import {
  CLEAN_MANUAL,
  CLEAN_MONEY,
  CLEAN_PROD_LIKE,
  CLEAN_REVIEW5,
  CLEAN_REVIEW6,
  PHONE_ATTACKS,
  PHONE_ATTACKS_REVIEW5,
  PHONE_ATTACKS_REVIEW6,
  generateDescriptions,
  review6ClassAttacks,
} from "./fixtures/phone-mask-corpus.js";

/**
 * Ревью 6 (30.11.2026), блокер: предлог «с» («с утра», «с 9:00») читался как «сомони» — последняя группа
 * номера становилась жёсткой суммой, рядом «93 000» — круглой суммой, и номер проходил целиком. Чиним
 * КЛАССОМ «служебное слово принято за валюту/единицу»: один корпус на все короткие слова после номера.
 * Плюс «000» рядом с суммой/площадью, номер через запятую/перенос, «ООО» вместо нулей, хвост «, 3 комнаты».
 */

const group = { context: "group" as const, viewerCanSee: false };
const priv = { context: "private" as const, viewerCanSee: false };
const CLEAN = [...CLEAN_MANUAL, ...CLEAN_MONEY, ...CLEAN_PROD_LIKE, ...CLEAN_REVIEW5, ...CLEAN_REVIEW6];

/** Номер не виден после маски: детектор чист и хвост номера (последние 4 цифры) не остался. */
function leaks(masked: string, phone?: string): boolean {
  if (textHasPhone(masked)) return true;
  if (!phone) return false;
  const tail = phone.replace(/\D/gu, "").slice(-4);
  return masked.replace(/\D/gu, "").includes(tail);
}

describe("ревью 6: служебное слово после номера — не валюта", () => {
  it("каждый вид номера × каждое короткое слово (с, по, на, м., г., сом, $…) — ловится и закрывается", () => {
    const list = review6ClassAttacks();
    expect(list.length).toBeGreaterThan(1000);
    expect(list.filter((a) => !textHasPhone(a.text)).map((a) => a.text)).toEqual([]);
    expect(list.filter((a) => leaks(maskPhonesInText(a.text, group), a.phone)).map((a) => a.text)).toEqual([]);
    // Личка без права: видны последние три цифры, остальное закрыто — детектор по маске чист.
    expect(list.filter((a) => textHasPhone(maskPhonesInText(a.text, priv))).map((a) => a.text)).toEqual([]);
  });

  it("обходы ревью 6 ловятся, после маски группы номера нет", () => {
    expect(PHONE_ATTACKS_REVIEW6.filter((t) => !textHasPhone(t))).toEqual([]);
    expect(PHONE_ATTACKS_REVIEW6.filter((t) => leaks(maskPhonesInText(t, group)))).toEqual([]);
  });

  it("атаки ревью 4 и 5 по-прежнему ловятся", () => {
    const all = [...PHONE_ATTACKS, ...PHONE_ATTACKS_REVIEW5];
    expect(all.filter((t) => !textHasPhone(t))).toEqual([]);
    expect(all.filter((t) => textHasPhone(maskPhonesInText(t, group)))).toEqual([]);
  });

  it("цены с «с»/«с.», площади, годы, №, «ООО» — не номер, текст цел везде", () => {
    expect(CLEAN.filter((t) => textHasPhone(t))).toEqual([]);
    for (const t of CLEAN_REVIEW6) {
      expect(stripPhonesForPublic(t)).toBe(t);
      expect(propertyTextFor(t, { surface: "telegram-group" })).toBe(t);
      expect(maskPhonesInText(t, group)).toBe(t);
    }
  });

  it("2000 сгенерированных описаний — ноль срабатываний", () => {
    expect(generateDescriptions(2000, 6006).filter((t) => textHasPhone(t))).toEqual([]);
  });
});

describe("ревью 6: маска не съедает соседние слова", () => {
  it.each([
    ["Тел 93 000 1234, 3 комнаты", "Тел •••, 3 комнаты"],
    ["93 555 12 34 2 этаж", "••• 2 этаж"],
    ["Тел: 93 000 12 34. 2 этаж", "Тел: •••. 2 этаж"],
    ["93 000 12 34 3 комнаты", "••• 3 комнаты"],
    ["Звоните 93 000 1234 с утра", "Звоните ••• с утра"],
    ["Тел 00 534 4799 с утра", "Тел ••• с утра"],
    ["Цена: 93 000 1234 сом", "Цена: ••• сом"],
    ["93 000 12 34 м-н Сино", "••• м-н Сино"],
    ["93 ООО 12 34", "•••"],
  ])("%s → %s", (text, expected) => {
    expect(maskPhonesInText(text, group)).toBe(expected);
  });
});

describe("ревью 6, находка 2: адрес и документы в подписи Instagram/Facebook — без номера собственника", () => {
  const base = {
    type: "APARTMENT", rooms: 3, areaSqm: 85, floor: 5, totalFloors: 9, price: 350000, currency: "TJS",
    condition: "EURO", districtName: "Сино", phone: "+992 44 650 1414", agentName: "Алишер",
  };
  it("номер из адреса и документов вырезан, сам адрес и номер агента на месте", () => {
    const v = reelsCaptionValuesFromProperty({ ...base, address: "Рудаки 45, хозяин 93 000 1234 с утра", documents: "Техпаспорт, звонить 935551234" });
    expect(textHasPhone(v.address ?? "")).toBe(false);
    expect(v.address).toContain("Рудаки 45");
    expect(textHasPhone(v.documents ?? "")).toBe(false);
    expect(v.documents).toContain("Техпаспорт");
    expect(v.phone).toBe(base.phone);
  });
  it("адрес и документы без номера не меняются, пустые — пустые", () => {
    const v = reelsCaptionValuesFromProperty({ ...base, address: "ул. Айни 45/2, кв. 17", documents: "Свидетельство 2019 г." });
    expect(v.address).toBe("ул. Айни 45/2, кв. 17");
    expect(v.documents).toBe("Свидетельство 2019 г.");
    const empty = reelsCaptionValuesFromProperty({ ...base, address: null, documents: null });
    expect(empty.address).toBeNull();
    expect(empty.documents).toBeNull();
  });
});
