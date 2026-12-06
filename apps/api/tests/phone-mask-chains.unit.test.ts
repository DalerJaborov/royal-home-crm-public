/**
 * (30.11.2026): детектор номера считает цифры только в ЦЕПОЧКЕ — слово из 2+ букв её рвёт.
 * Прежнее окно «7 цифр в 40 знаках» принимало обычное описание объекта за номер
 * («3-комнатная, 2 санузла, 9 этаж из 16, дом 2019 года» → «[текст скрыт]», в группе «••• комнаты»).
 * Детектор — apps/api/src/lib/phoneTextMask.ts.
 *
 * Описания ниже собраны по образцу 140 настоящих описаний прода (чтение 30.11.2026: 0 срабатываний,
 * номеров в них нет) — сами тексты прода в репозиторий не кладём.
 */
import { describe, expect, it } from "vitest";
import {
  GROUP_PHONE_PLACEHOLDER,
  HIDDEN_TEXT,
  hidePhonesCompletely,
  maskPhonesInText,
  propertyTextFor,
  textHasPhone,
} from "../src/lib/phoneTextMask.js";
import { sanitizeAssistantReply } from "../src/telegram/assistantReply.js";

const group = { context: "group", viewerCanSee: false } as const;
const privateNoRight = { context: "private", viewerCanSee: false } as const;
const viewerGroup = { surface: "telegram-group", permissions: new Set<string>() };
const agentPrivate = { surface: "telegram-private", permissions: new Set<string>() };
const digitsOf = (s: string) => s.replace(/[^\p{Nd}]/gu, "");

describe("описание объекта — не номер", () => {
  const reviewer = [
    "Продаётся 3-комнатная квартира, 2 санузла, 9 этаж из 16, дом 2019 года.",
    "2 комнаты, 1 санузел, 5 этаж, 1985 год",
    "Дом 2015 года, ремонт 2020 и 2023",
    "120/80/15",
    "Рядом школа №45, садик №12, маршрутки 8, 18, 22, 33",
    "100 м, 200 м, 300 м",
    "Показ 30.11.2026 14:30–16:00",
    "Показы: 10:00, 11:30, 14:00, 16:30",
    "цены: 450 000, 520 000, 610 000 сом",
    "ИНН/лицевой счёт 1234567",
  ];
  for (const text of reviewer) {
    it(`«${text}»`, () => {
      expect(textHasPhone(text)).toBe(false);
      expect(hidePhonesCompletely(text)).toBe(text);
      expect(sanitizeAssistantReply(text, true)).toBe(text);
      expect(propertyTextFor(text, viewerGroup)).toBe(text);
      expect(propertyTextFor(text, agentPrivate)).toBe(text);
    });
  }

  const realistic = [
    "Продаётся 3-комнатная квартира площадью 85 м², расположенная на 9 этаже 16-этажной новостройки в 82 мкр. Цена составляет 1 250 000 с.",
    "Продается 2-комнатная квартира общей площадью 64,5 м² в районе Сино. Стоимость объекта составляет 780 000 с.",
    "Двухэтажный дом площадью 240 м² расположен в Варзобском районе, участок 6 соток. Цена: 2 100 000 с.",
    "1-комнатная квартира площадью 42 м² на 3/9 этаже, ремонт 2021 года. Цена объекта составляет 450 000 с.",
    "Объект расположен на 12 этаже 18-этажного дома, 4 комнаты, 2 санузла, 2 балкона, 150 м².",
    "Квартира 3 комнаты, 5/9 этаж, 120/80/15, дом 1985 года, капремонт 2019 и 2023.",
    "Жилье находится в 103 микрорайоне, рядом школа №45 и садик №12, остановка маршруток 8, 18, 22, 33.",
    "Адрес: проспект Рудаки, 185. Цена: 1 750 000 с.",
    "Цена предложения составляет 1234567.",
    "Стоимость недвижимости составляет 3 400 000 с., торг уместен.",
    "Показ 30.11.2026 с 14:30–16:00, второй показ 01.12.2026 в 10:00.",
    "Показы: 10:00, 11:30, 14:00, 16:30 — звоните агенту через CRM.",
    "Цены по этажам: 450 000, 520 000, 610 000 сом.",
    "Бюджет 450 000 – 600 000 сомони, первый взнос 30%.",
    "Площадь 98,6 кв.м, кухня 14 м², потолки 3 м, до метро 300 м.",
    "Новостройка 2024 года, сдача в 2026, 16 этажей, 2 лифта, паркинг на 120 мест.",
    "Квартира 2к, 4/12 эт, 68 м2, евроремонт, 85 000 $.",
    "Хонаи 3-ҳуҷрагӣ, 9 ошёна аз 16, масоҳат 92 м², нарх 980 000 сомонӣ.",
    "Хонаи 2-ҳуҷрагӣ дар ноҳияи Сино, 5/9, соли 2018, нарх 640 000 смн.",
    "Дом на участке 8 соток, 5 комнат, 2 санузла, гараж на 2 машины, 2015 год постройки.",
    "Офис 45 м² на 1 этаже, отдельный вход, аренда 6 000 сом в месяц.",
    "Магазин 120 м², первая линия, 2 входа, цена 1 900 000 с.",
    "Квартира у парка, 3 комн., 7/10, 105 м², 2 санузла, 1 кладовая, 2 балкона.",
    "Срок сдачи: IV квартал 2026 г. Рассрочка до 24 месяцев, взнос от 30 000 $.",
    "ОБ-1234 · 3 комн · 85 м² · 5/9 эт · 650 000 сом",
    "Объект находится в 34-м микрорайоне, остановка 5 мин, школа 10 мин.",
    "Квартира на 11 этаже 14-этажного дома, вид на горы, 2 комнаты, 74 м².",
    "Цена: 1 000 000 с. Документы готовы, ипотека 12% годовых на 15 лет.",
    "Сдаётся 1-комнатная, 38 м², 2/5, 2 500 сом/мес, депозит 2 500 сом.",
    "Двухуровневая квартира 190 м², 15-16 этажи, 4 спальни, 3 санузла, 2022 год.",
  ];
  it("30 реалистичных описаний — ни одного срабатывания", () => {
    expect(realistic).toHaveLength(30);
    const hits = realistic.filter((text) => textHasPhone(text));
    expect(hits).toEqual([]);
    for (const text of realistic) expect(propertyTextFor(text, viewerGroup), text).toBe(text);
  });

  it("цена с неразрывным пробелом («1 250 000 с.») — тоже сумма", () => {
    expect(textHasPhone("Цена: 1 250 000 с.")).toBe(false);
  });

  it("описание с настоящим номером — срабатывает", () => {
    const text = "3-комнатная, 5/9 этаж, 120 м², 2019 года. Собственник: 93 555 12 34.";
    expect(textHasPhone(text)).toBe(true);
    expect(propertyTextFor(text, viewerGroup)).toBe(HIDDEN_TEXT);
    expect(digitsOf(hidePhonesCompletely(text).split("Собственник")[1])).toBe("");
  });

  it("ответ в группе с описанием не превращается в «••• комнаты»", () => {
    const text = "3 комнаты, 2 санузла, 9 этаж из 16, дом 2019 года";
    expect(sanitizeAssistantReply(text, true)).toBe(text);
  });
});

describe("метка снимает только число до 8 цифр, не похожее на номер", () => {
  for (const text of ["№ 935551234", "id 935551234", "ОБ-935551234", "версия 93.555.12.34", "ID: 93 555 12 34", "заявка №123456789"]) {
    it(`«${text}» — номер, закрыт целиком (и код оператора тоже)`, () => {
      expect(textHasPhone(text)).toBe(true);
      expect(digitsOf(hidePhonesCompletely(text))).toBe("");
      expect(digitsOf(maskPhonesInText(text, privateNoRight)).length).toBeLessThanOrEqual(3);
    });
  }
  for (const text of ["№ 45", "ОБ-000104", "ID 1234567", "ИНН 12345678", "счёт 1234567"]) {
    it(`«${text}» — не номер`, () => expect(textHasPhone(text)).toBe(false));
  }
});

describe("буквы, вклеенные между цифрами", () => {
  for (const text of ["93a555a12a34", "тел93555еще1234", "ҳ93ҳ555ҳ12ҳ34", "9x3x5x5x5x1x2x3x4", "9a3b5c5d5e1f2g3h4"]) {
    it(`«${text}»`, () => {
      expect(textHasPhone(text)).toBe(true);
      expect(digitsOf(hidePhonesCompletely(text))).toBe("");
    });
  }
  it("код из букв и цифр, не похожий на номер, — не номер", () => {
    expect(textHasPhone("zq08382727x")).toBe(false);
    expect(textHasPhone("https://example.com/AgACAgIAAxkBAAIB3mVh5c9x8y7z6w5v4u3t2s1r0q")).toBe(false);
  });
});

describe("номер словами", () => {
  const cases = [
    "девять три пять пять пять один два три четыре",
    "Звоните: девяносто три пятьсот пятьдесят пять двенадцать тридцать четыре",
    "нӯҳ се панҷ панҷ панҷ як ду се чор",
    "рақам: навад се панҷсаду панҷоҳу панҷ дувоздаҳ сию чор",
    "nine three five five five one two three four",
    "93 пять пять пять 12 34",
  ];
  for (const text of cases) {
    it(`«${text}»: группа и личка без права — закрыто`, () => {
      expect(textHasPhone(text)).toBe(true);
      const g = hidePhonesCompletely(text);
      const p = maskPhonesInText(text, privateNoRight);
      expect(g).toContain(GROUP_PHONE_PLACEHOLDER);
      expect(digitsOf(g)).toBe("");
      expect(p).not.toMatch(/пять пять|панҷ панҷ|five five/);
    });
  }
  it("обычный текст с числительными — не номер", () => {
    for (const text of ["Три комнаты, два балкона, пять минут до метро", "Се ҳуҷра, ду балкон, панҷ дақиқа то бозор", "один-два раза в неделю"]) {
      expect(textHasPhone(text), text).toBe(false);
    }
  });
});

describe("мелочи разбора", () => {
  for (const text of ["₉₃₅₅₅₁₂₃₄", "⁹³⁵⁵⁵¹²³⁴", "⑨③⑤⑤⑤①②③④"]) {
    it(`над/подстрочные и обведённые цифры: «${text}»`, () => {
      expect(textHasPhone(text)).toBe(true);
      expect(hidePhonesCompletely(text)).toBe(GROUP_PHONE_PLACEHOLDER);
    });
  }
  it("номер, разорванный одним словом, закрыт целиком (код оператора тоже)", () => {
    for (const text of ["93 позвоните 555 12 34", "935 звоните 551234"]) {
      expect(digitsOf(hidePhonesCompletely(text)), text).toBe("");
    }
  });
  it("«+992… @•••••» (ник рядом уже закрыт) — номер закрыт и маской журналов", async () => {
    const { maskPhoneNumbersInText } = await import("../src/lib/clientPhone.js");
    const text = "Прошу оператора +992910044995 @••••• t.me/•••••";
    expect(maskPhoneNumbersInText(text)).not.toContain("992910044995");
    expect(hidePhonesCompletely(text)).not.toMatch(/\d{4}/u);
  });
  it("«Рудаки 45, тел. +992 93 555 12 34» — дом не закрыт", () => {
    expect(hidePhonesCompletely("Рудаки 45, тел. +992 93 555 12 34")).toBe(`Рудаки 45, тел. ${GROUP_PHONE_PLACEHOLDER}`);
  });
  it("номер, разложенный по «часам» или «метрам», — номер", () => {
    for (const text of ["9:35 5:51 2:34", "93 м 555 м 12 м 34 м", "93, 555, 12, 34", "935/551/234"]) {
      expect(textHasPhone(text), text).toBe(true);
    }
  });
  it("скорость: 20 000 знаков описаний и числительных — линейно", () => {
    const text = "три комнаты, 5/9 этаж, 120 м², 2019 года, девять ".repeat(400).slice(0, 20_000);
    // Лучший из трёх замеров — алгоритм, а не нагрузка соседних процессов прогона.
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      textHasPhone(text);
      hidePhonesCompletely(text);
      best = Math.min(best, performance.now() - t0);
    }
    // Запас десятикратный: квадратичный разбор занял бы секунды, нагрузка соседних прогонов — десятки мс.
    expect(best).toBeLessThan(500);
  });
});

describe("журнал ошибок: служебные цифры — не номер, номер — номер (свод с облачным test:api, 06.12.2026)", () => {
  it("имя миграции, метка времени, чат-группа, якорь строки и id в журнале остаются как есть", async () => {
    const { maskPhoneNumbersInText } = await import("../src/lib/clientPhone.js");
    for (const text of [
      "нет колонок в Settings (миграция 20261108090000?) — беру умолчания",
      "Мульти-1765012345678-0 не создан",
      "чат -1001234567841 переехал в супергруппу",
      "см. apps/api/src/lib/x.ts#L2286-L2364",
      "Хостинг 61842904 не ответил",
    ]) expect(maskPhoneNumbersInText(text), text).toBe(text);
  });
  it("номер рядом со служебными цифрами закрыт", async () => {
    const { maskPhoneNumbersInText } = await import("../src/lib/clientPhone.js");
    const text = "миграция 20261108090000, клиент +992 93 123 45 67";
    const out = maskPhoneNumbersInText(text);
    expect(out).toContain("20261108090000");
    expect(out).not.toMatch(/93[\s-]*123[\s-]*45[\s-]*67/u);
  });
});
