import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * «НАРХҲОИ МАНЗИЛ ДАР НОҲИЯИ СИНО ЧӢ АСТ?» (живой случай 26.12.2026, Instagram: бот ответил «Инро аниқ мутахассиси мо мегӯяд»).
 * Объект неизвестен, район назван: «аз … то …» по живому каталогу, той же дверью и той же проверкой цены, и один вопрос.
 */
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()),
  callAiText: vi.fn(async () => { throw new Error("нет ключа на стенде"); }) }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(async () => undefined) }));
type Row = Record<string, unknown>;
let found: Row[] = [];
const calls: Array<{ query: Row; options: Row }> = [];
vi.mock("../src/lib/propertyMatch.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/propertyMatch.js")>()),
  findMatchingProperties: vi.fn(async (query: Row, options: Row) => { calls.push({ query, options }); return found; }) }));
vi.mock("../src/lib/money.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/money.js")>()),
  loadUsdRateInfo: vi.fn(async () => ({ rate: 10.9, updatedAt: null, source: null })),
  loadMoneyContext: vi.fn(async () => ({ usdToTjs: 10, fallback: true })) }));
vi.mock("../src/lib/market/segments.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/market/segments.js")>()),
  marketIndexForBot: vi.fn(async () => ({ all: new Map(), byRepair: new Map() })) }));

const { runOperatorTurn } = await import("../src/ai/operator/index.js");
const { operatorDistrictPricesAsk } = await import("../src/ai/operator/turnAsks.js");
const { operatorCatalogFacts } = await import("../src/lib/operatorCatalogAnswer.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;
type Facts = import("../src/ai/operator/types.js").OperatorCatalogFacts;
type Query = import("../src/ai/operator/types.js").OperatorCatalogQuery;

const PRICES: Facts = { status: "prices", what: { ru: "квартиры в районе Сино", tg: "дар ноҳияи Сино хонаҳо" }, from: { ru: "420 000 сомони", tg: "420 000 сомонӣ" },
  to: { ru: "2 700 000 сомони", tg: "2 700 000 сомонӣ" } };
const FOCUS = { propertyId: "11111111-1111-4111-8111-111111111214", shortId: 214, sold: false, place: "Сино, Душанбе", priceText: { ru: "500 000 сомони", tg: "500 000 сомонӣ" } };
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ channel: "WHATSAPP", phoneKnown: true, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:00", tg: "пагоҳ аз соати 09:00" }, recruiterPath: false, ad: { topic: null, propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: "+992 00 000 00 01" },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, afterLeadReplies: true,
  workHours: { from: "09:00", to: "18:00" }, catalogAnswers: true, ...over });
function dialog(over: Partial<Ctx> = {}, facts: Facts = PRICES, model: () => Promise<unknown> = async () => null, ownWords?: () => Promise<unknown>) {
  let stored: unknown = null;
  let leadExists = false;
  const recent: { role: "user" | "assistant"; text: string }[] = [];
  const queries: Query[] = [];
  return { queries, async say(text: string) {
    const r = await runOperatorTurn({ storedState: stored, ctx: ctx({ ...over, leadExists: leadExists || over.leadExists === true }), model,
      ...(ownWords ? { ownWords: { enabled: true, model: ownWords as never } } : {}),
      input: { current: text, recent: recent.slice(-8) },
      catalog: async q => { queries.push(q); return q.prices ? facts : { status: "none" }; } });
    stored = r.stored;
    if (r.actions.some(a => a.type === "accept_lead")) leadExists = true;
    recent.push({ role: "user", text });
    if (r.text) recent.push({ role: "assistant", text: r.text });
    return r;
  } };
}
const keys = (r: { steps: { key: string }[] }) => r.steps.map(s => s.key);

const AD = { ad: { topic: "property", propertyId: FOCUS.propertyId }, focus: FOCUS } as unknown as Partial<Ctx>;
const LIVE = ["Нархҳои манзил дар ноҳияи Сино чӣ аст?", "Нархи хонахо дар Сино чанд?", "Какие цены в Сино?", "сколько стоят квартиры в Фирдавси", "narkhi khonaho dar Sino"];
const RU = "Сейчас квартиры в районе Сино от 420 000 до 2 700 000 сомони. Напишите, пожалуйста, сколько комнат, и расскажем подробнее.";
const TG = "Ҳоло дар ноҳияи Сино хонаҳо аз 420 000 то 2 700 000 сомонӣ. Нависед, чанд ҳуҷра, ҳамаашро мегӯем.";

describe("живые фразы: цены из каталога и один вопрос", () => {
  it.each(LIVE)("%s", async text => {
    const d = dialog({ channel: "INSTAGRAM", phoneKnown: false });
    const r = await d.say(text);
    expect(keys(r)).toEqual(["catalog_prices", "role_details_missing"]);
    expect(r.text).toBe(r.language === "tg" ? TG : RU);
    expect(r.language).toBe(/[ҳӣӯ]|нарх|narkh/iu.test(text) ? "tg" : "ru");
    expect(r.actions.some(a => a.type === "accept_lead")).toBe(false);
    expect(d.queries).toHaveLength(1);
    expect(d.queries[0]).toMatchObject({ prices: true, districtName: /фирдавси/iu.test(text) ? "Фирдавси" : "Сино" });
    expect(r.state.details.district).toMatch(/Сино|Фирдавси/u);
    expect(r.state.role).toBe("buyer");
  });
  it("«манзил» и «квартиры» — квартиры, «хонаҳо» — как у подбора, без вида", async () => {
    const types = [];
    for (const text of LIVE) { const d = dialog(); await d.say(text); types.push(d.queries[0]?.type ?? null); }
    expect(types).toEqual(["APARTMENT", null, null, "APARTMENT", null]);
  });
  it("по городу: «какие цены на квартиры», «дар Душанбе хонаҳо чанд пул»", async () => {
    for (const text of ["Какие цены на квартиры?", "Какие цены на квартиры в Душанбе?", "Дар Душанбе хонаҳо чанд пул?", "Нархи хонаҳо чанд?",
      "Салом, нархи хонахо дар шахри Душанбе чанд аст?", "Сколько стоят 2-комнатные квартиры в городе?"]) {
      const d = dialog();
      expect(keys(await d.say(text)), text).toContain("catalog_prices");
      expect(d.queries[0]!.districtName ?? null, text).toBeNull();
    }
  });
  it("комнаты названы — вопрос о сумме", async () => {
    const d = dialog();
    const r = await d.say("Сколько стоят 2-комнатные квартиры в Сино?");
    expect(d.queries[0]).toMatchObject({ prices: true, rooms: 2, type: "APARTMENT", districtName: "Сино" });
    expect(r.text).toMatch(/бюджет/u);
    expect(r.text).not.toMatch(/сколько комнат/u);
  });
  it("одна граница — «от», без «до»", async () => {
    const one = { ...PRICES, to: null } as Facts;
    expect((await dialog({}, one).say("Какие цены в Сино?")).text).toMatch(/^Сейчас квартиры в районе Сино от 420 000 сомони\. /u);
    expect((await dialog({}, one).say("Нархи хонахо дар Сино чанд?")).text).toMatch(/^Ҳоло дар ноҳияи Сино хонаҳо аз 420 000 сомонӣ сар мешаванд\. /u);
  });
  it("метка модели «об этом объекте», «другое» ответа не меняет; готовая фраза моделью не пересказывается", async () => {
    for (const question of ["property_price", "property_other", "other"]) {
      const model = async () => ({ role: "none", roleQuote: "", question, aboutThisProperty: question !== "other", rooms: "", district: "", budget: "", area: "", floor: "",
        renovation: "", price: "", units: "", callbackWhen: "", callbackQuote: "", textOnly: false, noCall: false, language: "tg", bargain: false, rude: false,
        complaint: false, botQuestion: false, offTopic: false, jobPosition: "", outsidePlace: "" });
      const words = vi.fn(async () => ({ reply: "Нархҳо гуногун." }));
      expect((await dialog({}, PRICES, model, words).say(LIVE[0]!)).text).toBe(TG);
      expect(words).not.toHaveBeenCalled();
    }
  });
  it("пересланный пост не узнан, а вопрос — о ценах района: ответ на вопрос, а не «пришлите номер объекта»", async () => {
    expect(keys(await dialog({ propertyRefUnknown: true }).say(LIVE[0]!))[0]).toBe("catalog_prices");
    expect(keys(await dialog({ propertyRefUnknown: true }, { status: "none" }).say(LIVE[0]!))).toEqual(["ask_property_ref"]);
  });
  it("после заявки — цены без нового вопроса, агенту пометка", async () => {
    const d = dialog();
    expect((await d.say("Хочу купить квартиру, мой номер 900000001")).actions.some(a => a.type === "accept_lead")).toBe(true);
    const r = await d.say("Какие цены в Сино?");
    expect(keys(r)).toEqual(["catalog_prices"]);
    expect(r.actions.some(a => a.type === "append_note")).toBe(true);
  });
});

describe("соседи не меняются", () => {
  it.each(LIVE)("объект известен — цена этого объекта: %s", async text => {
    const d = dialog(AD);
    expect(keys(await d.say(text))).not.toContain("catalog_prices");
    expect(d.queries.some(q => q.prices)).toBe(false);
  });
  it.each(["продаю в Сино, какие цены?", "Продаю квартиру в Сино, сколько стоит?", "У меня квартира в Сино, сколько стоит?", "Хонаамро дар Сино мефурӯшам, нархҳо чанд?",
    "Какие цены на аренду в Сино?", "Нархи иҷораи хона дар Сино чанд?", "Сколько стоят квартиры в Худжанде?", "Нархи хонаҳо дар Хуҷанд чанд?", "Какие цены в Рудаки?",
    "Нархи хонаҳо дар ноҳияи Рӯдакӣ чанд?", "комиссия сколько", "Сколько стоят ваши услуги в Сино?", "Какая комиссия за квартиру в Сино?", "Цена за квадрат в Сино?",
    "Сколько стоит ремонт в Сино?", "Сколько стоит эта квартира в Сино?", "Цена?", "Сколько стоит?", "Нархаш чанд?", "Сколько стоит квартира?", "Хона чанд пул?",
    "Сколько стоят квартиры на Зарафшоне?", "Работа в Сино, какие цены?", "Есть квартиры в Сино до 500 000?", "Дар Сино чанд хона ҳаст?", "Хонаҳо дар Сино чанд ошёна?", "Стоит ли покупать квартиру в Сино?",
    "Цены на квартиры в Сино вырастут?", "Цены на квартиры договорные?", "Почему такие цены в Сино?", "Какие цены на квартиры зарафшон?", "Какие цены на квартиры в ЖК Сафо?", "Нархи хонаҳо дар назди бозор чанд?", "Ищу квартиру в Сино"])("%s", async text => {
    const d = dialog();
    expect(keys(await d.say(text))).not.toContain("catalog_prices");
    expect(d.queries.some(q => q.prices)).toBe(false);
  });
  it("жалоба и грубость — своим путём", async () => {
    const r = await dialog({ leadExists: true }).say("Почему никто не звонит? Обещали позвонить и не позвонили, какие цены в Сино?");
    expect(keys(r)).toEqual(["complaint_ack"]);
  });
  it("разговор продавца — цен каталога нет", async () => {
    const d = dialog();
    await d.say("Хочу продать квартиру");
    expect(keys(await d.say("Какие цены в Сино?"))).not.toContain("catalog_prices");
  });
  it.each(LIVE)("каталог пуст, молчит или выключен — ответ как раньше: %s", async text => {
    const off = dialog({ catalogAnswers: false });
    const before = await off.say(text);
    expect(off.queries).toHaveLength(0);
    for (const status of ["none", "unavailable"] as const) expect((await dialog({}, { status }).say(text)).text).toBe(before.text);
  });
});

describe("цены — той же выборкой и той же проверкой, что «что есть за сумму»", () => {
  const flat = (price: number, over: Row = {}) => ({ shortId: 1, type: "APARTMENT", rooms: 2, areaSqm: 60, price, currency: "TJS", condition: "GOOD",
    district: { name: "Сино" }, match: {}, ...over });
  const text = (amount: string) => ({ ru: `${amount} сомони`, tg: `${amount} сомонӣ` });
  beforeEach(() => { found = []; calls.length = 0; });
  it("от и до — из карточек; подозрительные цены, доллары, посёлок, Рудаки и нежилое не участвуют", async () => {
    found = [flat(900_000), flat(480_000), flat(700_000), flat(60_000), flat(6_500), flat(40_000, { currency: "USD" }), flat(3_000_000, { match: { suburban: true } }),
      flat(5_000_000, { district: { name: "Рудаки" } }), flat(9_000_000, { type: "COMMERCIAL" }), flat(100_000, { type: "LAND" })];
    expect(await operatorCatalogFacts({ prices: true, districtName: "Сино" })).toEqual({ status: "prices",
      what: { ru: "квартиры в районе Сино", tg: "дар ноҳияи Сино хонаҳо" }, from: text("480 000"), to: text("900 000") });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toMatchObject({ districtName: "Сино", type: null });
    expect(Number(calls[0]!.options.limit)).toBeGreaterThan(100);
  });
  it("меньше трёх объектов — только «от»; все по одной цене — тоже", async () => {
    found = [flat(900_000), flat(480_000)];
    expect(await operatorCatalogFacts({ prices: true, districtName: "Сино" })).toMatchObject({ from: text("480 000"), to: null });
    found = [flat(500_000), flat(500_000), flat(500_000)];
    expect(await operatorCatalogFacts({ prices: true })).toMatchObject({ to: null, what: { ru: "квартиры в Душанбе", tg: "дар Душанбе хонаҳо" } });
  });
  it("спросили про квартиры — дома, участки и коммерция не смешаны; среди «хонаҳо» есть дом — «жильё»", async () => {
    found = [flat(900_000), flat(480_000), flat(700_000), flat(2_000_000, { type: "HOUSE" })];
    expect(await operatorCatalogFacts({ prices: true, type: "APARTMENT" })).toMatchObject({ to: text("900 000") });
    expect(await operatorCatalogFacts({ prices: true })).toMatchObject({ to: text("2 000 000"), what: { ru: "жильё в Душанбе", tg: "дар Душанбе хонаҳо" } });
  });
  it("комнаты названы — только столько комнат", async () => {
    found = [flat(480_000, { match: { roomsDelta: 0 } }), flat(900_000, { rooms: 3, match: { roomsDelta: 1 } }), flat(700_000, { rooms: null, match: { roomsDelta: null } })];
    expect(await operatorCatalogFacts({ prices: true, type: "APARTMENT", rooms: 2, districtName: "Исмоили Сомони" })).toEqual({ status: "none" });
    expect(await operatorCatalogFacts({ prices: true, type: "APARTMENT", rooms: 2, districtName: "Сино" })).toEqual({ status: "prices",
      what: { ru: "2-комнатные квартиры в районе Сино", tg: "дар ноҳияи Сино хонаҳои 2-ҳуҷрагӣ" }, from: text("480 000"), to: null });
  });
  it("показать нечего — «нет»", async () => {
    found = [flat(6_500)];
    expect(await operatorCatalogFacts({ prices: true, districtName: "Сино" })).toEqual({ status: "none" });
  });
});

describe("голосовое не открылось: просьба один раз, агенту пометка", () => {
  it("вторая просьба «напишите текстом» не звучит, заявка несёт пометку", async () => {
    let stored: unknown = null;
    const turn = async (current: string, voice: boolean, leadExists = false) => {
      const r = await runOperatorTurn({ storedState: stored, ctx: ctx({ channel: "INSTAGRAM", phoneKnown: false, leadExists }), model: async () => null,
        input: { current, ...(voice ? { attachments: { media: true, ownPost: false, foreignPost: false, voice: "failed" } } : {}) } as never });
      stored = r.stored; return r;
    };
    expect(keys(await turn("", true))).toEqual(["voice_failed"]);
    expect(keys(await turn("", true))).toEqual([]);
    const lead = await turn("Хочу купить квартиру, мой номер 900000001", false);
    const accept = lead.actions.find(a => a.type === "accept_lead") as { note: string } | undefined;
    expect(accept?.note).toMatch(/голосовое/u);
    const after = await turn("", true, true);
    expect(keys(after)).toEqual([]);
    expect(after.actions).toContainEqual(expect.objectContaining({ type: "append_note", note: expect.stringMatching(/голосовое/u) }));
  });
});

describe("узнаём вопрос", () => {
  it("латиница и без спецбукв", () => {
    for (const text of ["narkhi khonaho dar Firdavsi", "skolko stoyat kvartiry v Sino", "нархи хона дар нохияи Шохмансур чанд", "Цены в Исмоили Сомони какие?"]) {
      expect(operatorDistrictPricesAsk(text), text).not.toBeNull();
    }
  });
  it("«2 хонага» — две комнаты, второй раз о них не спрашиваем; «kvartiry v Dushanbe» — город", () => {
    expect(operatorDistrictPricesAsk("2 хонага дар Сино чанд пул мешавад")).toMatchObject({ rooms: 2, districtName: "Сино" });
    expect(operatorDistrictPricesAsk("kvartiry v Dushanbe skolko stoyat")).toMatchObject({ prices: true });
  });
  it("два района в одном вопросе — не выбираем за клиента", () => {
    expect(operatorDistrictPricesAsk("Какие цены в Сино и Фирдавси?")).toBeNull();
  });
});
