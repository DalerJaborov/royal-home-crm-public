import { describe, expect, it, vi } from "vitest";

// Живых вызовов модели нет: понимание — запасные правила кода (model → null), как в корпусе аудита личек.
const callAiText = vi.fn(async (): Promise<unknown> => { throw new Error("нет ключа на стенде"); });
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(async () => undefined) }));

const { runOperatorTurn } = await import("../src/ai/operator/index.js");
const { operatorQuestionTurn, THIRD_PARTY_NOTE } = await import("../src/ai/operator/decide.js");
const { operatorTurnAsks, splitOwnAndOtherPhones } = await import("../src/ai/operator/turnAsks.js");
const { PHONE_ROLES_TABLE, PHONE_ROLES_UNLABELED, fillPhoneRoles } = await import("./helpers/phoneRolesTable.js");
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
    // Номер знакомого — его отдельная заявка (ревью #653, п.2): не заявка этой переписки, свой номер клиента не трогаем.
    expect(fourth.actions.some(action => action.type === "accept_lead")).toBe(false);
    const referral = fourth.actions.find(action => action.type === "refer_lead");
    expect(referral).toMatchObject({ phone: "+992935551234", role: "buyer", name: null });
    expect(referral && "note" in referral ? referral.note : "").toContain(THIRD_PARTY_NOTE);
    expect(referral && "note" in referral ? referral.note : "").toContain("хочет дом купить");
    expect(keys(fourth)).toEqual(["third_party_received"]);
    expect(fourth.text).not.toMatch(/вам позвонит/u);
    expect(fourth.state.leadAccepted).toBe(false);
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

  it("карточка уже есть: номер другого человека — его заявка, не пометка «клиент просит звонить» и не новый телефон клиента", async () => {
    const d = dialog({ leadExists: true, phoneKnown: true, channel: "WHATSAPP" });
    const asked = await d.say("У меня друг хочет купить квартиру, дам его номер");
    expect(keys(asked)).toContain("other_person_ask");
    const phone = await d.say("+992935551234");
    expect(phone.actions.some(action => action.type === "accept_lead")).toBe(false);
    expect(phone.actions.some(action => action.type === "append_note" && action.phone)).toBe(false);
    expect(phone.actions.find(action => action.type === "refer_lead")).toMatchObject({ phone: "+992935551234" });
    expect(keys(phone)).toContain("third_party_received");
  });

  it("рубильник выключен — прежний ответ «есть варианты»; каталог не ответил — честное «скажет специалист»", async () => {
    const off = await dialog({ catalogAnswers: false }).say("Есть что-нибудь за 400 000?");
    expect(keys(off)[0]).toBe("stock_yes");
    expect(off.text).toMatch(/В Душанбе у нас есть варианты|В Душанбе объекты у нас есть/u);
    expect(off.text).not.toMatch(/№/u);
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
  it("«за 400 000» — потолок в сомони; «50 000 долларов» — доллары как есть, курс знает каталог", () => {
    expect(asks("Есть квартира за 400 000?").catalogQuery).toMatchObject({ budgetMaxTjs: 400_000 });
    expect(asks("Есть квартира за 50 000 долларов?").catalogQuery).toMatchObject({ budgetMaxUsd: 50_000 });
    expect(asks("Есть квартира за 50 000 долларов?").catalogQuery?.budgetUnclear).toBeUndefined();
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

describe("свой номер или номер знакомого — только по явному слову (ревью #653, п.1)", () => {
  const asks = (text: string) => operatorTurnAsks(text, foldCustomerText(text));
  it.each([
    ["Мой брат хочет купить, мой номер 935551234", false, true],
    ["номер 935551234 для брата", false, false],
    ["Рақами ман 935551234, бародарам хона мехарад", false, true],
    ["Мне звоните, 935551234, брат ищет квартиру", false, true],
    ["Вот номер брата 935551234", true, false],
    ["его номер 935551234", true, false],
    ["Рақами бародарам 935551234", true, false],
    ["Я вам номера другого человека отдам, который хочет дом купить", true, false],
    ["Мой друг хочет купить квартиру", false, false],
  ] as const)("«%s» — чужой: %s, свой: %s", (text, other, own) => {
    expect(asks(text).otherPersonContact).toBe(other);
    expect(asks(text).ownNumber).toBe(own);
  });

  it("«Мой брат хочет купить, мой номер …» — заявка самого клиента, не номер брата", async () => {
    const d = dialog();
    const out = await d.say("Мой брат хочет купить квартиру, мой номер +992935551234");
    expect(out.actions.some(action => action.type === "refer_lead")).toBe(false);
    expect(out.actions.find(action => action.type === "accept_lead")).toMatchObject({ phone: "+992935551234" });
  });

  it("«номер 93… для брата» — тоже свой номер клиента", async () => {
    const out = await dialog().say("Хочу купить квартиру, номер +992935551234 для брата");
    expect(out.actions.some(action => action.type === "refer_lead")).toBe(false);
    expect(out.actions.find(action => action.type === "accept_lead")).toMatchObject({ phone: "+992935551234" });
  });

  it("просили номер знакомого, а клиент пишет «рақами ман …» — номер самого клиента", async () => {
    const d = dialog();
    await d.say("Мехоҳам хона харам");
    const asked = await d.say("Рақами як каси дигарро медиҳам, ки хона харидан мехоҳад");
    expect(keys(asked)).toContain("other_person_ask");
    const own = await d.say("Не, рақами ман +992935551234");
    expect(own.actions.some(action => action.type === "refer_lead")).toBe(false);
    expect(own.actions.find(action => action.type === "accept_lead")).toMatchObject({ phone: "+992935551234" });
  });

  it("явный номер знакомого с именем — отдельная заявка на его имя (по-таджикски)", async () => {
    const out = await dialog().say("Рақами бародарам +992935551234, номаш Фарход, хона мехарад");
    expect(out.actions.some(action => action.type === "accept_lead")).toBe(false);
    expect(out.actions.find(action => action.type === "refer_lead")).toMatchObject({ phone: "+992935551234", name: "Фарход" });
    expect(keys(out)).toContain("third_party_received");
  });
  const ROLE_PHONES = { X: "935551234", F: "915551234", Y: "925551234" };
  const full = (key: "X" | "F" | "Y") => `+992${ROLE_PHONES[key]}`;
  it.each(PHONE_ROLES_TABLE.map(c => [fillPhoneRoles(c.text, ROLE_PHONES), c] as const))(
    "чей номер — одна функция ролей (ревью #653, третий круг): %s", (text, c) => {
      expect(splitOwnAndOtherPhones(text)).toEqual({ own: c.own.map(full), other: c.other.map(full) });
    });
  it.each(PHONE_ROLES_UNLABELED.map(t => [fillPhoneRoles(t, ROLE_PHONES)]))("без меток не делим: %s", (text) => {
    expect(splitOwnAndOtherPhones(text)).toBeNull();
  });
  it.each(PHONE_ROLES_TABLE.map(c => [fillPhoneRoles(c.text, ROLE_PHONES), c] as const))(
    "первичный приём: свой — заявка клиента, знакомого — отдельная заявка первой: %s", async (text, c) => {
      const out = await dialog().say(text);
      const types = out.actions.map(action => action.type);
      const refer = out.actions.filter(action => action.type === "refer_lead").map(action => (action as { phone: string }).phone);
      expect(refer).toEqual(c.other.map(full));
      expect(types.indexOf("refer_lead")).toBeLessThan(types.indexOf("accept_lead"));
      expect(out.actions.find(action => action.type === "accept_lead")).toMatchObject({ phone: full(c.own[0]!) });
    });
});

describe("названное клиентом не спрашиваем второй раз (ревью #653, п.3)", () => {
  const BUDGET_ASK = { ru: /бюджет|на какую сумму/iu, tg: /то чанд пул/iu };
  it("по-русски: «за 400 000» — ответ по каталогу, а просьба только о том, чего нет (район, комнаты)", async () => {
    const out = await dialog().say("Можете что-нибудь порекомендовать за 400 000");
    expect(keys(out)[0]).toBe("catalog_nearest");
    expect(out.text).toMatch(/№265/u);
    expect(out.text).not.toMatch(BUDGET_ASK.ru);
    expect(keys(out)).toContain("role_details_missing");
    expect(out.text).toMatch(/район/u);
  });
  it("по-таджикски: «барои 400 000» — тот же порядок, сумму не спрашиваем", async () => {
    const out = await dialog().say("Барои 400 000 сомонӣ ягон хона маслиҳат дода метавонед?");
    expect(keys(out)[0]).toBe("catalog_nearest");
    expect(out.text).not.toMatch(BUDGET_ASK.tg);
    expect(keys(out)).toContain("role_details_missing");
    expect(out.text).toMatch(/ноҳия/u);
  });
});

describe("ближайшее намного дороже суммы — объект не называем (ревью #653, п.5)", () => {
  it("каталог ответил «под эту сумму нет» — честная фраза без номера объекта, RU и TJ", async () => {
    const ru = await dialog({}, async () => ({ status: "none_budget" })).say("Есть квартира за 200 000?");
    expect(keys(ru)[0]).toBe("catalog_none_budget");
    expect(ru.text).not.toMatch(/№/u);
    const tg = await dialog({}, async () => ({ status: "none_budget" })).say("Барои 200 000 сомонӣ хона ҳаст?");
    expect(keys(tg)[0]).toBe("catalog_none_budget");
    expect(tg.text).toMatch(/маблағ/u);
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

describe("«не понял» до заявки, а бот решил молчать (26.12.2026): одно честное слово вместо тишины", () => {
  it.each(["Нафахмидам", "Не понял", "??"])("%s после двух вопросов о роли — ответ один раз, дальше как раньше", async (words) => {
    const d = dialog();
    await d.say("Чӣ гап"); await d.say("Ҳамту"); await d.say("Ин чӣ");
    const answered = await d.say(words);
    expect(answered.text, JSON.stringify(keys(answered))).toBeTruthy();
    const again = await d.say(words);
    expect(again.text === null || again.text !== answered.text).toBe(true);
  });
  it("«ок» и «рахмат» по-прежнему без честного слова", async () => {
    const d = dialog();
    await d.say("Чӣ гап"); await d.say("Ҳамту"); await d.say("Ин чӣ");
    for (const words of ["Ок", "Рахмат"]) expect(keys(await d.say(words))).not.toContain("honest_by_specialist");
  });
});
