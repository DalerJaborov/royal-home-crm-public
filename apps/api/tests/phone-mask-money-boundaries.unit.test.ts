import { describe, expect, it } from "vitest";
import { getCountries, getExampleNumber, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";
import examples from "libphonenumber-js/mobile/examples";
import { maskPhonesInText, propertyTextFor, textHasPhone } from "../src/lib/phoneTextMask.js";
import { stripPhonesForPublic } from "../src/lib/publicPropertyText.js";
import {
  CLEAN_MANUAL,
  CLEAN_MONEY,
  CLEAN_PROD_LIKE,
  CLEAN_REVIEW5,
  PHONE_ATTACKS,
  PHONE_ATTACKS_REVIEW5,
  generateDescriptions,
} from "./fixtures/phone-mask-corpus.js";

/**
 * Ревью 5 (30.11.2026), блокер-регресс: «круглая сумма» брала «93 000» как деньги и делала её жёсткой
 * границей — номер с группой «000» без «+» проходил целиком (24% таких номеров по странам). Плюс ложное
 * «Блок 4 01.12.2026» и номер, разрезанный временем «93 5:55 1234». Принцип: каждая пара «ложное —
 * пропуск» проверяется ОБОИМИ корпусами в одном прогоне.
 */

const group = { context: "group" as const, viewerCanSee: false };
const CLEAN = [...CLEAN_MANUAL, ...CLEAN_MONEY, ...CLEAN_PROD_LIKE, ...CLEAN_REVIEW5];
const ATTACKS = [...PHONE_ATTACKS, ...PHONE_ATTACKS_REVIEW5];

/** Номера всех стран (пример мобильного из libphonenumber + случайный хвост), seed ревьюера. */
function countryNumbers(withZeroGroup: boolean): Array<{ cc: CountryCode; form: string; text: string }> {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out: Array<{ cc: CountryCode; form: string; text: string }> = [];
  for (const cc of getCountries()) {
    const ex = getExampleNumber(cc, examples);
    if (!ex) continue;
    const nsn = ex.nationalNumber as string;
    if (nsn.length < 8) continue;
    for (let i = 0; i < 30; i++) {
      let digits = nsn.slice(0, 2) + [...nsn.slice(2)].map(() => String(Math.floor(rnd() * 10))).join("");
      if (withZeroGroup) digits = digits.slice(0, digits.length - 7) + "000" + digits.slice(digits.length - 4);
      const p = parsePhoneNumberFromString("+" + ex.countryCallingCode + digits);
      if (!p || !p.isValid()) continue;
      out.push({ cc, form: "national", text: p.formatNational() });
      out.push({ cc, form: "intl-no-plus", text: p.formatInternational().replace(/^\+/, "") });
      out.push({ cc, form: "intl+", text: p.formatInternational() });
    }
  }
  return out;
}

/** Короткие формы чужих стран, совпадающие с записью года, в этот прогон не входят (их проверяют тесты с меткой). */
const shortWithYear = (text: string) => {
  const d = text.replace(/\D/g, "");
  return (d.length <= 8 && /(?:19|20)\d\d$/u.test(d)) || /(?:19|20)\d\d[\s-]+(?:19|20)\d\d$/u.test(text);
};

describe("ревью 5: оба корпуса одним прогоном", () => {
  it("чистые описания (ручные, цены, как на проде, ревью 5): ни одного срабатывания, текст цел", () => {
    expect(CLEAN.filter((t) => textHasPhone(t))).toEqual([]);
    for (const t of CLEAN) {
      expect(stripPhonesForPublic(t)).toBe(t);
      expect(propertyTextFor(t, { surface: "telegram-group" })).toBe(t);
      expect(maskPhonesInText(t, group)).toBe(t);
    }
  });

  it("2000 сгенерированных описаний — ноль срабатываний", () => {
    expect(generateDescriptions(2000, 12345).filter((t) => textHasPhone(t))).toEqual([]);
  });

  it("все атаки (ревью 4 и 5) ловятся, после маски группы номера нет", () => {
    expect(ATTACKS.filter((t) => !textHasPhone(t))).toEqual([]);
    expect(ATTACKS.filter((t) => textHasPhone(maskPhonesInText(t, group)))).toEqual([]);
  });

  it("номер с группой «000» любой страны (с «+» и без) — ловится всегда", () => {
    const list = countryNumbers(true);
    expect(list.length).toBeGreaterThan(5000);
    const miss = list.filter((n) => !textHasPhone("Тел: " + n.text) && !shortWithYear(n.text)).map((n) => `${n.cc} ${n.text}`);
    expect(miss).toEqual([]);
  });

  it("случайные номера всех стран: с «+» и без — ловятся; национальные — кроме короткого с «годом» в конце", () => {
    const miss = countryNumbers(false).filter((n) => !textHasPhone("Тел: " + n.text));
    expect(miss.filter((n) => n.form !== "national").map((n) => `${n.cc} ${n.text}`)).toEqual([]);
    const odd = miss.filter((n) => !shortWithYear(n.text));
    expect(odd.map((n) => `${n.cc} ${n.text}`)).toEqual([]);
    expect(miss.length).toBeLessThanOrEqual(10);
  });

  it("номер с «000» закрыт целиком, сумма рядом цела", () => {
    expect(maskPhonesInText("93 000 12 34", group)).toBe("•••");
    expect(maskPhonesInText("Цена 350 000 $, тел 93 000 12 34", group)).toBe("Цена 350 000 $, тел •••");
    expect(maskPhonesInText("93 000 12 34 сом", group)).toBe("••• сом");
    expect(maskPhonesInText("992 93 000 12 34", group)).toBe("•••");
    expect(maskPhonesInText("93 5:55 1234", group)).toBe("•••");
  });
});
