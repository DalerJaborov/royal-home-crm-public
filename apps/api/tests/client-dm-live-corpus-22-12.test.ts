import { describe, expect, it, vi } from "vitest";

/**
 * ЖИВОЙ КОРПУС ЛИЧКИ КЛИЕНТОВ (охота на ошибки 22.12.2026, поток B: WhatsApp, Instagram, Facebook).
 *
 * Каждая строка — пересказ живого разговора за 10–22.12 (без имён и номеров, репозиторий публичный), по классу ошибки:
 * русский, таджикский кириллицей, таджикский без особых букв, латиница. Оператор заявок идёт целиком (understand → decide →
 * phrases): модель либо молчит (запасные правила), либо отвечает заданной меткой — так проверяется и проверка метки кодом.
 */
const callAiText = vi.fn(async (): Promise<unknown> => { throw new Error("нет ключа"); });
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: vi.fn(async () => undefined) }));
const { runOperatorTurn } = await import("../src/ai/operator/index.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;
type Turn = Awaited<ReturnType<typeof runOperatorTurn>>;

const ctx = (over: Partial<Ctx> = {}): Ctx => ({
  channel: "WHATSAPP", phoneKnown: false, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: true, ad: { topic: null, propertyId: null },
  focus: null, callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2,
  vacancies: { open: [], contactPhone: "+992 00 000 00 01" }, brandName: "Royal Home", officePhone: "+992 00 000 00 02",
  sellerCommissionPercent: 2, outOfArea: false, ...over,
} as Ctx);

/** Ответ модели по умолчанию: «ничего не поняла»; строка корпуса задаёт только свои поля. */
const MODEL_BASE = {
  role: "none", roleQuote: "", question: "none", aboutThisProperty: false, rooms: "", district: "", budget: "", area: "", floor: "",
  renovation: "", price: "", units: "", callbackWhen: "", callbackQuote: "", textOnly: false, noCall: false, language: "none",
  bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false, jobPosition: "", outsidePlace: "",
};
type ModelAnswer = Partial<Record<keyof typeof MODEL_BASE, unknown>> | null;

async function dialog(lines: string[], over: Partial<Ctx> = {}, models: ModelAnswer[] = []): Promise<Turn[]> {
  let stored: unknown = null; let leadExists = false; const turns: Turn[] = [];
  for (const [i, line] of lines.entries()) {
    const m = models[i] ?? null;
    const r = await runOperatorTurn({
      storedState: stored as never, input: { current: line },
      ctx: ctx({ ...over, ...(leadExists ? { leadExists: true } : {}) }), model: async () => (m ? { ...MODEL_BASE, ...m } : null),
    });
    if (r.actions.some(a => a.type === "accept_lead")) leadExists = true;
    stored = r.stored; turns.push(r);
  }
  return turns;
}
const keys = (t: Turn) => t.steps.map(s => s.key);
const reasons = (t: Turn) => t.actions.map(a => `${a.type}${(a as { reason?: string }).reason ? `:${(a as { reason?: string }).reason}` : ""}`);

// ── 1. «Когда позвонят?» — вопрос, а не жалоба; после жалобы бот не молчит ─────────────────────────────────────────────
describe("1. «когда позвонят?» после заявки", () => {
  const PHONE = "+992 90 000 00 11";
  it.each([
    ["ru", ["Куплю 2-комнатную в Сино", PHONE, "Когда мне позвонят?"]],
    ["tg", ["Хонаи 2-хонагӣ мехарам дар Сино", PHONE, "Кай занг мезанед?"]],
    ["tg без особых букв", ["Хонаи 2 хонаги мехарам дар Сино", PHONE, "Кай занг мезанен?"]],
    ["латиница", ["Xonai 2 xonagi meharam dar Sino", PHONE, "Kay zang mezanen?"]],
  ])("%s: спокойный вопрос — «напомнил специалисту, в рабочее время», разговор открыт", async (_lang, lines) => {
    const turns = await dialog(lines);
    const last = turns[2];
    expect(keys(last)).toContain("lead_status");
    expect(keys(last)).not.toContain("complaint_ack");
    expect(reasons(last)).not.toContain("call_staff:complaint");
    expect(last.text ?? "").toMatch(/рабочее время|вақти корӣ/u);
    expect(last.state.closed).toBe(false);
  });

  it("второй такой же вопрос — уже жалоба (руководителю)", async () => {
    const turns = await dialog(["Куплю квартиру в Сино", PHONE, "Когда мне позвонят?", "Когда позвонят?"]);
    expect(keys(turns[3])).toContain("complaint_ack");
    expect(reasons(turns[3])).toContain("call_staff:complaint");
  });

  it.each([
    ["ru", "Почему до сих пор никто не звонит?"],
    ["tg", "Чаро ҳанӯз занг назадед?"],
  ])("%s: упрёк — жалоба сразу", async (_lang, reproach) => {
    const turns = await dialog(["Куплю квартиру в Сино", PHONE, reproach]);
    expect(keys(turns[2])).toContain("complaint_ack");
  });

  it.each([
    ["ru", "Третий день жду, когда позвонят"],
    ["ru", "Когда позвонят? Вчера писал"],
    ["tg", "Кай занг мезанед, ду рӯз шуд"],
    ["tg без особых букв", "Кай занг мезанен, 3 руз боз интизорам"],
    ["латиница", "Kay zang mezaned 2 ruz shud"],
  ])("%s: «когда позвонят» со сроком ожидания «%s» — жалоба сразу (и без модели, и с её меткой)", async (_lang, text) => {
    for (const model of [null, { complaint: true, question: "status" }] as ModelAnswer[]) {
      const turns = await dialog(["Куплю квартиру в Сино", PHONE, text], {}, [null, null, model]);
      expect(keys(turns[2])).toContain("complaint_ack");
      expect(reasons(turns[2])).toContain("call_staff:complaint");
    }
  });

  it.each([
    ["ru", "Вчера смотрел квартиру, когда позвоните?"],
    ["tg", "Кай занг мезанед, пагоҳ ё баъди ду рӯз?"],
    ["tg без особых букв", "Кай занг мезанед, пагох ё баъди ду руз?"],
    ["ru", "Когда позвоните, завтра или через 2 дня?"],
  ])("%s: «%s» — срок в будущем или не о связи, спокойный вопрос", async (_lang, text) => {
    const turns = await dialog(["Куплю квартиру в Сино", PHONE, text]);
    expect(keys(turns[2])).not.toContain("complaint_ack");
    expect(reasons(turns[2])).not.toContain("call_staff:complaint");
    expect(turns[2].state.closed).toBe(false);
  });

  it("после жалобы новый вопрос по делу не остаётся без ответа", async () => {
    const turns = await dialog(["Куплю квартиру в Сино", PHONE, "Почему до сих пор никто не звонит?", "А 3-комнатная в Шохмансуре есть?"]);
    expect(turns[3].text).toBeTruthy();
    expect(reasons(turns[3])).toContain("call_staff:closed_followup");
  });

  it.each([
    ["спокойный вопрос о звонке", "Когда мне позвонят?"],
    ["отрицание просьбы", "Я ничего не просил"],
  ])("метка модели «жалоба» снимается при явном противоречии: %s", async (_case, text) => {
    const turns = await dialog(["Куплю квартиру в Сино", PHONE, text], {}, [null, null, { complaint: true }]);
    expect(keys(turns[2])).not.toContain("complaint_ack");
    expect(turns[2].understanding.complaint).toBe(false);
  });
});

// ── 1–3. Метку модели («жалоба», «работа», «аренда») код снимает только при ЯВНОМ противоречии (проверка ветки 22.12) ─────
describe("1–3. метка модели без слова из словаря остаётся, если слова клиента ей не противоречат", () => {
  const SELLER = ["Хонаамро мефурӯшам", "4 хуҷра 146 м2 Автоцентр 1 600 000 сомонӣ"];
  it.each([
    ["ru", "Обещали приехать и не приехали"],
    ["tg", "Ака, баҳогузор наомад"],
    ["tg без особых букв", "Се руз шуд касе наомад"],
    ["tg", "Шумо куҷо шудед?"],
    ["латиница", "Va'da dodet, nayomadet"],
  ])("%s: жалоба «%s» доходит до руководителя", async (_lang, text) => {
    const turns = await dialog([...SELLER, text], { phoneKnown: true }, [null, null, { complaint: true }]);
    expect(keys(turns[2])).toContain("complaint_ack");
    expect(reasons(turns[2])).toContain("call_staff:complaint");
  });

  it.each([
    ["ru", "Работа есть?"],
    ["ru", "Хочу устроиться к вам"],
    ["tg", "Дар шумо кор кунам"],
    ["tg без особых букв", "Барои кор навиштам"],
    ["латиница", "Dar shumo kor kunam mumkin?"],
  ])("%s: соискатель «%s» — роль «работа», без «купить или продать?»", async (_lang, text) => {
    const turn = (await dialog([text], { channel: "INSTAGRAM" }, [{ role: "job", roleQuote: text, question: "other" }]))[0];
    expect(turn.understanding.role).toBe("job");
    expect(keys(turn)).not.toContain("ask_role");
    expect(reasons(turn)).not.toContain("accept_lead");
  });

  it.each([
    ["ru", "На месяц квартира нужна"],
    ["ru", "На сутки"],
    ["ru", "Сдаётся?"],
    ["tg", "Барои зиндагӣ муваққатан хона лозим"],
    ["tg без особых букв", "Мувакатан хона лозим"],
    ["латиница", "kiroya xona"],
    ["tg, сумма аренды", "2 хонага бюджет 3000-4000 сомони"],
  ])("%s: аренда «%s» — «арендой не занимаемся», а не покупатель", async (_lang, text) => {
    const turn = (await dialog([text], { channel: "INSTAGRAM" }, [{ role: "rent", roleQuote: text, question: "other" }]))[0];
    expect(keys(turn)).toContain("rent_refusal");
    expect(turn.understanding.role).toBe("rent");
  });

  it.each([
    ["продавец с суммой продажи", "rent", "Хона дар Диагностика, ошёнаи 8, нархаш 560 ҳазор сомонӣ", null],
    ["продавец словами", "rent", "Продаю квартиру в Сино", "seller"],
    ["покупатель словами", "job", "Хочу купить квартиру", "buyer"],
    ["реклама услуг", "job", "Мы делаем рекламу в соцсетях, напишите нам", null],
    ["реклама услуг tg", "job", "Мо реклама дар Instagram мекунем, нависед", null],
  ])("противоречие «%s»: метка «%s» снята", async (_case, label, text, expected) => {
    const turn = (await dialog([text], { channel: "INSTAGRAM" }, [{ role: label, roleQuote: text, question: "other" }]))[0];
    expect(turn.understanding.role).toBe(expected);
    expect(keys(turn)).not.toContain("rent_refusal");
  });
});

// ── 2. Отказ не понимался: «ҳичи», «ҳеҷ чӣ даркор нест», «на мехарам, на мефурӯшам» ─────────────────────────────────────
describe("2. отказ — не роль и не повторный вопрос «купить или продать?»", () => {
  it.each([
    ["tg", "Ҳичи"],
    ["tg", "Ҳеҷ чӣ даркор нест"],
    ["tg", "На мехарам, на мефурӯшам"],
    ["tg без особых букв", "Хичи даркор нест рахмат"],
    ["tg без особых букв", "Хозир на, рахмат"],
    ["латиница", "na meharam na mefurusham"],
    ["ru", "Ничего не надо, спасибо"],
  ])("%s: «%s» после вопроса о роли — мягко попрощаться, роль не ставить", async (_lang, refusal) => {
    for (const model of [null, { role: "seller", roleQuote: refusal }] as ModelAnswer[]) {
      const turns = await dialog(["Салом", refusal], {}, [null, model]);
      expect(turns[1].understanding.role).toBeNull();
      expect(keys(turns[1])).not.toContain("ask_role");
      expect(keys(turns[1])).not.toContain("seller_commission");
      expect(keys(turns[1])).not.toContain("seller_intro");
    }
  });

  it("«на Сино», «на продажу» — не отрицание", async () => {
    expect((await dialog(["Хона мехарам на Сино"]))[0].understanding.role).toBe("buyer");
    expect((await dialog(["Квартира на продажу"]))[0].understanding.role).toBe("seller");
  });
});

// ── 3. «В каком городе работаете?», «кто вы?» без модели — ответ, а не вопрос о роли вместо ответа ────────────────────
describe("3. вопрос о городе работы и «кто вы?» понимаются и без модели", () => {
  it.each([
    ["ru", "В каком городе вы работаете?"],
    ["ru", "Вы где работаете?"],
    ["tg", "Шумо дар кадом шаҳр кор мекунед?"],
    ["tg без особых букв", "Дар кудом шахр кор мекунед"],
    ["латиница", "Shumo dar kudom shahr kor mekuned"],
  ])("%s: «%s» — где работаем", async (_lang, text) => {
    for (const model of [null, { question: "other" }] as ModelAnswer[]) {
      const turn = (await dialog([text], {}, [model]))[0];
      expect(turn.understanding.question).toBe("area");
      expect(keys(turn)).toContain("where_work");
    }
  });

  it.each([
    ["ru", "Кто вы?"],
    ["ru", "Что за компания?"],
    ["tg", "Шумо кистед?"],
    ["tg без особых букв", "Ин чи ширкат?"],
  ])("%s: «%s» — кто мы", async (_lang, text) => {
    const turn = (await dialog([text]))[0];
    expect(keys(turn)).toContain("identity");
  });

  it("город объекта («квартира в каком городе?», «хона дар Душанбе ҳаст?») — не вопрос о работе агентства", async () => {
    for (const text of ["Квартира в каком городе?", "Хона дар Душанбе ҳаст?"]) {
      expect((await dialog([text]))[0].understanding.question).not.toBe("area");
    }
  });
});

// ── 4. Язык: персидский и таджикская латиница — ответ по-таджикски ────────────────────────────────────────────────────
describe("4. язык ответа", () => {
  it.each([
    ["персидский: запись на встречу", ["می‌توانم قرار ملاقاتی رزرو کنم؟"]],
    ["персидский: приветствие", ["سلام"]],
    ["таджикская латиница", ["Salom man xona meharam dar Sino"]],
    ["таджикская латиница, разговорная", ["salom aleykum dom sozo gicho boshan"]],
  ])("%s → таджикский", async (_case, lines) => {
    for (const model of [null, { language: "ru" }] as ModelAnswer[]) {
      const turn = (await dialog(lines, {}, [model]))[0];
      expect(turn.understanding.language).toBe("tg");
      expect(turn.text ?? "").not.toMatch(/Вы хотите|Напишите|Здравствуйте/u);
    }
  });

  it("язык разговора держится на нейтральном («ок», номер): таджикский разговор не переходит на русский", async () => {
    const turns = await dialog(["Хона мехарам дар Сино", "ок", "+992 90 000 00 12"], { channel: "INSTAGRAM", phoneKnown: false });
    for (const turn of turns) if (turn.text) expect(turn.text).not.toMatch(/Спасибо|Напишите|специалист/u);
  });
});

// ── 5. Ссылка уже прислана, а бот просит ссылку ────────────────────────────────────────────────────────────────────────
describe("5. неузнанная ссылка на объект", () => {
  it.each([
    ["ru", ["Здравствуйте", "https://www.instagram.com/reel/EXAMPLE1/"]],
    ["tg", ["Ассалому алайкум", "https://www.instagram.com/p/EXAMPLE2/"]],
  ])("%s: не просить ссылку снова, а номер объекта или скриншот", async (_lang, lines) => {
    const turns = await dialog(lines, { channel: "INSTAGRAM", propertyRefUnknown: true });
    const last = turns[1];
    expect(keys(last)).toContain("ask_property_ref");
    expect(last.text ?? "").not.toMatch(/ссылк|пайванд/u);
    expect(last.text ?? "").toMatch(/скриншот/u);
  });
});

// ── 6. «Подешевле есть?» — подбор, а не торг ──────────────────────────────────────────────────────────────────────────
describe("6. «есть подешевле?» — подбор", () => {
  it.each([
    ["ru", "Подешевле есть?"],
    ["tg", "Ягон хонаи қуттӣ арзон надорӣ"],
    ["tg без особых букв", "Арзонтараш хаст?"],
    ["латиница", "arzontar dored?"],
  ])("%s: «%s» — без строки про торг, вопрос о бюджете покупателя", async (_lang, text) => {
    for (const model of [null, { bargain: true, question: "other" }] as ModelAnswer[]) {
      const turn = (await dialog([text], {}, [model]))[0];
      expect(turn.understanding.bargain).toBe(false);
      expect(keys(turn)).not.toContain("bargain");
      expect(keys(turn)).not.toContain("details_by_agent");
    }
  });

  it.each([
    ["ru", "Дорого, можно дешевле?"],
    ["ru", "Скидка будет?"],
    ["tg", "Нархаш кам мешавад?"],
  ])("%s: «%s» — это торг", async (_lang, text) => {
    expect((await dialog([text]))[0].understanding.bargain).toBe(true);
  });
});

// ── 6б. Пожелание «арзонтар бошад» в перечне — подбор, торг только глаголом торга или на объекте в разговоре (проверка 22.12) ──
describe("6б. «пусть будет дешевле» — пожелание к поиску, а не торг", () => {
  const UU = "11111111-1111-4111-8111-111111111111";
  const AD = { ad: { topic: "property", propertyId: UU },
    focus: { propertyId: UU, shortId: 164, priceText: { ru: "650 000 сомони", tg: "650 000 сомонӣ" }, sold: false, place: "Сино, Душанбе" } } as Partial<Ctx>;
  it.each([
    ["tg", "Фарқ надорад, арзонтар бошад"],
    ["tg без особых букв", "Фарк надорад арзонтар бошад"],
    ["tg", "Ба нархи арзонтар"],
    ["tg", "Бе таъмир, арзон бошад"],
    ["ru", "Нужна подешевле"],
  ])("%s: «%s» — без строки про торг (и на рекламе объекта, и с меткой модели «торг»)", async (_lang, text) => {
    for (const over of [{ channel: "FACEBOOK" }, { channel: "FACEBOOK", ...AD }] as Partial<Ctx>[]) {
      for (const model of [null, { bargain: true }] as ModelAnswer[]) {
        const turn = (await dialog([text], over, [model]))[0];
        expect(turn.understanding.bargain).toBe(false);
        expect(keys(turn)).not.toContain("bargain");
      }
    }
  });

  it.each([
    ["ru, объект в разговоре", "Дешевле?", AD],
    ["ru, объект в разговоре", "Дорого", AD],
    ["tg, глагол торга", "Арзонтар кунед", {}],
    ["ru, глагол торга", "Дешевле не отдадите?", {}],
  ])("%s: «%s» — по-прежнему торг", async (_case, text, over) => {
    const turn = (await dialog([text], { channel: "FACEBOOK", ...(over as Partial<Ctx>) }))[0];
    expect(turn.understanding.bargain).toBe(true);
    expect(keys(turn)).toContain("bargain");
  });
});

// ── 7. Аренда и работа от модели — только со словами клиента ─────────────────────────────────────────────────────────
describe("7. роль «аренда» и «работа» проверяет код", () => {
  it.each([
    ["tg", "Хона дар Диагностика, бари донишгоҳи тиҷоратӣ, ошёнаи 8, нархаш 560 ҳазор сомонӣ"],
    ["tg без особых букв", "Хона дар Диагностика бари донишгохи тичорати 8 этаж нархаш 560 хазор"],
  ])("%s: «тиҷоратӣ» (торговый) — не аренда, и метку модели «аренда» код не берёт", async (_lang, text) => {
    for (const model of [null, { role: "rent", roleQuote: "тиҷоратӣ" }] as ModelAnswer[]) {
      const turn = (await dialog([text], {}, [model]))[0];
      expect(turn.understanding.role).not.toBe("rent");
      expect(keys(turn)).not.toContain("rent_refusal");
    }
  });

  it.each([
    ["ru", "Мы делаем рекламу в соцсетях, напишите нам"],
    ["tg", "Мо реклама дар Instagram мекунем, нависед"],
  ])("%s: реклама чужих услуг — не кандидат на работу", async (_lang, text) => {
    const turn = (await dialog([text], {}, [{ role: "job", roleQuote: text.split(" ")[1] }]))[0];
    expect(turn.understanding.role).not.toBe("job");
    expect(turn.handoff).toBeUndefined();
  });

  it.each([
    ["ru", "Хочу снять квартиру"],
    ["tg", "Хона ба иҷора даркор"],
    ["tg без особых букв", "Хона ба ичора даркор"],
  ])("%s: настоящая аренда — по-прежнему «арендой не занимаемся»", async (_lang, text) => {
    const turn = (await dialog([text], {}, [{ role: "rent", roleQuote: text }]))[0];
    expect(keys(turn)).toContain("rent_refusal");
  });

  it("кандидат («кор лозим») — по-прежнему к рекрутеру", async () => {
    const turn = (await dialog(["Ассалому алейкум, кор лозим"], {}, [{ role: "job", roleQuote: "кор лозим" }]))[0];
    expect(turn.understanding.role).toBe("job");
  });
});

// ── 8. «Это точно скажет специалист» — только на вопрос, а не на перечень пожеланий ──────────────────────────────────────
describe("8. перечень пожеланий — не вопрос специалисту", () => {
  const BUYER = { role: "buyer", roleQuote: "" } as const;
  it.each([
    ["tg без особых букв, WhatsApp", ["Мехохам хона харам", "Дар тарафи Водонасос аз 60 то 70 квадрат ба нархи аз 500 то 600 хазор доми нав бошад"], {},
      { question: "property_price", area: "60-70", district: "Водонасос" }],
    ["tg, Instagram", ["Салом", "Мо хонаи 2-хонагӣ даркор дорем"], { channel: "INSTAGRAM" }, { question: "property_other", rooms: "2" }],
    ["tg без особых букв, Instagram", ["Салом", "Мода хона дар тарафи 33 микрорайон даркор"], { channel: "INSTAGRAM" },
      { question: "property_other", district: "33 микрорайон" }],
    ["ru, Facebook", ["Добрый день", "Нужна 2-комнатная в Сино до 500 тысяч"], { channel: "FACEBOOK" },
      { question: "property_price", rooms: "2", district: "Сино" }],
    ["латиница", ["Salom", "Mo xonai 2 xonagi dar Sino darkor dorem"], { channel: "INSTAGRAM" }, { question: "property_other", rooms: "2", district: "Сино" }],
  ])("%s: подтвердить и спросить недостающее, без «это скажет специалист»", async (_lang, lines, over, model) => {
    const turns = await dialog(lines as string[], over as Partial<Ctx>, [null, { ...BUYER, roleQuote: (lines as string[])[1].split(" ")[0], ...(model as object) }]);
    const last = turns[1];
    expect(keys(last)).not.toContain("details_by_agent");
    expect(last.text).toBeTruthy();
  });

  it.each([
    ["tg", "Манзилро чӣ тавр санҷам, то харам?"],
    ["ru", "Какие документы нужны для покупки?"],
  ])("%s: настоящий вопрос без ответа у бота — по-прежнему «скажет специалист»", async (_lang, text) => {
    const turn = (await dialog([text], { channel: "INSTAGRAM" }, [{ question: "other", role: "buyer", roleQuote: text.split(" ")[0] }]))[0];
    expect(keys(turn).some(key => key === "details_by_agent" || key === "topic_by_agent")).toBe(true);
  });
});
