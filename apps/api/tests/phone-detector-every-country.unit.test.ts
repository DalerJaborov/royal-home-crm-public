/**
 * ТЕСТЫ, КОТОРЫЕ ЛОМАЮТ САМУ СХЕМУ (владелец 30.11.2026: «любой номер любой страны, чтобы нас больше
 * это не ломало»). Детектор — apps/api/src/lib/phoneTextMask.ts.
 *
 * (а) Каждая страна libphonenumber-js: пример мобильного номера во всех записях; городские — из
 *     реальных форматов городов (Душанбе, Худжанд, Москва, Лондон, Нью-Йорк…), каждый сверен
 *     libphonenumber как FIXED_LINE (в пакете нет примеров городских: прежний тест брал
 *     мобильные дважды) — тоже во всех записях:
 *     национальная, международная, E.164, с приставками 00 / 810 / 011, через любые разделители,
 *     в русском и таджикском тексте, в HTML с тегом посреди номера, цифрами-эмодзи,
 *     арабо-индийскими и полноширинными цифрами, буквами О/З/l вместо 0/3/1. Всё найдено и закрыто.
 *     Национальная запись короче PHONE_MIN_DIGITS цифр (у 14 стран: AC, AD, CK, FK, FO, GL, NC, NF,
 *     PM, SH, TA, TK, TV, WF — 4–6 цифр) от числа не отличима и проверяется только с кодом страны.
 * (б) Скорость: «992»×200, 100 000 девяток, 1 МБ смеси — линейно, без падения.
 * (в) Ложные срабатывания — только по списку исключений.
 */
import { describe, expect, it } from "vitest";
import { getCountries, getExampleNumber, type CountryCode, type Examples } from "libphonenumber-js";
import mobileExamples from "libphonenumber-js/mobile/examples";
import parsePhoneNumberMax from "libphonenumber-js/max";
import {
  GROUP_PHONE_PLACEHOLDER,
  HIDDEN_TEXT,
  PHONE_MIN_DIGITS,
  hidePhonesCompletely,
  maskPhonesInText,
  propertyTextFor,
  textHasPhone,
} from "../src/lib/phoneTextMask.js";

const SEPARATORS = [" ", "-", ".", "(", ")", "/", ";", "'", '"', "+", "=", "#", "[", "]", "{", "}", "<", ">", "·", "‧", "\n", " ", "​", "_", "*", "|", ":", "~", "、", "٫", "،", ", "];
const ARABIC = "٠١٢٣٤٥٦٧٨٩";
const FULLWIDTH = "０１２３４５６７８９";

/** Цифры номера разбиты по 2–3, как пишут люди. */
function chunks(digits: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < digits.length; ) {
    const n = (out.length % 2 === 0) ? 3 : 2;
    out.push(digits.slice(i, i + n));
    i += n;
  }
  return out;
}

function variants(national: string, international: string, e164: string, cc: string): string[] {
  const nsn = e164.slice(1 + cc.length);
  const forms = [international, e164, `00${cc}${nsn}`, `810${cc}${nsn}`, `011 ${cc} ${nsn}`, `+${cc} (${nsn.slice(0, 2)}) ${nsn.slice(2)}`];
  if (national.replace(/\D/g, "").length >= PHONE_MIN_DIGITS) forms.push(national);
  const allDigits = `${cc}${nsn}`;
  for (const sep of SEPARATORS) forms.push(`+${chunks(allDigits).join(sep)}`);
  forms.push(`<b>+${allDigits.slice(0, 3)}</b> ${allDigits.slice(3)}`);
  forms.push(`+${cc}<i>${nsn.slice(0, 2)}</i><a href="tg://user?id=1">${nsn.slice(2)}</a>`);
  forms.push([...`+${allDigits}`].map((c) => (/\d/.test(c) ? `${c}️⃣` : c)).join(""));
  forms.push(`+${allDigits}`.replace(/\d/g, (d) => ARABIC[Number(d)]));
  forms.push(`+${allDigits}`.replace(/\d/g, (d) => FULLWIDTH[Number(d)]));
  forms.push(`+${allDigits}`.replace(/0/g, "О").replace(/3/g, "З").replace(/1/g, "l"));
  return forms;
}

function wrappers(phone: string): string[] {
  return [
    phone,
    `Звоните по номеру ${phone}, хозяин ждёт.`,
    `Барои маълумот ба рақами ${phone} занг занед, лутфан.`,
    `<p>Контакт: ${phone}</p>`,
  ];
}

const COUNTRIES = getCountries();

describe("(а) каждая страна libphonenumber-js — номер найден и закрыт во всех записях", () => {
  it("стран не меньше 240", () => {
    expect(COUNTRIES.length).toBeGreaterThanOrEqual(240);
  });

  const CITY = [
    "+992 37 221 45 67", "+992 3422 6 12 34", "+992 3322 2 34 56", "+7 495 123-45-67", "+7 812 312-45-67",
    "+7 727 250 12 34", "+998 71 233 45 67", "+996 312 62 12 34", "+44 20 7946 0958", "+44 161 496 0123",
    "+1 212 555 0123", "+1 415 555 0132", "+49 30 12345678", "+33 1 42 68 53 00", "+90 212 345 67 89",
    "+93 20 220 1234", "+98 21 2212 3456", "+86 10 6552 9988", "+91 11 2345 6789", "+39 06 1234 5678",
    "+34 91 123 45 67", "+81 3 1234 5678", "+82 2 312 3456", "+61 2 9876 5432", "+55 11 3456 7890",
    "+20 2 2345 6789", "+966 11 234 5678", "+380 44 123 4567", "+375 17 123-45-67",
  ];
  it("городские номера — настоящие городские (FIXED_LINE по libphonenumber)", () => {
    for (const n of CITY) expect(parsePhoneNumberMax(n)?.getType(), n).toMatch(/^FIXED_LINE/);
  });

  const mobile = COUNTRIES.map((country) => getExampleNumber(country as CountryCode, mobileExamples as unknown as Examples));
  const city = CITY.map((n) => parsePhoneNumberMax(n));
  for (const [label, examples] of [["мобильный", mobile], ["городской", city]] as const) {
    it(`${label}: все страны, все записи`, () => {
      const leaks: string[] = [];
      let checked = 0;
      for (const example of examples) {
        if (!example) continue;
        const country = example.country ?? example.countryCallingCode;
        const forms = variants(example.formatNational(), example.formatInternational(), example.number, example.countryCallingCode);
        for (const form of forms) {
          for (const text of wrappers(form)) {
            checked++;
            const group = hidePhonesCompletely(text);
            const privateMasked = maskPhonesInText(text, { context: "private", viewerCanSee: false });
            const nsnDigits = example.nationalNumber;
            // В группе: ни одной цифры номера подряд длиннее 3 и детектор срабатывает.
            const groupDigits = group.replace(/<[^>]+>/g, "").replace(/[^\p{Nd}]/gu, "");
            if (!textHasPhone(text) || groupDigits.length >= 4 || !group.includes(GROUP_PHONE_PLACEHOLDER)) leaks.push(`${country} group: ${JSON.stringify(text)} → ${JSON.stringify(group)}`);
            // В личке без права: видны не больше трёх последних цифр.
            const visible = privateMasked.replace(/<[^>]+>/g, "").replace(/[^\p{Nd}]/gu, "");
            if (visible.length > 3 && nsnDigits.length > 3) leaks.push(`${country} private: ${JSON.stringify(text)} → ${JSON.stringify(privateMasked)}`);
          }
        }
      }
      expect(checked).toBeGreaterThan(label === "мобильный" ? 10_000 : 1_000);
      expect(leaks.slice(0, 20)).toEqual([]);
    });
  }
});

describe("(а) трудные записи номера", () => {
  const cases = [
    "00992931234567", "810992931234567", "992931234567992931234568",
    "93;123;45;67", "93'123'45'67", '93"123"45"67', "93=123=45=67", "93#123#45#67", "93[123]45{67}", "93<123>45·67",
    "<b>93</b> 123 45 67", "9️⃣3️⃣1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣", "93\n123\n45\n67", "Алишер 9312••567",
    "+992 931 234 567 $", "931 234 567 сом", "93 123 45 67 сомони", "01.02.93 123 45 67", "93 1O2 34 56", "9З 1l2 З4 56",
    "93 позвоните 123 45 67", "9 3 1 2 3 4 5 6 7", "93 · 123 · 45 · 67", "5/9 3/12 45/67",
  ];
  for (const text of cases) {
    it(`закрыт: ${JSON.stringify(text)}`, () => {
      expect(textHasPhone(text)).toBe(true);
      expect(hidePhonesCompletely(text).replace(/[^\p{Nd}]/gu, "").length).toBeLessThan(4);
    });
  }
});

describe("(б) скорость — линейно, без падения", () => {
  const timed = (text: string) => {
    hidePhonesCompletely("разогрев 93 123 45 67");
    // Лучший из трёх: меряем алгоритм, а не соседние процессы прогона (в параллельном прогоне один
    // замер давал 60 мс при 20 мс в одиночку). Квадратичный разбор не уложится ни в один из трёх.
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      hidePhonesCompletely(text);
      textHasPhone(text);
      maskPhonesInText(text, { context: "private", viewerCanSee: false });
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };
  // Порог с десятикратным запасом: в одиночку прогон идёт 10–20 мс, на занятой машине до 60 мс, а квадратичный
  // разбор 20 000+ знаков занял бы секунды. Порог ловит именно его, а не нагрузку соседних прогонов.
  const LIMIT = 500;
  it("«992»×200", () => expect(timed("992".repeat(200))).toBeLessThan(LIMIT));
  it("100 000 девяток", () => expect(timed("9".repeat(100_000))).toBeLessThan(LIMIT));
  it("1 МБ смеси цифр и разделителей", () => expect(timed(Array.from({ length: 1 << 20 }, (_, i) => "93 -.;(+)"[i % 9]).join(""))).toBeLessThan(LIMIT));
  it("20 000 знаков «9 9 9 …» (на этом медленна сама libphonenumber)", () => expect(timed("9 ".repeat(10_000))).toBeLessThan(LIMIT));
  it("длинный текст: хвост сверх предела с цифрами закрыт целиком", () => {
    const text = `${"а".repeat(20_000)} 93 123 45 67`;
    expect(textHasPhone(text)).toBe(true);
    expect(hidePhonesCompletely(text)).toContain(HIDDEN_TEXT);
    expect(hidePhonesCompletely(text)).not.toMatch(/\d/);
  });
});

describe("(в) ложные срабатывания — только по списку исключений", () => {
  const clean = [
    "заявка №12345678", "ID 1234567", "ОБ-1234", "версия 1.2.3.4.5", "ИНН/лицевой счёт 1234567",
    "30.11.2026 14:30", "2026-11-30T14:30:00.000Z", "Показ 14:30–16:00",
    "7 300 000.50 сомони", "1 200 000 сомони", "$ 120 000", "120 000 USD", "бюджет 450 000 - 600 000 сом", "от 450 000 до 600 000 смн",
    "ОБ-1234 · 3 комн · 85 м² · 5/9 эт · 650 000 сом", "Показ 14:30–16:00, 5/18, 120 м²", "ОБ-1234, ОБ-1235, ОБ-1236",
    "c989f3b6-24fc-45ad-8851-173ef75cc54b", "Здравствуйте, Ольга! Квартира 3 комнаты, 2 санузла",
  ];
  for (const text of clean) {
    it(`не номер: ${JSON.stringify(text)}`, () => {
      expect(textHasPhone(text)).toBe(false);
      expect(hidePhonesCompletely(text)).toBe(text);
    });
  }
});

describe("слой 1: свободный текст объекта", () => {
  const director = { surface: "telegram-private", permissions: new Set(["properties.viewOwners"]) };
  const agent = { surface: "telegram-private", permissions: new Set<string>() };
  const groupDirector = { surface: "telegram-group", permissions: new Set(["properties.viewOwners"]) };
  const text = "Квартира у парка, хозяин Алишер 93 123 45 67, звонить после 18:00";
  it("в группе — «[текст скрыт]» целиком у всех, включая директора", () => expect(propertyTextFor(text, groupDirector)).toBe(HIDDEN_TEXT));
  it("в личке без права — «[текст скрыт]» целиком, не по кускам", () => expect(propertyTextFor(text, agent)).toBe(HIDDEN_TEXT));
  it("в личке с правом properties.viewOwners — как есть", () => expect(propertyTextFor(text, director)).toBe(text));
  it("чистый текст проходит всем", () => expect(propertyTextFor("Квартира у парка, 3 комнаты", groupDirector)).toBe("Квартира у парка, 3 комнаты"));
});
