import { describe, expect, it } from "vitest";
import { hidePhonesCompletely, maskPhonesInText, replaceKnownPhones, textHasPhone } from "../src/lib/phoneTextMask.js";
import { publicPropertyDescription, stripPhonesForPublic } from "../src/lib/publicPropertyText.js";
import {
  buildContactFooter,
  generateReelsCaptionFromTemplates,
  legacyCaptionValues,
  maskCaptionBody,
  publicCaption,
  reelsCaptionValuesFromProperty,
  rewriteCaptionFacts,
  withPostFooter,
} from "../src/lib/reelsCaptionTemplate.js";
import { CLEAN_MANUAL, CLEAN_MONEY, CLEAN_PROD_LIKE, CLEAN_REVIEW5, CLEAN_REVIEW6, generateDescriptions } from "./fixtures/phone-mask-corpus.js";

/**
 * Ревью 7 (30.11.2026), «НЕЛЬЗЯ»:
 *   1. Сохранённая подпись (reelsCaption) уходила наружу без маски — старые и правленные руками.
 *   2. Номера с кодом на 0/1/2, похожие на дату или с хвостом-годом, пропускались; известный номер
 *      собственника убирался только при точном совпадении.
 *   3. rewriteCaptionFacts не находил блок фактов в подписи, вышедшей с неочищенным адресом.
 *   5. Маска съедала соседние цифры и слова.
 */

const group = { context: "group" as const, viewerCanSee: false };
const AGENT = { fullName: "Зарина Тестова", phone: "+992 93 777 66 55" };
const AGENT_PHONE_DIGITS = "992937776655";
const OWNER = "93 555 12 34";

function digits(s: string): string {
  return s.replace(/\D/gu, "");
}

describe("ревью 7, блокер 1: сохранённая подпись наружу — без номера собственника, концовка агента на месте", () => {
  const stored = [
    "🏛 Продаётся квартира:",
    "",
    "✅Район: Сино",
    "✅Адрес: Рудаки 45, хозяин 93 555 12 34",
    "✅Этаж: 5",
    "✅Цена: 350 000 сомони",
    "",
    buildContactFooter({ fullName: "Старый агент", phone: "+992 90 111 22 33" }),
    "#Сино #Душанбе",
    "",
    "Объект №112",
  ].join("\n");

  it("publicCaption: номер собственника убран, концовка пересобрана с номером текущего агента", () => {
    const out = publicCaption(stored, AGENT, {});
    expect(out).not.toContain("555");
    expect(digits(out)).not.toContain("935551234");
    expect(out).toContain("Рудаки 45");
    expect(out).toContain(buildContactFooter(AGENT));
    expect(digits(out)).toContain(AGENT_PHONE_DIGITS);
    expect(out).toContain("350 000 сомони");
    expect(out).toContain("Объект №112");
    expect(out).not.toContain("90 111");
  });

  it("maskCaptionBody без агента: своя концовка (номер агента и агентства) цела, номер в тексте убран", () => {
    const out = maskCaptionBody(stored);
    expect(digits(out)).not.toContain("935551234");
    expect(out).toContain(buildContactFooter({ fullName: "Старый агент", phone: "+992 90 111 22 33" }));
  });

  it("подделанная строка агента в концовке (номер собственника под видом агента) не проходит", () => {
    const forged = stored.replace("+992 90 111-22-33 Специалист по недвижимости Старый", "93 555 12 34 хозяин");
    expect(forged).not.toBe(stored);
    expect(digits(maskCaptionBody(forged))).not.toContain("935551234");
    expect(digits(publicCaption(forged, AGENT, {}))).not.toContain("935551234");
  });

  it("чистая подпись не меняется ни на символ", () => {
    const clean = withPostFooter(
      generateReelsCaptionFromTemplates(
        reelsCaptionValuesFromProperty({
          type: "APARTMENT", rooms: 3, areaSqm: 85, floor: 5, totalFloors: 9, price: 350000, currency: "TJS",
          condition: "EURO", districtName: "Сино", phone: AGENT.phone, agentName: AGENT.fullName, address: "ул. Айни 45/2",
          documents: "Техпаспорт 2019 г.",
        }),
        null,
        "seed-1"
      ),
      112
    );
    expect(publicCaption(clean, AGENT, {})).toBe(clean);
    expect(maskCaptionBody(clean)).toBe(clean);
  });

  it("номер агентства в любой записи в теле подписи цел; подпись с CRLF — концовка агента цела", () => {
    const body = "Звоните: +992 44 650 14 14 или 446501414\nХозяин 93 555 12 34";
    const out = maskCaptionBody(body);
    expect(out).toContain("+992 44 650 14 14");
    expect(out).toContain("446501414");
    expect(digits(out)).not.toContain("935551234");
    const crlf = stored.replace(/\n/gu, "\r\n");
    const masked = maskCaptionBody(crlf);
    expect(digits(masked)).toContain("992901112233");
    expect(digits(masked)).not.toContain("935551234");
  });

  it("известный номер собственника в подписи убран при любых разделителях", () => {
    const text = `${stored}\nЗвоните хозяину: 93;555;12;34 или 9 3 5 5 5 1 2 3 4`;
    const out = publicCaption(text, AGENT, { ownerContact: "+992 935551234" });
    expect(digits(out)).not.toContain("935551234");
    expect(digits(out)).not.toContain("5551234");
  });
});

describe("ревью 7, блокер 2: коды на 0/1/2 с меткой рядом", () => {
  it.each([
    ["Тел 105-31-03-48", "Тел •••"],
    ["Собственник 011-23-01-68", "Собственник •••"],
    ["Хозяин 019.13.05.43", "Хозяин •••"],
    ["Тел 11 467 2001, 3 комнаты", "Тел •••, 3 комнаты"],
    // Десять цифр с «0» сами похожи на номер (чужие страны: «0501 234 56 78») — край за запятой не режем: безопаснее.
    ["Собственник 00 534 2019, 2 этаж", "Собственник ••• этаж"],
    ["звоните 105 31 03 48", "звоните •••"],
    ["Номер хозяина: 019 130 543", "Номер хозяина: •••"],
  ])("%s → %s", (text, expected) => {
    expect(textHasPhone(text)).toBe(true);
    expect(hidePhonesCompletely(text)).toBe(expected);
    expect(textHasPhone(maskPhonesInText(text, group))).toBe(false);
  });

  it("без метки 9 цифр с кодом на 0/1/2 не становятся номером там, где это дата, год или цена", () => {
    for (const t of ["Сдан 11.12.2019, 3 этаж", "Цена 105 000 000 сомони", "Дом 2019 года, 105 м², 3 этажа", "Тел. в офисе, этаж 11, 2019 г."]) {
      expect(textHasPhone(t)).toBe(false);
    }
  });

  it("чистые корпуса прежних ревью — ноль срабатываний", () => {
    const clean = [...CLEAN_MANUAL, ...CLEAN_MONEY, ...CLEAN_PROD_LIKE, ...CLEAN_REVIEW5, ...CLEAN_REVIEW6];
    expect(clean.filter((t) => textHasPhone(t))).toEqual([]);
    expect(generateDescriptions(2000, 7007).filter((t) => textHasPhone(t))).toEqual([]);
  });
});

describe("ревью 7, блокер 2: вторая сетка — известный номер собственника", () => {
  const contact = "Рустам +992 019-13-05-43, 2-й: 11 467 20 01";
  it.each([
    "Хозяин 019.13.05.43",
    "Хозяин 0 1 9 1 3 0 5 4 3",
    "Хозяин 019;130;543",
    "Хозяин 019·130·543",
    "Хозяин 019|130|543",
    "Хозяин 019 — 130 — 543",
    "Хозяин +992 (019) 130-543",
    "Второй 11-467-20-01, 3 комнаты",
  ])("%s — цифр номера нет", (text) => {
    const out = stripPhonesForPublic(text, { ownerContact: contact });
    expect(digits(out)).not.toContain("019130543");
    expect(digits(out)).not.toContain("114672001");
  });

  it("соседние цифры и слова целы", () => {
    expect(replaceKnownPhones("Цена 350 000 019 130 543, 3 комнаты", contact, "•••")).toBe("Цена 350 000 •••, 3 комнаты");
    expect(stripPhonesForPublic("Цена 350 000 019 130 543, 3 комнаты", { ownerContact: contact })).toBe("Цена 350 000, 3 комнаты");
  });

  it("страница /l/: номер собственника из карточки убран при любых разделителях", () => {
    const out = publicPropertyDescription("Светлая. Хозяин 019.13.05.43, торг", { ownerContact: contact });
    expect(digits(out ?? "")).not.toContain("019130543");
    expect(out).toContain("Светлая");
    expect(out).toContain("торг");
  });

  it("нет контакта или он без номера — текст как раньше", () => {
    expect(replaceKnownPhones("Этаж 5 из 9", null, "•••")).toBe("Этаж 5 из 9");
    expect(replaceKnownPhones("Этаж 5 из 9", "звонить вечером", "•••")).toBe("Этаж 5 из 9");
  });
});

describe("ревью 7, блокер 3: правка вышедшей подписи с неочищенным адресом", () => {
  const prop = {
    type: "APARTMENT", rooms: 3, areaSqm: 85, floor: 5, totalFloors: 9, price: 350000, currency: "TJS",
    condition: "EURO", districtName: "Сино", phone: null, address: "Рудаки 45, хозяин 93 555 12 34",
  };
  // Подпись, собранная ДО ревью 6: адрес в ней как есть, с номером.
  const oldTemplate = "🏛 Продаётся {{type}}:\n\n✅Район: {{district}}\n✅Адрес: {{address}}\n✅Этаж: {{floor}}\n✅Цена: {{price}}";
  const published = generateReelsCaptionFromTemplates({ ...reelsCaptionValuesFromProperty(prop), ...legacyCaptionValues(prop) }, oldTemplate, "x");

  it("подпись до правки действительно несёт номер (иначе тест ничего не проверяет)", () => {
    expect(digits(published)).toContain("935551234");
  });

  it("этаж 5 → 6: блок найден по старому адресу, этаж переписан, номера нет", () => {
    const out = rewriteCaptionFacts(
      published,
      reelsCaptionValuesFromProperty(prop),
      reelsCaptionValuesFromProperty({ ...prop, floor: 6 }),
      oldTemplate,
      { legacyOld: legacyCaptionValues(prop) }
    );
    expect(out).not.toBeNull();
    expect(out).toContain("✅Этаж: 6");
    expect(digits(out ?? "")).not.toContain("935551234");
    expect(out).toContain("Рудаки 45");
  });

  it("без старых значений — как раньше null (подпись правили руками), а не порча текста", () => {
    expect(
      rewriteCaptionFacts(published, reelsCaptionValuesFromProperty(prop), reelsCaptionValuesFromProperty({ ...prop, floor: 6 }), oldTemplate)
    ).toBeNull();
  });
});

describe("ревью 7, п.5: маска не съедает соседей", () => {
  it.each([
    ["Тел 10 555 1999. 120 м²", "Тел •••. 120 м²"],
    ["Рудаки 45, 00 534 2019, 2 подъезд", "Рудаки 45, •••, 2 подъезд"],
    ["Цена 350 000 93 555 12 34", "Цена 350 000 •••"],
  ])("%s → %s", (text, expected) => {
    expect(hidePhonesCompletely(text)).toBe(expected);
  });
});

describe("ревью 7, п.4: редкие разделители между группами", () => {
  it.each([
    "Тел 93;555;12;34", "Тел 93; 555; 12; 34", "Тел 93·555·12·34", "Тел 93 · 555 · 12 · 34", "Тел 93|555|12|34",
    "Тел 93 | 555 | 12 | 34", "Тел 93 — 555 — 12 — 34", "Тел 93–555–12–34", "Тел 93 / 555 / 12 / 34",
    "Тел 019;130;543", "Тел 019 · 130 · 543", "Тел 019 | 130 | 543", "Тел 019 — 130 — 543",
  ])("%s — номер закрыт", (text) => {
    expect(textHasPhone(text)).toBe(true);
    const out = hidePhonesCompletely(text);
    expect(textHasPhone(out)).toBe(false);
    expect(digits(out)).toBe("");
  });
});
