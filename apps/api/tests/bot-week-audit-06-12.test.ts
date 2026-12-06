import { afterAll, describe, expect, it, vi } from "vitest";

// Живых вызовов модели нет: транспорт (callAiText) подменён, остальное в модуле — настоящее (audit:mocks).
const callAiText = vi.fn(async (): Promise<unknown> => { throw new Error("нет ключа на стенде"); });
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));

const alertClientWaiting = vi.fn(async (): Promise<string> => "agent");
vi.mock("../src/lib/clientWaitingAlert.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/clientWaitingAlert.js")>()), alertClientWaiting }));

const { understandingFromModel } = await import("../src/ai/operator/understand.js");
const { initialOperatorState } = await import("../src/ai/operator/decide.js");
const { runOperatorTurn } = await import("../src/ai/operator/index.js");
const { guardPublicBargain, promisesBargain, promisesBargainOutcome, PUBLIC_BARGAIN_FALLBACK, PUBLIC_BARGAIN_CAVEAT } = await import("../src/ai/publicBargainGuard.js");
const { cleanPublicCommentReply } = await import("../src/messengers/comments.js");
const { prisma } = await import("../src/db.js");
const { analyzeCall, NO_AGENT_SUMMARY_MARK } = await import("../src/ai/callAnalysis.js");
const { alertRejectedCustomerDelivery } = await import("../src/lib/customerDeliveryRejectedAlert.js");
type Ctx = import("../src/ai/operator/types.js").OperatorContext;

/**
 * АУДИТ БОТА ЗА НЕДЕЛЮ (06.12.2026): К3 (ответ не на вопрос), К6 (язык по ролику), К4 (обещание торга под постом),
 * К7 (разговор без агента без итога). Все фразы и номера выдуманы по образцу живых, без личных данных.
 * К1 (пропущенный по карточке без хозяина → дежурному) — tests/incoming-operator.test.ts, К5 (отказ площадки) —
 * tests/customer-delivery-jobs.test.ts (задание зовёт сигнал) и здесь (кому и когда сигнал).
 */
const ctx = (over: Partial<Ctx> = {}): Ctx => ({ channel: "INSTAGRAM", phoneKnown: false, leadExists: false, leadPending: false, cardAgentActive: true,
  noAgentWhen: { ru: "завтра с 09:30", tg: "пагоҳ аз соати 09:30" }, recruiterPath: true, ad: { topic: null, propertyId: null },
  focus: null, callbackWhen: { ru: "в ближайшее время", tg: "ба зудӣ" }, maxPhoneAsks: 2,
  vacancies: { open: [], contactPhone: "+992 00 000 00 01" }, brandName: "Royal Home", officePhone: "+992 00 000 00 02", sellerCommissionPercent: 2, outOfArea: false, ...over });
const answer = (over: Record<string, unknown> = {}) => ({ role: "none", roleQuote: "", question: "none", aboutThisProperty: false,
  rooms: "", district: "", budget: "", area: "", floor: "", renovation: "", price: "", units: "", callbackWhen: "", callbackQuote: "",
  textOnly: false, noCall: false, language: "none", bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false,
  jobPosition: "", outsidePlace: "", ...over });
const focus = { propertyId: "6f1c2d3e-0000-4000-8000-000000000901", shortId: 901, priceText: { ru: "650 000 сомони", tg: "650 000 сомонӣ" }, sold: false };
const propertyAd = () => ctx({ ad: { topic: "property", propertyId: focus.propertyId }, focus });
const keys = (steps: { key: string }[]) => steps.map((step) => step.key);

describe("К3. Вопрос об услугах и записи на рекламе объекта — сначала свой ответ", () => {
  /**
   * В ответе не больше двух шагов (OPERATOR_MAX_STEPS, SPEC «одна мысль»): ответ на вопрос и предложение звонка. Строка объекта
   * этим ходом не звучит вместо ответа — она ещё не «сказана» (propertyLineFor пуст) и идёт следующим ходом.
   */
  it("«Какие услуги вы предлагаете?» на рекламе объекта: этим ходом ответ об услугах, строка объекта — следующим", async () => {
    const first = await runOperatorTurn({ storedState: null, input: { current: "Здравствуйте, какие услуги вы предлагаете?" }, ctx: propertyAd(),
      model: async () => answer({ question: "services", language: "ru" }) });
    expect(keys(first.steps)).toEqual(["greet", "services_intro", "offer_call"]);
    expect(first.state.flags.propertyLineFor).toBeNull();
    const next = await runOperatorTurn({ storedState: JSON.parse(JSON.stringify(first.stored)), input: { current: "Расскажите про эту квартиру" },
      ctx: propertyAd(), model: async () => answer({ question: "property_other", aboutThisProperty: true, language: "ru" }) });
    expect(keys(next.steps)[0]).toBe("property_price");
  });

  it("«Можно записаться на приём?»: ответ про встречу по телефону, а не цена объекта вместо него", async () => {
    const result = await runOperatorTurn({ storedState: null, input: { current: "Можно к вам записаться на приём?" }, ctx: propertyAd(),
      model: async () => answer({ question: "none", language: "ru" }) });
    expect(keys(result.steps)).toEqual(["appointment_by_phone", "offer_call"]);
    expect(result.state.flags.propertyLineFor).toBeNull();
    expect(result.text).toMatch(/по телефону/u);
  });

  it("«Запишите мой номер» — не запись на приём", () => {
    const checked = understandingFromModel(answer({ language: "ru" }), { current: "Запишите мой номер, пожалуйста" }, initialOperatorState(), ctx())!;
    expect(checked.understanding.appointmentQuestion).toBe(false);
  });

  it("метка модели «где работаете» без вопроса о городе отбрасывается: «Какой район?», «Сколько стоят услуги?»", () => {
    for (const current of ["Какой район?", "Сколько стоят услуги?", "Квадрат чанд аст?", "Где находится квартира?", "Хона дар кучо?", "Где вы видели эту квартиру?"]) {
      const checked = understandingFromModel(answer({ question: "area", language: "ru" }), { current }, initialOperatorState(), ctx())!;
      expect(checked.understanding.question, current).not.toBe("area");
    }
  });

  it("настоящий вопрос о городе метку сохраняет: «Вы только в Душанбе работаете?», «Дар Хучанд кор мекунед?»", () => {
    for (const current of ["Вы только в Душанбе работаете?", "Дар Хучанд ҳам кор мекунед?", "А где вы работаете?", "Шумо дар куҷо?",
      "Вы где находитесь?", "Где ваш офис?", "Шумо аз куҷо?", "Вы в каком районе работаете?",
      "А где вы?", "Вы где?", "Шумо куҷо ҳастед?"]) {
      const checked = understandingFromModel(answer({ question: "area", language: "ru" }), { current }, initialOperatorState(), ctx())!;
      expect(checked.understanding.question, current).toBe("area");
    }
  });
});

describe("К6. Язык ответа — по словам клиента, а не по озвучке присланного ролика", () => {
  const transcript = "Хонаи зебо дар маркази шаҳр, се ҳуҷра, таъмири нав, ҳамаи шароит ҳаст.";
  const typed = "Хочу купить эту квартиру, сколько стоит?";

  it("ролик с таджикской озвучкой + русская фраза → ответ по-русски, даже если модель сказала «таджикский»", async () => {
    const result = await runOperatorTurn({ storedState: null, input: { current: `${transcript}\n${typed}`, typedText: typed }, ctx: ctx(),
      model: async () => answer({ role: "buyer", roleQuote: "Хочу купить", question: "property_other", language: "tg" }) });
    expect(result.language).toBe("ru");
  });

  it("без ролика (своё голосовое) язык по-прежнему по всему тексту хода", async () => {
    const result = await runOperatorTurn({ storedState: null, input: { current: transcript }, ctx: ctx(),
      model: async () => answer({ question: "property_other", language: "tg" }) });
    expect(result.language).toBe("tg");
  });
});

describe("К4. Торг под постом: можно, но с оговоркой про хозяина (владелец 06.12.2026)", () => {
  it("«торг есть» без хозяина получает оговорку (ru и tg)", () => {
    expect(guardPublicBargain("Цена 650 000 сомони, торг всегда есть.")).toBe(`Цена 650 000 сомони, торг всегда есть. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Нархаш 650 000 сомонӣ. Савдо ҳаст, ба директ нависед."))
      .toBe(`Нархаш 650 000 сомонӣ. Савдо ҳаст, ба директ нависед. ${PUBLIC_BARGAIN_CAVEAT.tg}`);
    expect(guardPublicBargain("Да, торг есть.")).toBe(`Да, торг есть. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Ха, савдо хаст.")).toBe(`Ха, савдо хаст. ${PUBLIC_BARGAIN_CAVEAT.tg}`);
    expect(guardPublicBargain("Торг есть, цена 650 000 сомони.")).toBe(`Торг есть, цена 650 000 сомони. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
  });

  it("оговорка уже есть — ответ без изменений (обе формы)", () => {
    for (const text of [
      "Торг возможен, цену согласуем с хозяином квартиры.",
      "Торг есть, агент обсудит цену с собственником.",
      "Савдо мешавад, нархро бо соҳибхона мувофиқа мекунем.",
      PUBLIC_BARGAIN_FALLBACK.ru,
      PUBLIC_BARGAIN_FALLBACK.tg,
    ]) expect(guardPublicBargain(text), text).toBe(text);
  });

  it("обещание исхода вырезается: сумма, процент, «точно», «сделаем скидку» (ru и tg)", () => {
    expect(guardPublicBargain("Цена 650 000 сомони, скидка 5 000 $.")).toBe(`Цена 650 000 сомони. ${PUBLIC_BARGAIN_FALLBACK.ru}`);
    expect(guardPublicBargain("Торг точно будет, пишите в директ.")).toBe(`Пишите в директ. ${PUBLIC_BARGAIN_FALLBACK.ru}`);
    expect(guardPublicBargain("Скидка будет, пишите в директ.")).toBe(`Пишите в директ. ${PUBLIC_BARGAIN_FALLBACK.ru}`);
    expect(guardPublicBargain("Уступят 10%!")).toBe(PUBLIC_BARGAIN_FALLBACK.ru);
    expect(guardPublicBargain("Сделаем скидку, не переживайте.")).toBe(`Не переживайте. ${PUBLIC_BARGAIN_FALLBACK.ru}`);
    expect(guardPublicBargain("Нархаш 650 000 сомонӣ. Ҳатман савдо мешавад!")).toBe(`Нархаш 650 000 сомонӣ. ${PUBLIC_BARGAIN_FALLBACK.tg}`);
    expect(guardPublicBargain("Тахфиф медиҳем.")).toBe(PUBLIC_BARGAIN_FALLBACK.tg);
    // Обещание исхода вырезано, а мягкое «торг есть» осталось: только короткая оговорка, без второй фразы о торге.
    expect(guardPublicBargain("Торг есть. Скидка 5 000 $ точно.")).toBe(`Торг есть. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(promisesBargainOutcome("Торг есть")).toBe(false);
    expect(promisesBargainOutcome("Торг точно есть")).toBe(true);
  });

  it("ревью: цена и проценты рядом с торгом не режутся, отрицание — только своей части, язык и точка", () => {
    expect(guardPublicBargain("Торг есть цена 650 000 сомони.")).toBe(`Торг есть цена 650 000 сомони. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Торг возможен, предоплата 30%.")).toBe(`Торг возможен, предоплата 30%. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Торг уместен для квартиры 85 м².")).toBe(`Торг уместен для квартиры 85 м². ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Скидки для военных нет, торг есть.")).toBe(`Скидки для военных нет, торг есть. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Торга нет, но скидка 5 000 будет.")).toBe("Торга нет.");
    expect(guardPublicBargain("Ҳа, арзон мекунем.")).toBe(PUBLIC_BARGAIN_FALLBACK.tg);
    expect(guardPublicBargain("Торг возможен, хозяин адекватный.")).toBe(`Торг возможен, хозяин адекватный. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Квартира на проспекте Рудакӣ, торг есть.")).toBe(`Квартира на проспекте Рудакӣ, торг есть. ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Торг возможен (подробности в директ)")).toBe(`Торг возможен (подробности в директ). ${PUBLIC_BARGAIN_CAVEAT.ru}`);
    expect(guardPublicBargain("Торг есть, обсудим с собственницей.")).toBe("Торг есть, обсудим с собственницей.");
  });

  it("без слов о торге и с отрицанием — без изменений", () => {
    for (const text of ["Цена 650 000 сомони.", "Торга нет, цена окончательная.", "Про торг напишем вам в личку."]) {
      expect(guardPublicBargain(text)).toBe(text);
    }
    expect(promisesBargain("Торг есть!")).toBe(true);
    expect(promisesBargain("Торг есть, нет проблем")).toBe(true);
    expect(promisesBargain("Скидок нет")).toBe(false);
    expect(promisesBargain("Без торга, цена окончательная")).toBe(false);
  });

  it("место, а не торг: «торговый центр», «маркази савдо» не трогаются", () => {
    for (const text of ["Рядом торговый центр, всё есть.", "Дар назди маркази савдо, ҳама шароит ҳаст.", "Рядом торговая улица, магазины есть."]) {
      expect(guardPublicBargain(text), text).toBe(text);
    }
  });

  it("дверь публичного ответа (cleanPublicCommentReply): торг остаётся, оговорка про хозяина есть, суммы скидки нет", () => {
    const soft = cleanPublicCommentReply("Квартира в Сино, 650 000 сомони. Торг есть всегда!", "Цена?");
    expect(soft).toContain("650 000");
    expect(soft).toMatch(/торг/iu);
    expect(soft).toMatch(/хозяин/iu);
    const hard = cleanPublicCommentReply("Квартира в Сино, 650 000 сомони. Скидка 5 000 $!", "Цена?");
    expect(hard).not.toMatch(/5 000/u);
    expect(hard).toMatch(/хозяин/iu);
  });
});

describe("К7. Разговор без агента — итог в записи, оценки агента нет", () => {
  const runId = Date.now();
  const clientIds: string[] = [];
  const transcript = "Здравствуйте, я звоню по объявлению о квартире, хочу узнать цену и район. ".repeat(4);

  afterAll(async () => {
    await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  });

  async function noAgentCall() {
    const client = await prisma.client.create({ data: { fullName: `Звонивший ${runId}-${clientIds.length}`,
      phone: `+99255${String(runId).slice(-6)}${clientIds.length}`, source: "PHONE_CALL", kind: "OTHER" } });
    clientIds.push(client.id);
    return prisma.interaction.create({ data: { clientId: client.id, type: "CALL", actorKind: "SYSTEM", notes: "Входящий звонок", transcript } });
  }

  it("итог дописывается в запись разговора, CallAnalysis не заводится, повтор второй итог не пишет", async () => {
    const call = await noAgentCall();
    callAiText.mockResolvedValueOnce({ score: 50, summary: "Покупатель спросил цену и район квартиры", outcome: "WAITING_CALL" });
    await expect(analyzeCall(call.id)).resolves.toEqual({ ok: true });
    const saved = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id }, select: { notes: true } });
    expect(saved.notes).toContain(NO_AGENT_SUMMARY_MARK);
    expect(saved.notes).toContain("Покупатель спросил цену");
    expect(await prisma.callAnalysis.findUnique({ where: { interactionId: call.id } })).toBeNull();

    callAiText.mockClear();
    await expect(analyzeCall(call.id)).resolves.toMatchObject({ ok: false, reason: "разбор уже есть" });
    expect(callAiText).not.toHaveBeenCalled();
  });

  it("рубильник выключен — как раньше: «звонок без агента», модель не зовётся", async () => {
    const call = await noAgentCall();
    const before = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { callSummaryWithoutAgentEnabled: true } });
    await prisma.settings.upsert({ where: { id: "singleton" }, update: { callSummaryWithoutAgentEnabled: false }, create: { id: "singleton", callSummaryWithoutAgentEnabled: false } });
    try {
      callAiText.mockClear();
      await expect(analyzeCall(call.id)).resolves.toMatchObject({ ok: false, reason: "звонок без агента" });
      expect(callAiText).not.toHaveBeenCalled();
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { callSummaryWithoutAgentEnabled: before?.callSummaryWithoutAgentEnabled ?? true } });
    }
  });
});

describe("К5. Площадка отклонила ответ бота — человек узнаёт через дверь «клиент ждёт»", () => {
  type PartRow = { conversationId: string | null; channel: string; status: string; sourceKind: string; attempts: { outcome: string }[] };
  const part = (over: Partial<PartRow> = {}): PartRow => ({ conversationId: "conv-invented-1", channel: "INSTAGRAM", status: "SUPPRESSED",
    sourceKind: "BOT_TURN", attempts: [{ outcome: "REJECTED" }], ...over });
  const withPart = async (row: PartRow | null, run: () => Promise<unknown>) => {
    const spy = vi.spyOn(prisma.customerOutboxPart, "findUnique").mockResolvedValue(row as never);
    try { return await run(); } finally { spy.mockRestore(); }
  };

  it("отказ 4xx (REJECTED) → сигнал «failed» по переписке, текст без служебных кодов", async () => {
    alertClientWaiting.mockClear();
    await withPart(part(), async () => expect(await alertRejectedCustomerDelivery("part-1")).toBe("agent"));
    expect(alertClientWaiting).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ conversationId: "conv-invented-1", trigger: "failed" }));
    const why = (alertClientWaiting.mock.calls[0] as unknown as [{ why: string }])[0].why;
    expect(why).toMatch(/Instagram отклонил ответ бота/u);
    expect(why).not.toMatch(/http_|\d{3}/u);
  });

  it("не отказ площадки — сигнала нет: щит отправки, чат сайта, публичный ответ, нет переписки", async () => {
    alertClientWaiting.mockClear();
    for (const row of [part({ attempts: [] }), part({ attempts: [{ outcome: "UNKNOWN" }] }), part({ channel: "WEBSITE" }),
      part({ sourceKind: "PUBLIC_COMMENT_REPLY" }), part({ conversationId: null }), part({ status: "ACCEPTED" }), null]) {
      await withPart(row, async () => expect(await alertRejectedCustomerDelivery("part-2")).toBe("not_rejected"));
    }
    expect(alertClientWaiting).not.toHaveBeenCalled();
  });
});
