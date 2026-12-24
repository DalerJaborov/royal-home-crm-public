import { describe, expect, it, vi } from "vitest";

// Живых вызовов модели нет: понимание — запасные правила кода (model → null), как в корпусе аудита личек.
const callAiText = vi.fn(async (): Promise<unknown> => { throw new Error("нет ключа на стенде"); });
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(async () => undefined) }));

const { runOperatorTurn } = await import("../src/ai/operator/index.js");
const { operatorQuestionTurn, THIRD_PARTY_NOTE } = await import("../src/ai/operator/decide.js");
const { operatorTurnAsks } = await import("../src/ai/operator/turnAsks.js");
const { foldCustomerText } = await import("../src/ai/customerAgentRole.js");
const { botCatalogPricePlausible, catalogWhat } = await import("../src/lib/operatorCatalogAnswer.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;
type Facts = import("../src/ai/operator/types.js").OperatorCatalogFacts;
type Query = import("../src/ai/operator/types.js").OperatorCatalogQuery;

/**
 * НА ВОПРОС — СНАЧАЛА ОТВЕТ (живые случаи 24.12.2026 и разбор недели 17–24.12: из 129 вопросов клиентов 59 без ответа по сути).
 * Диалоги — синтетические копии живых (без имён и номеров): Instagram-покупатель с рекламы («за 400 000», «сначала узнать, потом
 * номер», «дам номер другого человека») и «Шумо.дом.созен» после «Салом / Малекум». Каталог — подставной: № и цены условные.
 */
const NEAREST: Facts = { status: "nearest", id: 265, what: { ru: "2-комнатная квартира, Сино", tg: "хонаи 2-ҳуҷрагӣ, Сино" },
  price: { ru: "420 000 сомони", tg: "420 000 сомонӣ" } };
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ channel: "INSTAGRAM", phoneKnown: false, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:00", tg: "пагоҳ аз соати 09:00" }, recruiterPath: false, ad: { topic: null, propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: "+992 00 000 00 01" },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, afterLeadReplies: true,
  workHours: { from: "09:00", to: "18:00" }, catalogAnswers: true, ...over });

/** Диалог по ходам: память и история — как в живом пути (ответ бота уходит в `recent`). */
function dialog(over: Partial<Ctx> = {}, catalog: (q: Query) => Promise<Facts> = async () => NEAREST) {
  let stored: unknown = null;
  let leadExists = false;
  const recent: { role: "user" | "assistant"; text: string }[] = [];
  const queries: Query[] = [];
  return {
    queries,
    async say(text: string) {
      const result = await runOperatorTurn({ storedState: stored, ctx: ctx({ ...over, leadExists: leadExists || over.leadExists === true }), model: async () => null,
        input: { current: text, recent: recent.slice(-8) }, catalog: async (q) => { queries.push(q); return catalog(q); } });
      stored = result.stored;
      if (result.actions.some(action => action.type === "accept_lead")) leadExists = true;
      recent.push({ role: "user", text });
      if (result.text) recent.push({ role: "assistant", text: result.text });
      return result;
    },
  };
}
const keys = (result: { steps: { key: string }[] }) => result.steps.map(step => step.key);
const NOT_ANSWER = ["got_it", "ask_role", "ask_role_brand", "ask_phone", "ask_phone_seller", "phone_where", "offer_call", "role_details_buyer",
  "role_details_seller", "role_details_missing", "greet_continue"];
const ASK_PHONE = /номер телефона|ваш номер|оставьте номер|рақами телефон|рақаматонро|рақами худатон/iu;

describe("живой случай 1: «за 400 000» — ответ из каталога, номер не раньше ответа", () => {
  it("по-русски: рекомендация, «сначала узнать, потом номер», номер другого человека, его номер", async () => {
    const d = dialog();
    const first = await d.say("Можете что-нибудь порекомендовать за 400 000\nС ремонтом");
    expect(keys(first)[0]).toBe("catalog_nearest");
    expect(first.text).toMatch(/№265.*420 000 сомони/u);
    expect(d.queries[0]).toMatchObject({ budgetMaxTjs: 400_000, renovation: "with" });

    const second = await d.say("Аа можно сначала узнать есть ли у вас за 400 000\nПотом номера");
    expect(second.text).toMatch(/№265/u);
    expect(second.text).not.toMatch(ASK_PHONE);
    expect(second.text).not.toMatch(/Понял/u);
    expect(second.text).not.toBe(first.text);

    const third = await d.say("Я вам номера другого человека отдам, который хочет дом купить");
    expect(keys(third)).toContain("other_person_ask");
    expect(third.text).not.toMatch(ASK_PHONE);

    const fourth = await d.say("+992935551234");
    const lead = fourth.actions.find(action => action.type === "accept_lead");
    expect(lead).toMatchObject({ phone: "+992935551234", thirdParty: true });
    expect(lead && "note" in lead ? lead.note : "").toContain(THIRD_PARTY_NOTE);
    expect(keys(fourth)).toEqual(["third_party_received"]);
    expect(fourth.text).not.toMatch(/вам позвонит/u);
  });

  it("по-таджикски: «маслиҳат диҳед», «аввал гӯед, рақамро баъд», рақами каси дигар", async () => {
    const d = dialog();
    const first = await d.say("Барои 400 000 сомонӣ ягон хона маслиҳат дода метавонед? Бо таъмир");
    expect(keys(first)[0]).toBe("catalog_nearest");
    expect(first.text).toMatch(/№265.*420 000 сомонӣ/u);
    expect(first.language).toBe("tg");

    const second = await d.say("Аввал гӯед, барои 400 000 хона ҳаст? Рақамро баъд медиҳам");
    expect(second.text).toMatch(/№265/u);
    expect(second.text).not.toMatch(ASK_PHONE);
    expect(keys(second)).not.toContain("our_phone_ask");

    const third = await d.say("Рақами як каси дигарро медиҳам, ки хона харидан мехоҳад");
    expect(keys(third)).toEqual(["other_person_ask"]);
    expect(third.text).not.toMatch(ASK_PHONE);
  });

  it("карточка уже есть: номер другого человека — пометкой в карточку, не заявкой и не новым телефоном клиента", async () => {
    const d = dialog({ leadExists: true, phoneKnown: true, channel: "WHATSAPP" });
    const asked = await d.say("У меня друг хочет купить квартиру, дам его номер");
    expect(keys(asked)).toContain("other_person_ask");
    const phone = await d.say("+992935551234");
    expect(phone.actions.some(action => action.type === "accept_lead")).toBe(false);
    const note = phone.actions.find(action => action.type === "append_note");
    expect(note).toMatchObject({ phone: "+992935551234" });
    expect(note && "note" in note ? note.note : "").toContain(THIRD_PARTY_NOTE);
  });

  it("каталог выключен рубильником или не ответил — честное «скажет специалист», ничего не выдумано", async () => {
    const off = await dialog({ catalogAnswers: false }).say("Есть что-нибудь за 400 000?");
    expect(keys(off)[0]).toBe("catalog_unknown");
    expect(off.text).not.toMatch(/№|есть:/u);
    const failing = await dialog({}, async () => { throw new Error("база недоступна"); }).say("Есть что-нибудь за 400 000?");
    expect(keys(failing)[0]).toBe("catalog_unknown");
  });

  it("точного нет и ничего рядом — честное «нет», а не обещание", async () => {
    const none = await dialog({}, async () => ({ status: "none" })).say("Есть 5-комнатная за 300 000?");
    expect(keys(none)[0]).toBe("catalog_none");
  });
});

describe("живой случай 2: «Шумо.дом.созен» — ответ, кто мы, а не тот же вопрос", () => {
  it("по-таджикски после «Салом / Малекум»", async () => {
    const d = dialog();
    const hello = await d.say("Салом\nМалекум");
    expect(keys(hello)).toContain("ask_role");
    const asked = await d.say("Шумо.дом.созен");
    expect(keys(asked)[0]).toBe("developer_answer");
    expect(asked.text).toMatch(/агентии амвол/u);
    expect(asked.text).not.toBe(hello.text);
  });

  it("по-русски: «Вы строите дома?»", async () => {
    const d = dialog();
    await d.say("Здравствуйте");
    const asked = await d.say("Вы строите дома?");
    expect(keys(asked)[0]).toBe("developer_answer");
    expect(asked.text).toMatch(/агентство недвижимости/u);
  });
});

describe("инвариант: вопрос клиента без готовой фразы — честный ответ, не «понял» и не наш вопрос", () => {
  it("вопрос в паузе между просьбами номера (было: «Понял, спасибо.»)", async () => {
    const d = dialog();
    await d.say("Хочу купить квартиру");
    await d.say("2 комнаты в Сино, до 700 000 сомони");
    const asked = await d.say("Сколько обычно длится сделка?");
    expect(NOT_ANSWER).not.toContain(keys(asked)[0]);
    expect(keys(asked)).not.toContain("got_it");
  });

  it("тот же класс по-таджикски, и одна фраза не звучит дважды подряд", async () => {
    const d = dialog();
    await d.say("Мехоҳам хона харам");
    await d.say("2 ҳуҷра, Сино, то 700 000 сомонӣ");
    const first = await d.say("Ҳуҷҷатгузорӣ чанд рӯз мегирад?");
    const second = await d.say("Бо кадом бонк кор мекунед?");
    expect(NOT_ANSWER).not.toContain(keys(first)[0]);
    expect(NOT_ANSWER).not.toContain(keys(second)[0]);
    const firstLine = first.text?.split(/(?<=[.!?])\s+/u)[0];
    expect(second.text ?? "").not.toContain(firstLine ?? "@@");
  });

  it("«где вы работаете?» дважды — ответ другими словами, а не один вопрос о роли", async () => {
    const d = dialog();
    const first = await d.say("Где вы работаете?");
    expect(keys(first)).toContain("where_work");
    const second = await d.say("А где вы работаете, в каком городе?");
    expect(keys(second)[0]).toBe("where_work");
  });

  it.each([
    "Сколько длится оформление документов?",
    "А вы работаете с ипотекой банков?",
    "Можно приехать посмотреть офис?",
    "Есть что-нибудь до 500 000?",
    "Шумо чи кор мекунед?",
    "Барои 450 000 хона ҳаст?",
  ])("«%s» — ответ первым шагом, ни разу не одно «понял» / вопрос", async (text) => {
    const d = dialog();
    await d.say("Хочу купить квартиру");
    await d.say("2 комнаты в Сино");
    const result = await d.say(text);
    const first = result.steps.find(step => step.key !== "greet" && step.key !== "greet_assalom")?.key;
    expect(NOT_ANSWER).not.toContain(first);
  });
});

describe("понимание: опечатки, точки между словами, не путать с соседними вопросами", () => {
  const asks = (text: string) => operatorTurnAsks(text, foldCustomerText(text));
  it.each(["Шумо.дом.созен", "шумо дом месозед?", "салом малекум и дом созо гичода бошан", "Бино месохтаи шумо дар кадом минтака?",
    "Вы застройщик?", "Чем вы занимаетесь?"])("«%s» — вопрос «вы строите / чем занимаетесь»", (text) => {
    expect(asks(text).developerQuestion).toBe(true);
  });
  it.each(["Ака созен, хубен?", "Ин хона кай сохта шудааст?", "Хонаи навсохт доред?"])("«%s» — не о застройщике", (text) => {
    expect(asks(text).developerQuestion).toBe(false);
  });
  it.each(["Есть ли рассрочка?", "Эта квартира ещё продаётся?", "Есть ли парковка?", "У меня есть квартира, хочу продать"])(
    "«%s» — не вопрос к каталогу", (text) => { expect(asks(text).catalogQuestion).toBe(false); });
  it("«за 400 000» — потолок в сомони; «$50 000» — не угадываем курс", () => {
    expect(asks("Есть квартира за 400 000?").catalogQuery).toMatchObject({ budgetMaxTjs: 400_000 });
    expect(asks("Есть квартира за 50 000 долларов?").catalogQuery?.budgetUnclear).toBe(true);
  });
  it("вопрос хода: «понял» не годится, а «позовите человека» отвечается просьбой номера", async () => {
    const { understandFallback } = await import("../src/ai/operator/understand.js");
    const { initialOperatorState } = await import("../src/ai/operator/decide.js");
    const read = (text: string) => understandFallback({ current: text }, initialOperatorState(), ctx());
    expect(operatorQuestionTurn(read("Сколько обычно длится сделка?"))).toBe(true);
    expect(operatorQuestionTurn(read("Хорошо"))).toBe(false);
    expect(operatorQuestionTurn(read("Позовите человека"))).toBe(false);
    // Наша же строка шаблона Meta, присланная клиентом, — не вопрос к нам (прогон недели: был бы «ответит специалист» на «чем помочь?»).
    expect(operatorQuestionTurn(read("Здравствуйте! Чем мы можем вам помочь?"))).toBe(false);
  });
});

describe("каталог: подозрительные цены вслух не называем", () => {
  const apartment = (rooms: number, areaSqm: number, district = "Сино") =>
    ({ type: "APARTMENT", rooms, areaSqm, condition: "GOOD", district: { name: district } }) as never;
  it("цена за метр вместо цены и доллары в поле сомони — мимо; обычная цена — да", () => {
    expect(botCatalogPricePlausible(apartment(2, 59), 6_500, null)).toBe(false);
    expect(botCatalogPricePlausible(apartment(3, 100), 126_000, null)).toBe(false);
    expect(botCatalogPricePlausible(apartment(2, 56), 420_000, null)).toBe(true);
  });
  it("вдвое дешевле медианы своего сегмента рынка — мимо", () => {
    const stat = { enough: true, medianPerSqmTjs: 12_000 };
    const index = { all: new Map([["Сино|2", stat]]), byRepair: new Map() } as never;
    expect(botCatalogPricePlausible(apartment(2, 56), 420_000, index)).toBe(true);
    expect(botCatalogPricePlausible(apartment(2, 80), 400_000, index)).toBe(false);
  });
  it("«Рудаки» вслух не называем (SPEC «Тон»)", () => {
    expect(catalogWhat({ type: "APARTMENT", rooms: 2, district: { name: "Рудаки (район)" } } as never).ru).toBe("2-комнатная квартира");
  });
});
