import { describe, expect, it } from "vitest";
import { buildChatInterest, readOperatorMemory } from "../src/lib/chatInterest.js";

/**
 * ПОДПИСЬ БЕЗЫМЯННОГО ЧАТА ИЗ ПАМЯТИ ОПЕРАТОРА (владелец 24.12.2026: «почему чаты приходят без имени»).
 * С ноября бот пишет собранное в `leadOnlyPending` (версия 2), а подпись читала только `leadDraft`: список писал
 * «Без имени», хотя роль, комнаты и район были известны. Примеры обезличены.
 */
const op = (role: string, details: Record<string, string> = {}, extra: Record<string, unknown> = {}) =>
  ({ version: 2, role, details, updatedAt: "2026-10-01T00:00:00.000Z", ...extra });

describe("подпись из памяти оператора", () => {
  it("покупатель: «Ищет 2к · Сино» и бюджет отдельной строкой", () => {
    const r = buildChatInterest({ operator: op("buyer", { rooms: "2", district: "Сино", budget: "650000" }) });
    expect(r).toEqual({ title: "Ищет 2к · Сино", budget: "до 650 тыс.", badge: "2к", kind: "buy" });
  });

  it("продавец: «Продаёт 3к · Шохмансур», цена словами клиента", () => {
    const r = buildChatInterest({ operator: op("seller", { rooms: "3-комнатная", district: "Шохмансур", price: "$55 000" }) });
    expect(r).toEqual({ title: "Продаёт 3к · Шохмансур", budget: "55 тыс. $", badge: "3к", kind: "sell" });
  });

  it("продавец вне зоны: «Продаёт · Хисор»", () => {
    const r = buildChatInterest({ operator: op("seller", {}, { outOfArea: true, place: "Хисор" }) });
    expect(r?.title).toBe("Продаёт · Хисор");
  });

  it("аренда и работа", () => {
    expect(buildChatInterest({ operator: op("rent") })?.title).toBe("Ищет аренду");
    expect(buildChatInterest({ operator: op("rent", { rooms: "1", district: "Фирдавси" }) })?.title).toBe("Ищет аренду · 1к · Фирдавси");
    expect(buildChatInterest({ operator: op("job") })).toEqual({ title: "Ищет работу", budget: null, badge: null, kind: "job" });
  });

  it("объект разговора: «Спрашивает №256 · 2к · ориентир», без ориентира — район", () => {
    const property = { shortId: 256, rooms: 2, landmark: "Дом печати", districtName: "Сино", type: "APARTMENT" };
    expect(buildChatInterest({ operator: op("buyer_property"), property })).toEqual(
      { title: "Спрашивает №256 · 2к · Дом печати", budget: null, badge: "2к", kind: "buy" });
    expect(buildChatInterest({ property: { ...property, landmark: null } })?.title).toBe("Спрашивает №256 · 2к · Сино");
    expect(buildChatInterest({ property: { ...property, landmark: null, type: "LAND", rooms: null } })).toMatchObject({ title: "Спрашивает №256 · участок · Сино", badge: "Уч." });
  });

  it("длинный ориентир не растягивает подпись — вместо него район (мелочь подписей, 24.12)", () => {
    const property = { shortId: 31, rooms: 2, landmark: "напротив бывшего кинотеатра у большого рынка", districtName: "Сино", type: "APARTMENT" };
    expect(buildChatInterest({ property })?.title).toBe("Спрашивает №31 · 2к · Сино");
  });

  it("голое место без «Ищет/Продаёт» — не подпись (раньше в списке стояло просто «Вахдат»)", () => {
    expect(buildChatInterest({ draft: { districtName: "Вахдат" } })).toBeNull();
    expect(buildChatInterest({ operator: op("unknown", { district: "Вахдат" }) })).toBeNull();
    expect(buildChatInterest({ operator: op("unknown", {}, { place: "Россия" }) })).toBeNull();
    expect(buildChatInterest({ operator: op("buyer", { district: "Вахдат" }) })?.title).toBe("Ищет · Вахдат");
  });

  it("у продавца и соискателя объект рекламы подпись не перебивает", () => {
    const property = { shortId: 7, rooms: 2, landmark: null, districtName: "Сино", type: "APARTMENT" };
    expect(buildChatInterest({ operator: op("seller", { rooms: "3", district: "Зарафшон" }), property })?.title).toBe("Продаёт 3к · Зарафшон");
    expect(buildChatInterest({ operator: op("job"), property })?.title).toBe("Ищет работу");
  });

  it("память старше суток читается (подпись — про то, о чём писали, а не про текущий ход)", () => {
    const r = buildChatInterest({ operator: op("buyer", { rooms: "1" }, { updatedAt: "2026-01-01T00:00:00.000Z" }) });
    expect(r?.title).toBe("Ищет 1к");
  });

  it("память оператора главнее старого leadDraft; пустая роль — прежний расчёт", () => {
    const draft = { intent: "buy", rooms: 1, districtName: "Старый" };
    expect(buildChatInterest({ draft, operator: op("seller", { rooms: "4", district: "Новый" }) })?.title).toBe("Продаёт 4к · Новый");
    expect(buildChatInterest({ draft, operator: op("unknown") })?.title).toBe("Ищет 1к · Старый");
    expect(buildChatInterest({ operator: { version: 1, scenario: "seller" } })).toBeNull();
    expect(buildChatInterest({ operator: "мусор" })).toBeNull();
  });
});

describe("замечания ревью 24.12.2026", () => {
  const property = { shortId: 256, rooms: 2, landmark: "Дом печати", districtName: "Сино", type: "APARTMENT" };

  it("номер в месте, районе, ориентире не проходит ни в одно поле подписи", () => {
    const fields = (r: ReturnType<typeof buildChatInterest>) => JSON.stringify(r);
    expect(fields(buildChatInterest({ operator: op("seller", {}, { place: "тел 93 123 45 67" }) }))).not.toMatch(/123\D?45\D?67/);
    expect(fields(buildChatInterest({ operator: op("buyer", { rooms: "2", district: "Сино 931234567" }) }))).not.toMatch(/931234567/);
    expect(fields(buildChatInterest({ draft: { intent: "buy", districtName: "+992 93 123 45 67" } as never }))).not.toMatch(/123\D?45\D?67/);
    expect(fields(buildChatInterest({ property: { ...property, landmark: null, districtName: "93 123 45 67" } }))).not.toMatch(/123\D?45\D?67/);
  });

  it("«Спрашивает №…» только у покупателя: продавцу и соискателю — их подпись", () => {
    expect(buildChatInterest({ operator: op("seller", { rooms: "3", district: "Варзоб" }), property })?.title).toBe("Продаёт 3к · Варзоб");
    expect(buildChatInterest({ draft: { intent: "sell" } as never, property })?.title).not.toMatch(/Спрашивает/);
    expect(buildChatInterest({ category: "SELLER", property })?.title).not.toMatch(/Спрашивает/);
    expect(buildChatInterest({ category: "JOB", property })?.title).toBe("Ищет работу");
    expect(buildChatInterest({ property })?.title).toBe("Спрашивает №256 · 2к · Дом печати");
  });

  it("бюджет, похожий на номер или больше разумного, не показывается", () => {
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", budget: "931234567" }) })?.budget).toBeNull();
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", budget: "900 млн" }) })?.budget).toBeNull();
    expect(buildChatInterest({ draft: { intent: "buy", rooms: 2, budgetMax: 931234567 } as never })?.budget).toBeNull();
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", budget: "650000" }) })?.budget).toBe("до 650 тыс.");
    expect(buildChatInterest({ operator: op("seller", { rooms: "3", price: "1,2 млн" }) })?.budget).toBe("1200 тыс.");
  });

  it("сумма разбирается уверенно или никак: диапазон, «ҳазор», «миллион»; «500-700» без единицы — не пишется (ревью 24.12, п. 4)", () => {
    const budget = (text: string) => readOperatorMemory(op("buyer", { budget: text }))?.budget ?? null;
    const price = (text: string) => readOperatorMemory(op("seller", { price: text }))?.price ?? null;
    expect(budget("от 500 до 700 тыс")).toBe("от 500 тыс. до 700 тыс.");
    expect(budget("500-700 тыс")).toBe("от 500 тыс. до 700 тыс.");
    expect(budget("500 – 700 тысяч")).toBe("от 500 тыс. до 700 тыс.");
    expect(budget("600 ҳазор")).toBe("до 600 тыс.");
    expect(budget("1 миллион")).toBe("до 1000 тыс.");
    expect(budget("650 000 сомони")).toBe("до 650 тыс.");
    expect(budget("до 60k $")).toBe("до 60 тыс. $");
    expect(price("55 тыс $")).toBe("55 тыс. $");
    // Нижняя граница — «от», а не «до»; отрицание переворачивает обратно (ревью 24.12.2026).
    for (const said of ["от 500 тыс", "больше 500 тыс", "не меньше 500 тысяч", "500 тыс и выше", "500 тыс +"]) expect(budget(said), said).toBe("от 500 тыс.");
    for (const said of ["не больше 500 тыс", "не более 500 тыс", "меньше 500 тыс", "максимум 500 тыс", "работаю, 500 тыс"]) expect(budget(said), said).toBe("до 500 тыс.");
    for (const said of ["аз 500 ҳазор", "аз 500 ҳазор зиёд не", "500 ҳазор боло"]) expect(budget(said), said).toBeNull();
    // Неуверенно — ничего: единица неизвестна, диапазон наоборот, три числа, два числа без связки.
    expect(budget("500-700")).toBeNull();
    expect(budget("500")).toBeNull();
    expect(budget("700-500 тыс")).toBeNull();
    expect(budget("2 комнаты 500 тыс")).toBeNull();
    expect(budget("400, 500 или 600 тыс")).toBeNull();
    expect(price("600")).toBeNull();
    // Подпись чата читает ту же память: неуверенное не показывается и там.
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", budget: "500-700" }) })?.budget).toBeNull();
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", budget: "от 500 до 700 тыс" }) })?.budget).toBe("от 500 тыс. до 700 тыс.");
  });
});
