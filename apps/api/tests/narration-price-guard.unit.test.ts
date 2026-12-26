import { describe, expect, it } from "vitest";
import { narrationFactWarnings, narrationPriceMismatchText, narrationSpokenPrice, numberToWords, spokenNumeralWord, tajikCardinal } from "@royal-home/shared";

/**
 * ЦЕНА В ГОЛОСЕ = ЦЕНА В КАРТОЧКЕ (26.12.2026). Суммы — живые случаи недели: агент просил «279-а 1 миллиону 290 ҳазор
 * озвучка кунед, пост кунед», текст уходил в озвучку с новой ценой, а карточка, сайт и подпись оставались со старой.
 */
const tjs = (price: number) => ({ price: String(price), currency: "TJS" });
const status = (text: string, price: number) => narrationSpokenPrice(text, tjs(price)).status;

describe("цена, названная в тексте озвучки", () => {
  it("живые случаи 26.12: карточка со старой ценой — отказ, с новой — можно", () => {
    const cases: Array<[string, number, number]> = [
      ["Квартира фурӯхта мешавад. Нархаш 1 миллиону 480 ҳазор сомонӣ.", 1_500_000, 1_480_000],
      ["Нархи хона як миллиону бист ҳазор сомонӣ.", 1_022_000, 1_020_000],
      ["Нарх: панҷсаду бисту ҳафт ҳазор сомонӣ.", 525_000, 527_000],
      ["279-а 1 миллиону 290 ҳазор озвучка кунед, пост кунед", 1_292_000, 1_290_000],
      ["Нархаш 1 миллиону 363 ҳазор", 1_400_000, 1_363_000],
      ["Цена один миллион двести девяносто тысяч сомони.", 1_292_000, 1_290_000],
      ["Цена 1 290 000 сомони", 1_292_000, 1_290_000],
      ["Стоимость 1,29 млн сомони", 1_292_000, 1_290_000],
      ["Стоит 1.290.000 сомони", 1_292_000, 1_290_000],
      ["Продаётся квартира за 527 тыс. сомони", 525_000, 527_000],
      ["Нархаш яку ним миллион сомонӣ", 1_480_000, 1_500_000],
      ["Цена полтора миллиона сомони", 1_480_000, 1_500_000],
      ["Нарх 1290000", 1_292_000, 1_290_000],
      ["Нархаш панчсаду бисту хафт хазор сомони", 525_000, 527_000],
    ];
    for (const [text, card, spoken] of cases) {
      expect(narrationSpokenPrice(text, tjs(card)), text).toMatchObject({ status: "MISMATCH", spoken, card });
      expect(status(text, spoken), text).toBe("MATCH");
    }
  });

  it("любая цена, собранная самой CRM, узнаётся на обоих языках (иначе сторож остановил бы свои же тексты)", () => {
    const prices = [9_500, 45_000, 85_000, 100_000, 101_000, 113_000, 213_000, 230_000, 333_000, 419_000, 527_000, 600_000, 999_000, 1_000_000, 1_001_000,
      1_013_500, 1_020_000, 1_100_000, 1_111_111, 1_230_000, 1_290_000, 1_363_000, 2_000_000, 2_530_750, 12_345_678, 19_019_019];
    for (let i = 1; i < 400; i++) prices.push(i * 7_919);
    for (const price of prices) {
      expect(status(`Дар Сино фурӯхта мешавад. Нархаш ${tajikCardinal(price)} сомонӣ. Занг занед.`, price), `${price} тадж.`).toBe("MATCH");
      expect(status(`Продаётся квартира. Цена ${numberToWords(price, "ru")} сомони. Звоните.`, price), `${price} рус.`).toBe("MATCH");
      expect(status(`Нархаш ${tajikCardinal(price)} сомонӣ.`, price + 1_000), `${price} тадж. чужая`).toBe("MISMATCH");
      expect(status(`Цена ${numberToWords(price, "ru")} сомони.`, price + 1_000), `${price} рус. чужая`).toBe("MISMATCH");
    }
  });

  it("числа, которые ценой не являются, тексту не мешают", () => {
    for (const text of [
      "Продаётся трёхкомнатная квартира, шестьдесят четыре метра, пятый этаж из девяти.",
      "Хонаи сеҳуҷрагӣ, ошёнаи панҷум, шасту чор метри мураббаъ. Дар наздикӣ боғча ва мактаб.",
      "Рядом детский сад, школа и парк. Дом сдан в 2027 году. Звоните: 92 777 00 11.",
      "Занг занед: +992 92 777 00 11 ё 927770011.",
      "ОБ-279. Ҳудуд 64 м², ошёнаи 5 аз 12.",
      "ЖК Миллениум, сдача в 2027 году, 5 минут до центра.",
    ]) expect(status(text, 1_290_000), text).toBe("NONE");
  });

  it("не уверены — не отказ, а «покажите человеку»: взнос, рассрочка, за метр, старая цена, мелкая сумма", () => {
    for (const text of [
      "Первоначальный взнос 300 000 сомони.",
      "Дар як моҳ 5 ҳазор сомонӣ.",
      "Цена 12 000 сомони за квадратный метр.",
      "Коммунальные 200 сомони.",
      "Цена снижена с 1 350 000 до 1 290 000 сомони.",
    ]) expect(status(text, 1_290_000), text).toBe("UNSURE");
    // «Миллион двести» — и 1 000 200, и 1 200 000: подходит любое прочтение; не подходит ни одно — отказ.
    expect(status("Цена миллион двести сомони", 1_200_000)).toBe("MATCH");
    expect(status("Нархаш як миллиону дусад", 1_200_000)).toBe("MATCH");
    expect(status("Цена миллион двести сомони", 1_300_000)).toBe("MISMATCH");
  });

  it("долларовая карточка сверяется в сомони по курсу; курса нет — человеку, а не отказ; цены в карточке нет — отказ", () => {
    const usd = { price: "61000", currency: "USD", usdToTjs: 9.25 };
    expect(narrationSpokenPrice("Нархаш панҷсаду шасту чор ҳазор сомонӣ", usd).status).toBe("MATCH");
    expect(narrationSpokenPrice("Цена 560 000 сомони", usd)).toMatchObject({ status: "MISMATCH", spoken: 560_000, card: 564_000 });
    expect(narrationSpokenPrice("Цена 560 000 сомони", { price: "61000", currency: "USD" }).status).toBe("UNSURE");
    expect(narrationSpokenPrice("Цена 560 000 сомони", { price: null, currency: "TJS" })).toMatchObject({ status: "MISMATCH", card: null });
    expect(narrationSpokenPrice("Нарх бо мувофиқа.", { price: null, currency: "TJS" }).status).toBe("NONE");
  });

  it("отказ называет обе цены и говорит, что сделать", () => {
    const text = narrationPriceMismatchText({ status: "MISMATCH", spoken: 1_290_000, card: 1_292_000 });
    expect(text).toMatch(/1.290.000/u);
    expect(text).toMatch(/1.292.000/u);
    expect(text).toMatch(/сначала поменяйте цену/iu);
  });

  it("слово-число с таджикской связкой и без таджикских букв", () => {
    for (const [word, value] of [["дусаду", 200], ["сиву", 30], ["панҷоҳу", 50], ["хафту", 7], ["яксаду", 100], ["чилу", 40]] as const) expect(spokenNumeralWord(word), word).toEqual({ value });
    expect(spokenNumeralWord("ҳазору")).toEqual({ scale: 1000 });
    expect(spokenNumeralWord("миллиону")).toEqual({ scale: 1_000_000 });
    expect(spokenNumeralWord("квартира")).toBeNull();
  });
});

describe("другие факты в тексте против карточки — предупреждение, не отказ", () => {
  const facts = { rooms: 3, floor: 5, areaSqm: "64", district: "Сино" };
  const fields = (text: string) => narrationFactWarnings(text, facts, ["Сино", "Фирдавсӣ", "Исмоили Сомонӣ", "Шоҳмансур"]).map((w) => w.field);
  it("совпало — молчим", () => {
    expect(fields("Трёхкомнатная квартира в районе Сино, пятый этаж, шестьдесят четыре квадратных метра.")).toEqual([]);
    expect(fields("Хонаи сеҳуҷрагӣ дар Сино, ошёнаи панҷум, 64 м².")).toEqual([]);
    expect(fields("До остановки 200 метров, кухня 12 метров.")).toEqual([]);
  });
  it("не совпало — называем поле, что в тексте и что в карточке", () => {
    expect(fields("Двухкомнатная квартира, 7 этаж, 80 м².").sort()).toEqual(["areaSqm", "floor", "rooms"]);
    expect(fields("Хонаи чорҳуҷрагӣ, ошёнаи ҳафтум.").sort()).toEqual(["floor", "rooms"]);
    expect(fields("Квартира в районе Фирдавси.")).toEqual(["district"]);
    expect(narrationFactWarnings("Двухкомнатная квартира", facts, [])).toEqual([{ field: "rooms", label: "комнат", spoken: "2", card: "3" }]);
  });
});

describe("слитно и сокращённо — как пишут в чате", () => {
  it.each(["Нархаш 1миллиону 290 ҳазор сомонӣ.", "Нархаш 1 миллиону 290 хазор сомони.", "Цена 1млн 290тыс сомони.", "Цена 1,29 млн сомони."])("%s", (script) => {
    expect(narrationSpokenPrice(script, { price: "1290000", currency: "TJS" }).status).toBe("MATCH");
    expect(narrationSpokenPrice(script, { price: "1292000", currency: "TJS" })).toMatchObject({ status: "MISMATCH", spoken: 1290000 });
  });
});
