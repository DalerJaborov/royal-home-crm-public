import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * «В КАКИХ РАЙОНАХ У ВАС ЕСТЬ?» (живой случай 25.12.2026, WhatsApp, клиент с рекламы: бот ответил «работаем в Душанбе» и спросил
 * роль). Районы — из каталога той же выборкой, что «что есть за сумму»; «где работаете», «где офис», «где эта квартира» — прежние.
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
const { operatorDistrictsAsk } = await import("../src/ai/operator/turnAsks.js");
const { operatorCatalogFacts } = await import("../src/lib/operatorCatalogAnswer.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;
type Facts = import("../src/ai/operator/types.js").OperatorCatalogFacts;
type Query = import("../src/ai/operator/types.js").OperatorCatalogQuery;

const DISTRICTS: Facts = { status: "districts", districts: { ru: ["Сино", "Фирдавси", "Шохмансур"], tg: ["Сино", "Фирдавсӣ", "Шоҳмансур"] } };
const FOCUS = { propertyId: "11111111-1111-4111-8111-111111111214", shortId: 214, sold: false, place: "Сино, Душанбе", priceText: { ru: "500 000 сомони", tg: "500 000 сомонӣ" } };
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ channel: "WHATSAPP", phoneKnown: true, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:00", tg: "пагоҳ аз соати 09:00" }, recruiterPath: false, ad: { topic: null, propertyId: null }, focus: null,
  callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2, vacancies: { open: [], contactPhone: "+992 00 000 00 01" },
  brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, afterLeadReplies: true,
  workHours: { from: "09:00", to: "18:00" }, catalogAnswers: true, ...over });
function dialog(over: Partial<Ctx> = {}, facts: Facts = DISTRICTS, model: () => Promise<unknown> = async () => null) {
  let stored: unknown = null;
  let leadExists = false;
  const recent: { role: "user" | "assistant"; text: string }[] = [];
  const queries: Query[] = [];
  return { queries, async say(text: string) {
    const r = await runOperatorTurn({ storedState: stored, ctx: ctx({ ...over, leadExists: leadExists || over.leadExists === true }), model,
      input: { current: text, recent: recent.slice(-8) },
      catalog: async q => { queries.push(q); return q.districts ? facts : { status: "none" }; } });
    stored = r.stored;
    if (r.actions.some(a => a.type === "accept_lead")) leadExists = true;
    recent.push({ role: "user", text });
    if (r.text) recent.push({ role: "assistant", text: r.text });
    return r;
  } };
}
const keys = (r: { steps: { key: string }[] }) => r.steps.map(s => s.key);

describe("живой случай: районы наличия и один вопрос", () => {
  it("по-русски", async () => {
    const d = dialog();
    const r = await d.say("В каком районе города у вас есть");
    expect(r.text).toBe("Сейчас варианты есть в таких районах: Сино, Фирдавси и Шохмансур. Напишите, пожалуйста, бюджет, и расскажем подробнее.");
    expect(r.actions.some(a => a.type === "accept_lead")).toBe(false);
    expect(d.queries).toEqual([{ districts: true }]);
    // Район клиент не называл — в память он не попал; ответ суммой ведёт дальше обычным путём.
    expect(r.state.details.district ?? "").toBe("");
    expect(r.state.role).toBe("buyer");
    expect((await d.say("Ищу квартиру до 500 000 сомони")).state.details.budget).toMatch(/500/u);
  });
  it("по-таджикски", async () => {
    const r = await dialog().say("Дар кадом ноҳия хона доред?");
    expect(r.language).toBe("tg");
    expect(r.text).toBe("Ҳоло дар ин ноҳияҳо вариантҳо дорем: Сино, Фирдавсӣ ва Шоҳмансур. Нависед, то чанд пул, ҳамаашро мегӯем.");
  });
  it("сумма названа — вопрос о комнатах; названо всё — без вопроса о деталях", async () => {
    const d = dialog({ channel: "INSTAGRAM", phoneKnown: false });
    const r = await d.say("В каких районах у вас есть квартиры до 600 000 сомони?");
    expect(keys(r)).toEqual(["catalog_districts", "role_details_missing"]);
    expect(r.text).toMatch(/сколько комнат/u);
    expect(d.queries[0]).toMatchObject({ districts: true, budgetMaxTjs: 600_000, type: "APARTMENT" });
    const full = await dialog().say("В каких районах есть 2-комнатные квартиры до 600 000 сомони?");
    expect(keys(full)[0]).toBe("catalog_districts");
    expect(keys(full)).not.toContain("role_details_missing");
  });
  it("метка модели «где работаете» или «об этом объекте» ответа не меняет", async () => {
    for (const question of ["area", "property_other"]) {
      const model = async () => ({ role: "none", question, aboutThisProperty: question !== "area", rooms: "", district: "", budget: "", area: "", floor: "",
        renovation: "", price: "", units: "", callbackWhen: "", callbackQuote: "", textOnly: false, noCall: false, language: "ru", bargain: false, rude: false,
        complaint: false, botQuestion: false, offTopic: false, jobPosition: "", outsidePlace: "" });
      expect(keys(await dialog({}, DISTRICTS, model).say("в каком районе города у вас есть"))[0]).toBe("catalog_districts");
    }
  });
  it("клиент с рекламы объекта: районы, а не место объекта; после заявки — районы без вопросов", async () => {
    const ad = { ad: { topic: "property", propertyId: "11111111-1111-4111-8111-111111111214" }, focus: FOCUS } as unknown as Partial<Ctx>;
    expect(keys(await dialog(ad).say("В каких районах у вас ещё есть квартиры?"))[0]).toBe("catalog_districts");
    const after = await dialog({ leadExists: true }).say("А в каких районах у вас есть?");
    expect(keys(after)).toEqual(["catalog_districts"]);
  });
});

describe("узнаём вопрос о наличии", () => {
  it.each(["в каком районе города у вас есть", "В каких районах есть квартиры?", "Какие районы у вас есть?", "где у вас квартиры", "Где у вас есть дома?",
    "Районы какие есть", "В каких районах продаёте?", "Есть 2-комнатные? В каких районах?", "кадом ноҳия доред", "Дар кадом ноҳияҳо хона доред?",
    "Кадом район хона дорен", "Хонаҳо дар куҷо?", "Дар куҷо хона доред?", "dar kadom rayon xona doren", "Кадом тараф хонаҳо доред"])("%s", text => {
    expect(operatorDistrictsAsk(text)).toBe("sure");
  });
  it.each(["Где ваш офис?", "Где вы работаете?", "В каких районах вы работаете?", "Дар кадом ноҳия кор мекунед?", "Офисатон дар куҷо?", "Вы где?",
    "Где находится эта квартира?", "Ин хона дар кадом ноҳия?", "Квартира ещё есть? В каком районе?", "В каком районе квартира?", "Где квартира?",
    "Квартира ещё есть, в каком районе?", "Хона дар куҷо?", "Адресаш куҷо?", "Есть квартира в Сино?", "У меня есть квартира в хорошем районе", "Какой район лучше, есть разница?",
    "В каком районе школа есть?", "Куҷо?"])("не наличие: %s", text => {
    expect(operatorDistrictsAsk(text)).toBeNull();
  });
  it("«ҳаст» — «есть» или «находится»: при известном объекте это вопрос о нём", async () => {
    expect(operatorDistrictsAsk("Дар кадом ноҳия ҳаст?")).toBe("loose");
    const ad = { ad: { topic: "property", propertyId: "11111111-1111-4111-8111-111111111214" }, focus: FOCUS } as unknown as Partial<Ctx>;
    expect(keys(await dialog(ad).say("Дар кадом ноҳия ҳаст?"))).toContain("property_place");
    expect(keys(await dialog().say("Дар кадом ноҳия хона ҳаст?"))[0]).toBe("catalog_districts");
  });
});

describe("прежние ответы", () => {
  const TEXTS = ["в каком районе города у вас есть", "Дар кадом ноҳия хона доред?", "где у вас квартиры"];
  it.each(TEXTS)("каталог пуст, молчит или выключен — ответ как раньше: %s", async text => {
    const before = await dialog({ catalogAnswers: false }).say(text);
    expect(keys(before)).not.toContain("catalog_districts");
    const { districtsQuery: _q, ...plain } = before.understanding;
    for (const status of ["none", "unavailable"] as const) {
      const r = await dialog({}, { status }).say(text);
      expect(keys(r)).not.toContain("catalog_districts");
      const { districtsQuery: _r, ...same } = r.understanding;
      expect(same).toEqual(plain);
    }
  });
  it("рубильник выключен — каталог о районах не спрашиваем", async () => {
    const d = dialog({ catalogAnswers: false });
    await d.say("в каком районе города у вас есть");
    expect(d.queries).toHaveLength(0);
  });
  it.each([["Где ваш офис?", "office_address"], ["Офисатон дар куҷо?", "office_address"], ["В каком городе вы работаете?", "where_work"]])(
    "%s — %s", async (text, key) => {
      const d = dialog();
      expect(keys(await d.say(text))).toContain(key);
      expect(d.queries).toHaveLength(0);
    });
  it("«где находится эта квартира» на рекламе объекта — место объекта", async () => {
    const d = dialog({ ad: { topic: "property", propertyId: "11111111-1111-4111-8111-111111111214" }, focus: FOCUS } as unknown as Partial<Ctx>);
    expect(keys(await d.say("Где находится эта квартира?"))).toContain("property_place");
    expect(d.queries).toHaveLength(0);
  });
  it("продавец, аренда и другой город районов из каталога не получают", async () => {
    const seller = dialog();
    await seller.say("Хочу продать квартиру");
    expect(keys(await seller.say("В каких районах у вас есть квартиры?"))).not.toContain("catalog_districts");
    for (const text of ["В каких районах есть квартиры в аренду?", "Дар кадом ноҳия хонаи иҷора доред?", "В каком районе Худжанда у вас есть квартиры?"]) {
      expect(keys(await dialog().say(text)), text).not.toContain("catalog_districts");
    }
  });
});

describe("районы — той же выборкой, что «что есть за сумму»", () => {
  const flat = (district: string | null, price = 600_000, match: Row = {}, rooms = 2) => ({ shortId: 1, type: "APARTMENT", rooms, areaSqm: 60, price, currency: "TJS",
    condition: "GOOD", district: district ? { name: district } : null, match });
  beforeEach(() => { found = []; calls.length = 0; });
  it("один вызов общего подбора; больше вариантов — первым; Рудаки, посёлок, загородное и подозрительная цена не названы", async () => {
    found = [flat("Фирдавси"), flat("Сино"), flat("Сино"), flat("Рудаки"), flat("Гулистон"), flat(null), flat("Шохмансур", 60_000),
      flat("Исмоили Сомони", 600_000, { suburban: true })];
    expect(await operatorCatalogFacts({ districts: true })).toEqual({ status: "districts",
      districts: { ru: ["Сино", "Фирдавси"], tg: ["Сино", "Фирдавсӣ"] } });
    expect(calls).toHaveLength(1);
    expect(Number(calls[0]!.options.limit)).toBeGreaterThan(100);
  });
  it("названы сумма и комнаты — только районы, где есть ровно такое", async () => {
    found = [flat("Сино", 600_000, { roomsDelta: 0 }), flat("Фирдавси", 700_000, { roomsDelta: 0, overBudget: true }), flat("Шохмансур", 600_000, { roomsDelta: 1 }, 3)];
    expect(await operatorCatalogFacts({ districts: true, rooms: 2, budgetMaxTjs: 650_000 })).toMatchObject({ districts: { ru: ["Сино"] } });
  });
  it("показать нечего — «нет»", async () => {
    found = [flat("Рудаки")];
    expect(await operatorCatalogFacts({ districts: true })).toEqual({ status: "none" });
  });
});
