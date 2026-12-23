import { describe, expect, it, vi } from "vitest";

// Живых вызовов модели нет: транспорт режима подменён, понимание — запасные правила кода (model → null).
const callAiText = vi.fn(async (): Promise<unknown> => { throw new Error("нет ключа на стенде"); });
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));
// Журнал ошибок не пишется в базу: считаем вызовы (класс 2, «раз в сутки на объект»).
const logSystemError = vi.fn(async (..._args: unknown[]): Promise<void> => undefined);
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError }));

const { runOperatorTurn } = await import("../src/ai/operator/index.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;

/**
 * КОРПУС РЕГРЕССИИ: АУДИТ ЛИЧЕК 09.12.2026, КЛАСС 1 (D:/TASKS-2026-12-09/audit/dm-audit-a.md, dm-audit-b.md).
 * 42 из 49 строк «Это объект №…, цена …» ушли без вопроса о цене: на «Ок», «Хозир», вопрос об инфраструктуре, адрес объекта,
 * адрес офиса. Офис: «Где находится ваш офис?» → «Вы хотите купить или продать?», «Ин офиси шумо кучоба» → часы работы.
 * «кто вы?» → «Нет, это агентство…». Фразы клиентов — из живых диалогов, без личных данных.
 */
const FOCUS = { propertyId: "6f1c2d3e-0000-4000-8000-000000000244", shortId: 244, priceText: { ru: "1 260 000 сомони", tg: "1 260 000 сомонӣ" },
  sold: false, place: "Исмоили Сомони, Душанбе" };
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ channel: "WHATSAPP", phoneKnown: true, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: true, ad: { topic: "property", propertyId: FOCUS.propertyId },
  focus: FOCUS, callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2,
  vacancies: { open: [], contactPhone: "+992 00 000 00 01" }, brandName: "Royal Home", officePhone: "+992 00 000 00 02",
  sellerCommissionPercent: 2, outOfArea: false, ...over });

const turn = (text: string, over: Partial<Ctx> = {}) =>
  runOperatorTurn({ storedState: null, input: { current: text }, ctx: ctx(over), model: async () => null });

describe("класс 1: цена объекта — только на вопрос о цене", () => {
  it.each([
    "Какая инфраструктура рядом с домом?",
    "Ок",
    "Хозир",
    "Какие услуги вы предлагаете?",
  ])("«%s» — без строки объекта с ценой", async (text) => {
    const result = await turn(text);
    expect(result.text).not.toMatch(/сомон/iu);
    expect(result.steps?.map(step => step.key) ?? []).not.toContain("property_price");
  });

  it("«Адресои хами хона кучо боша» — место объекта без цены", async () => {
    const result = await turn("Адресои хами хона кучо боша");
    expect(result.text).toMatch(/Исмоили Сомони/u);
    expect(result.text).not.toMatch(/сомонӣ\b|нарх/iu);
  });

  it("«Нарх чанд?» и «Сколько стоит?» — цена называется (контроль)", async () => {
    expect((await turn("Нарх чанд?")).text).toMatch(/1 260 000/u);
    expect((await turn("Сколько стоит?")).text).toMatch(/1 260 000/u);
  });

  // Ревью 09.12: при падении модели латиница («Narxash chand?») получала «Это точно скажет агент».
  it.each(["Narxash chand?", "Skolko stoit?", "price?", "How much?", "Narxi chand ast?"])("«%s» — цена называется и латиницей", async (text) => {
    const result = await turn(text);
    expect(result.text).toMatch(/1 260 000/u);
    expect(result.text).not.toMatch(/точно скажет агент/u);
  });

  it("кнопка рекламы «Можно узнать об этом подробнее?» — строка объекта остаётся (контроль)", async () => {
    expect((await turn("Здравствуйте! Можно узнать об этом подробнее?")).text).toMatch(/№244/u);
  });
});

describe("класс 1: адрес офиса", () => {
  it.each([
    "Где находится ваш офис?",
    "Ин офиси шумо кучоба",
    "Сурогаи офисатонро",
    "Адрестон партоен",
  ])("«%s» — адрес офиса, без цены объекта", async (text) => {
    const result = await turn(text);
    expect(result.text).toMatch(/Бухоро 49/u);
    expect(result.text).not.toMatch(/1 260 000/u);
  });

  // Ревью 09.12: вопрос о месте ОБЪЕКТА или офис как предмет сделки — не адрес агентства.
  it.each([
    "Адрес вашей квартиры?",
    "Сурогаи хонаи шумо куҷост?",
    "Офис продаёте?",
    "Под офис подойдёт?",
    "Офис 120 м2 сколько стоит?",
    "Где находится офис, который вы продаёте?",
  ])("«%s» — не адрес агентства", async (text) => {
    const result = await turn(text);
    expect(result.text).not.toMatch(/Бухоро 49/u);
  });

  it("понятие «офис» в коде: явный вопрос о нашем офисе — да, о месте объекта — нет, и placeQuestion не гаснет", async () => {
    const { looksLikeOfficeQuestion } = await import("../src/ai/operator/understand.js");
    const { foldCustomerText } = await import("../src/ai/customerAgentRole.js");
    const office = (text: string) => looksLikeOfficeQuestion(text, foldCustomerText(text));
    for (const text of ["Где ваш офис?", "Адрес офиса", "Где вы находитесь?", "Шумо дар куҷо ҳастед?", "Офиси шумо куҷост?",
      "Сурогаи офис", "Адрестон партоен", "Хочу купить квартиру, где ваш офис?"]) expect(office(text), text).toBe(true);
    for (const text of ["Адрес вашей квартиры?", "Сурогаи хонаи шумо куҷост?", "Офис продаёте?", "Под офис подойдёт?",
      "Офис 120 м2 сколько стоит?", "Где находится офис, который вы продаёте?", "Хонаи шумо дар куҷо ҳаст?"]) expect(office(text), text).toBe(false);
    const result = await turn("Адрес вашей квартиры?");
    expect(result.text).toMatch(/Исмоили Сомони/u);
  });

  it("без рекламы объекта тоже адрес, а не «Мы работаем в Душанбе»", async () => {
    const result = await turn("Где находится ваш офис?", { ad: { topic: null, propertyId: null }, focus: null });
    expect(result.text).toMatch(/Бухоро 49/u);
  });
});

describe("класс 1: «кто вы?» — без «Нет,»", () => {
  it("ни один вариант фразы «кто мы» не начинается с отрицания", async () => {
    // «Кто вы?» метит модель (question: identity); запасные правила его не узнают — проверяем саму фразу.
    const { OPERATOR_PHRASES } = await import("../src/ai/operator/phrases.js");
    for (const text of [...OPERATOR_PHRASES.identity.ru, ...OPERATOR_PHRASES.identity.tg]) expect(text).not.toMatch(/^(Нет|Не)\b/u);
  });
});

/**
 * КЛАСС 2: СОМНИТЕЛЬНАЯ ЦЕНА (№236: 6 500 сомони за 59 м²; №244: 126 000 сомони за 100 м²). Данные не трогаем: цену из
 * такой карточки бот не называет (одна дверь — projectCustomerPropertyFacts, правило — @royal-home/shared).
 */
describe("класс 2: цена, похожая на цену за м² или опечатку, клиенту не называется", () => {
  const card = (over: Record<string, unknown>) => ({ id: "6f1c2d3e-0000-4000-8000-000000000236", shortId: 236, price: "6500", currency: "TJS",
    status: "AVAILABLE" as const, deletedAt: null, offSite: false, publishedOnSite: true, publishedChannels: [], instagramUrl: null,
    siteListingId: 236, updatedAt: new Date("2026-12-09T00:00:00Z"), district: { name: "Сино", city: "Душанбе" },
    type: "APARTMENT" as const, rooms: 2, areaSqm: "59", landAreaSotka: null, floor: 8, totalFloors: 12,
    condition: "NEW_BUILDING" as const, marketType: "NEW_BUILD" as const, stage: "BUILT" as const, ...over });

  it("правило: №236 и №244 сомнительны, обычные цены — нет", async () => {
    const { propertyPriceImplausible } = await import("@royal-home/shared");
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "6500", currency: "TJS", areaSqm: "59" })).toBe("TOO_LOW");
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "126000", currency: "TJS", areaSqm: "100" })).toBe("CURRENCY");
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "520000", currency: "TJS", areaSqm: "64" })).toBeNull();
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "1355000", currency: "TJS", areaSqm: "100" })).toBeNull();
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "65000", currency: "USD", areaSqm: "70" })).toBeNull();
    expect(propertyPriceImplausible({ type: "HOUSE", price: "1120000", currency: "TJS", areaSqm: "250" })).toBeNull();
    expect(propertyPriceImplausible({ type: "LAND", price: "300000", currency: "TJS", areaSqm: null })).toBeNull();
    // Лишний ноль: 13 550 000 сомони за 60 м² (225 833 за м²).
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "13550000", currency: "TJS", areaSqm: "60" })).toBe("TOO_HIGH");
    // Квартира 2 000 сомони за м² и выше — не трогаем (порог грубый нарочно).
    expect(propertyPriceImplausible({ type: "APARTMENT", price: "130000", currency: "TJS", areaSqm: "60" })).toBeNull();
  });

  it("дверь фактов: у №236 и №244 цены нет, у обычной квартиры есть", async () => {
    const { projectCustomerPropertyFacts, renderCustomerPropertyFacts } = await import("../src/lib/customerPropertyFacts.js");
    const f236 = projectCustomerPropertyFacts(card({}), "WHATSAPP")!;
    const f244 = projectCustomerPropertyFacts(card({ shortId: 244, price: "126000", areaSqm: "100", rooms: 3 }), "WHATSAPP")!;
    expect(f236.price).toBeNull();
    expect(f244.price).toBeNull();
    expect(projectCustomerPropertyFacts(card({ price: "520000" }), "WHATSAPP")!.price).toBe("520000");
    const kinds = ["price"] as Parameters<typeof renderCustomerPropertyFacts>[1];
    expect(renderCustomerPropertyFacts(f236, kinds, "ru")).toBe("Точную цену объекта №236 уточнит специалист.");
    expect(renderCustomerPropertyFacts(f244, kinds, "tg")).not.toMatch(/126/u);
  });

  it("сообщение сотрудникам о сомнительной цене — раз в сутки на объект, а не на каждое чтение карточки", async () => {
    const { readCustomerPropertyFacts, resetImplausiblePriceNotesForTests } = await import("../src/lib/customerPropertyFacts.js");
    resetImplausiblePriceNotesForTests();
    logSystemError.mockClear();
    const row = card({});
    const db = { property: { findUnique: async () => row } } as unknown as Parameters<typeof readCustomerPropertyFacts>[2];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-09T06:00:00Z"));
      for (let i = 0; i < 3; i += 1) await readCustomerPropertyFacts(row.id, "WHATSAPP", db);
      expect(logSystemError).toHaveBeenCalledTimes(1);
      expect(logSystemError.mock.calls[0][2]).toMatchObject({ dedupKey: `property-price-implausible:${row.id}`, dedupWindowMs: 24 * 60 * 60 * 1000 });
      vi.setSystemTime(new Date("2026-12-10T05:59:00Z"));
      await readCustomerPropertyFacts(row.id, "WHATSAPP", db);
      expect(logSystemError).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-12-10T06:01:00Z"));
      await readCustomerPropertyFacts(row.id, "WHATSAPP", db);
      expect(logSystemError).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("оператор: на «Сколько стоит?» по №236 — «цену назовёт агент», а не 6 500", async () => {
    const result = await turn("Сколько стоит квартира в новостройке?", { focus: { ...FOCUS, shortId: 236, priceText: null } });
    expect(result.text).toMatch(/№236/u);
    expect(result.text).not.toMatch(/6 500/u);
    expect(result.text).toMatch(/специалист/iu);
  });
});

/** КЛАСС 7: форматы номера из аудита разбираются одной дверью (lib/shared/phoneText.ts) — регрессия, не новая логика. */
describe("класс 7: номер в записи клиента", () => {
  it.each([["тел 917-64-14-04", "+992917641404"], ["93.999.5555", "+992939995555"], ["917 641404", "+992917641404"],
    ["Номери ман 93 999 5555", "+992939995555"]])("«%s» → %s", async (text, phone) => {
    const { extractVolunteeredPhone } = await import("../src/lib/shared/phoneText.js");
    expect(extractVolunteeredPhone(text)).toBe(phone);
  });
});
