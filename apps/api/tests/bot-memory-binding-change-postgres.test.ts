import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * ПАМЯТЬ БОТА ПОСЛЕ СМЕНЫ АГЕНТА, ЗАЯВКИ, КОРЗИНЫ И ПРИВЯЗКИ КАРТОЧКИ — НА НАСТОЯЩЕМ ХОДЕ ЯДРА (24.12.2026, поток V).
 *
 * ФАКТ (до правки): триггеры customer_client_binding_revisions / customer_native_revisions поднимают
 * CustomerInquiry.bindingRevision (и ownershipEpoch при смене агента), а прошлые реплики клиента, ответы бота и показанные
 * варианты сверялись с текущей ревизией на равенство — бот терял переписку и переспрашивал. Здесь: подписанный вход
 * Instagram → билет → ход ядра (lib/customerDmAgentTurn.ts) → ответ в P12; модель подменена, проверяется ВХОД модели
 * (что из прошлого реально дошло) и ответ бота. Триггеры и сверка перед отправкой не ослаблены.
 */
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => 1),
  sendPushToAgents: vi.fn(async () => 1),
}));

const { prisma } = await import("../src/db.js");
const { createCustomerCoreGoldenFixture, call, decision } = await import("./helpers/customerCoreGoldenFixture.js");
const { trashClient } = await import("../src/lib/trashClient.js");
const { acceptLead } = await import("../src/messengers/conversation.js");
const { loadCustomerStateSnapshot } = await import("../src/lib/customerState.js");
const { customerPresentedShortIds } = await import("../src/lib/customerSearchSelection.js");
const { linkConversationClient } = await import("../src/lib/conversationClientLink.js");
const { mergeClients } = await import("../src/lib/clientMerge.js");
const { mergeContactProfilesInTransaction } = await import("../src/lib/contactProfiles.js");
const { restoreClientFromTrash } = await import("../src/lib/restoreClient.js");

type Part = ReturnType<typeof decision>;
const runId = randomUUID().slice(0, 8);
const agentIds: string[] = [], clientIds: string[] = [];
let queue: Part[][] = [];
const clarify = (question: string) => decision({ kind: "clarify", refs: [], social: "none", question });
let fixture: Awaited<ReturnType<typeof createCustomerCoreGoldenFixture>>;
let settingsBefore: Record<string, unknown>;
const phone = () => `+99297${randomInt(0, 10_000_000).toString().padStart(7, "0")}`;

beforeAll(async () => {
  settingsBefore = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { workHoursStart: true,
    workHoursEnd: true, trashReturnOnMessageEnabled: true, botLeadOnlyMode: true, mustReachEnabled: true, chatDossierEnabled: true } });
  // Модель — очередь ответов на ход; закончилась — нейтральный вопрос о бюджете (ход не держится на сценарии).
  // Фоновые вызовы (разбор намерений карточки и т.п.) идут мимо очереди хода: им — пустой JSON.
  fixture = await createCustomerCoreGoldenFixture({ modelWire: async ({ raw }) => raw.includes("serverSurface")
    ? { parts: queue.shift() ?? [clarify("budget")] } : { parts: [{ text: "{}" }] } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { workHoursStart: "00:00", workHoursEnd: "24:00",
    trashReturnOnMessageEnabled: true, botLeadOnlyMode: false, mustReachEnabled: false, chatDossierEnabled: false } });
});
afterAll(async () => {
  try {
    await prisma.botConversation.updateMany({ where: { clientId: { in: clientIds } }, data: { clientId: null } });
    await fixture?.cleanup();
  } finally {
    await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
  }
  // Карточки и агенты остаются в тестовой базе, как в остальных тестах ядра (у карточки — журнал, уведомления).
});

async function agent(label: string) {
  const row = await prisma.agent.create({ data: { fullName: `Агент памяти ${label} ${runId}`, phone: phone(), role: "AGENT", passwordHash: "x" } });
  agentIds.push(row.id); return row.id;
}
async function card(agentId: string | null, label = "Клиент") {
  const row = await prisma.client.create({ data: { fullName: `${label} памяти ${runId}`, phone: phone(), source: "INSTAGRAM",
    kind: "BUYER", status: "CONTACTED", assignedAgentId: agentId, acceptedAt: new Date() } });
  clientIds.push(row.id); return row.id;
}
/** Одно сообщение клиента и ход ядра: ответ ушёл. Возвращает вход модели этого хода и ответ бота. */
async function turn(o: Awaited<ReturnType<typeof fixture.owner>>, text: string, script: Part[][] = []) {
  queue = script; const before = fixture.bodies.length;
  const eventKey = await fixture.capture(o, text);
  const sent = await fixture.deliver(eventKey);
  expect(queue).toEqual([]);
  const input = fixture.bodies.slice(before).map(body => JSON.stringify(body)).filter(body => body.includes("serverSurface")).join("\n");
  expect(input).toContain(JSON.stringify(text).slice(1, -1));
  return { eventKey, sent, input };
}
const conversationOf = async (eventKey: string) =>
  (await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey } })).conversationId!;
const fenceOf = async (conversationId: string) => (await loadCustomerStateSnapshot({ conversationId }))!.fence;
/** Два опубликованных объекта в одном районе: поиск покажет оба. */
async function twoCards() {
  const a = await fixture.publicCard(), b = await fixture.publicCard();
  await prisma.property.update({ where: { id: b.property.id }, data: { districtId: a.district.id } });
  return { district: a.district, shortIds: [a.property.shortId, b.property.shortId] };
}

describe("память бота переживает смену агента, заявку, Корзину и привязку карточки", () => {
  it("(а) бот показал варианты, клиенту назначили другого агента, клиент пишет «второй» — выбран второй показанный", async () => {
    const o = await fixture.owner(), { district } = await twoCards();
    const a = await agent("А"), b = await agent("Б");
    const hello = await turn(o, "Здравствуйте, ищу двухкомнатную квартиру");
    const conversationId = await conversationOf(hello.eventKey);
    const clientId = await card(a);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId } });
    const shown = await turn(o, "Покажите варианты", [[call("search_public_properties", { type: "APARTMENT", districtName: district.name, rooms: 2 }, "s1")],
      [decision({ kind: "reply", refs: ["e0"], social: "none", question: "none" })]]);
    const cards = shown.sent.publicData?.observations.find(value => value.kind === "property_search");
    expect(cards?.kind).toBe("property_search"); if (cards?.kind !== "property_search") throw Error("search not shown");
    // Порядок — как его видит клиент в тексте ответа (та же функция, что разбирает «второй»).
    const order = customerPresentedShortIds(shown.sent.text, cards.cards.map(c => c.facts.shortId)) ?? [];
    expect(order.length).toBeGreaterThanOrEqual(2);
    const before = await fenceOf(conversationId);
    await prisma.client.update({ where: { id: clientId }, data: { assignedAgentId: b } });
    const after = await fenceOf(conversationId);
    expect(BigInt(after.bindingRevision)).toBeGreaterThan(BigInt(before.bindingRevision));
    expect(BigInt(after.ownershipEpoch)).toBeGreaterThan(BigInt(before.ownershipEpoch));
    const second = await turn(o, "второй");
    // Во вход модели дошли прошлые слова клиента, показанный список и выбранный объект.
    expect(second.input).toContain("Покажите варианты");
    expect(second.input).toContain("ищу двухкомнатную квартиру");
    expect(second.input).toContain(`№${order[1]}`);
    const focus = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { customerPropertyFocus: true } });
    expect(JSON.stringify(focus.customerPropertyFocus)).toContain(`short:${order[1]}`);
    // Карточка CRM (имя, телефон, заметки агентов) во вход модели не попадает.
    expect(second.input).not.toContain(`памяти ${runId}`);
  });

  it("(б) заявка заведена живым путём (acceptLead, как задание режима заявок и «номер одним сообщением») — бот помнит, что клиент сказал", async () => {
    const o = await fixture.owner(); await agent("дежурный");
    const first = await turn(o, "Ищу трёхкомнатную квартиру в Сино, бюджет пятьсот тысяч");
    const conversationId = await conversationOf(first.eventKey);
    const before = await fenceOf(conversationId);
    const native = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { messages: true } });
    await acceptLead(conversationId, "INSTAGRAM", undefined, phone(), { stage: "chatting", intent: "buy", confident: true } as never,
      (native.messages ?? []) as never, { silent: true, fromHistory: true, deferAssignment: false, clientText: "мой номер" });
    const linked = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { clientId: true } });
    expect(linked.clientId).not.toBeNull(); clientIds.push(linked.clientId!);
    expect(BigInt((await fenceOf(conversationId)).bindingRevision)).toBeGreaterThan(BigInt(before.bindingRevision));
    const next = await turn(o, "А рассрочка есть?");
    expect(next.input).toContain("Ищу трёхкомнатную квартиру в Сино");
  });

  it("(в) карточка в Корзине, клиент снова пишет по делу — карточка вернулась в начале хода, бот помнит прошлую переписку", async () => {
    const o = await fixture.owner(), a = await agent("Корзина");
    const admin = (await prisma.agent.create({ data: { fullName: `Админ памяти ${runId}`, phone: phone(), role: "ADMIN", passwordHash: "x" } })).id;
    agentIds.push(admin);
    const first = await turn(o, "Здравствуйте, ищу дом с участком");
    const conversationId = await conversationOf(first.eventKey);
    const clientId = await card(a);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId } });
    await turn(o, "Желательно в районе Зарафшон");
    expect((await trashClient(clientId, admin, { notifyHolder: false })).ok).toBe(true);
    const back = await turn(o, "Здравствуйте, дом ещё продаётся?");
    expect((await prisma.client.findUniqueOrThrow({ where: { id: clientId } })).deletedAt).toBeNull();
    expect(back.input).toContain("Желательно в районе Зарафшон");
    expect(back.input).toContain("ищу дом с участком");
  });

  it("контроль: без смены привязки прошлые слова клиента доходят до модели (основа проверок выше)", async () => {
    const o = await fixture.owner();
    await turn(o, "Хочу продать квартиру в Сино");
    const next = await turn(o, "Сколько это займёт?");
    expect(next.input).toContain("Хочу продать квартиру в Сино");
  });

  it("(г) сотрудник вручную привязал чат к карточке — бот помнит прошлую переписку", async () => {
    const o = await fixture.owner(), clientId = await card(await agent("привязка"));
    const first = await turn(o, "Хочу продать квартиру в Шохмансуре");
    const conversationId = await conversationOf(first.eventKey);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId } });
    const next = await turn(o, "Сколько это займёт?");
    expect(next.input).toContain("Хочу продать квартиру в Шохмансуре");
  });
});

describe("живые пути смены карточки и досье: память того же собеседника остаётся", { timeout: 90_000 }, () => {
  /** Новый чат ядра со своим досье (как на проде с chatDossierEnabled), бот ответил. */
  async function chatWithDossier(o: Awaited<ReturnType<typeof fixture.owner>>, text: string) {
    await prisma.settings.update({ where: { id: "singleton" }, data: { chatDossierEnabled: true } });
    try {
      const first = await turn(o, text);
      const conversationId = await conversationOf(first.eventKey);
      const own = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { contactProfileId: true } });
      expect(own.contactProfileId).not.toBeNull();
      return { conversationId, profileId: own.contactProfileId! };
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { chatDossierEnabled: false } });
    }
  }
  const breaks = async (conversationId: string) => (await prisma.customerMemoryBreak.findMany({
    where: { inquiryId: (await fenceOf(conversationId)).inquiryId, reason: { not: "baseline" } }, select: { reason: true } })).map(r => r.reason);

  it("ручная привязка linkConversationClient: у карточки своё досье, досье чата сливается в него — бот помнит", async () => {
    const o = await fixture.owner(), { conversationId, profileId } = await chatWithDossier(o, "Ищу квартиру рядом со школой");
    const clientId = await card(await agent("привязка живая"));
    const cardProfile = await prisma.contactProfile.create({ data: { facts: {}, clientId } });
    await linkConversationClient(conversationId, { clientId } as never, null);
    const linked = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { clientId: true, contactProfileId: true } });
    expect(linked).toEqual({ clientId, contactProfileId: cardProfile.id });
    expect((await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId } })).mergedIntoId).toBe(cardProfile.id);
    expect(await breaks(conversationId)).toEqual([]);
    const next = await turn(o, "А этаж какой?");
    expect(next.input).toContain("Ищу квартиру рядом со школой");
  });

  it("слияние дублей карточек mergeClients (чат дубля переходит к основной) — бот помнит", async () => {
    const o = await fixture.owner(), a = await agent("слияние");
    const first = await turn(o, "Продаю дом в Вахдате");
    const conversationId = await conversationOf(first.eventKey);
    const duplicate = await card(a, "Дубль"), primary = await card(a, "Основная");
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: duplicate } });
    await mergeClients(primary, duplicate, a, "синтетика: тест памяти");
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { clientId: true } })).clientId).toBe(primary);
    expect(await breaks(conversationId)).toEqual([]);
    const next = await turn(o, "Когда приедет агент?");
    expect(next.input).toContain("Продаю дом в Вахдате");
  });

  it("слияние досье mergeContactProfilesInTransaction (досье чата — источник) — бот помнит", async () => {
    const o = await fixture.owner(), { conversationId, profileId } = await chatWithDossier(o, "Ищу коммерческое помещение");
    const target = await prisma.contactProfile.create({ data: { facts: {} } });
    await prisma.$transaction(tx => mergeContactProfilesInTransaction(tx, { targetId: target.id, sourceId: profileId, reason: "MANUAL", byId: null } as never));
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { contactProfileId: true } })).contactProfileId).toBe(target.id);
    expect(await breaks(conversationId)).toEqual([]);
    const next = await turn(o, "Какая площадь?");
    expect(next.input).toContain("Ищу коммерческое помещение");
  });

  it("Корзина и возврат штатно (trashClient, отвязка чата старым путём, restoreClientFromTrash) — бот помнит", async () => {
    const o = await fixture.owner(), a = await agent("Корзина штатно");
    const admin = (await prisma.agent.create({ data: { fullName: `Админ возврата ${runId}`, phone: phone(), role: "ADMIN", passwordHash: "x" } })).id;
    agentIds.push(admin);
    const first = await turn(o, "Нужна квартира в аренду на год");
    const conversationId = await conversationOf(first.eventKey);
    const clientId = await card(a);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId } });
    expect((await trashClient(clientId, admin, { notifyHolder: false })).ok).toBe(true);
    // Старый путь (messengers/conversation.ts, «карточка ушла в Корзину — диалог отвязываем»): та же запись, что он делает.
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: null, leadDraft: { stage: "chatting" } } });
    expect(await breaks(conversationId)).toEqual([]);
    expect((await restoreClientFromTrash(clientId, admin)).ok).toBe(true);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId } });
    const next = await turn(o, "Можно с животными?");
    expect(next.input).toContain("Нужна квартира в аренду на год");
  });
});

describe("память НЕ переходит к другому собеседнику, рвётся при удалении карточки насовсем, выключается рубильником", { timeout: 90_000 }, () => {
  it("два собеседника привязаны к одной карточке — слова одного не попадают во вход модели другого", async () => {
    const one = await fixture.owner(), two = await fixture.owner(), clientId = await card(await agent("общая"));
    const a = await turn(one, "ПЕРВЫЙ СОБЕСЕДНИК ищет дачу");
    const b = await turn(two, "Ищу квартиру");
    for (const key of [a.eventKey, b.eventKey]) {
      await prisma.botConversation.update({ where: { id: await conversationOf(key) }, data: { clientId } });
    }
    const next = await turn(two, "А цены?");
    expect(next.input).toContain("Ищу квартиру");
    expect(next.input).not.toContain("ПЕРВЫЙ СОБЕСЕДНИК");
  });

  it("карточку удалили насовсем (как routes/clients/card.ts) — разрыв памяти, прошлое не видно", async () => {
    const o = await fixture.owner();
    const first = await turn(o, "Ищу участок под дом");
    const conversationId = await conversationOf(first.eventKey);
    const gone = await prisma.client.create({ data: { fullName: `Удалённый памяти ${runId}`, phone: phone(), source: "INSTAGRAM",
      kind: "BUYER", status: "CONTACTED" } });
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: gone.id } });
    // Как штатное удаление (routes/clients/card.ts): сначала ссылка чата обнуляется, потом карточка стирается — одной транзакцией.
    const inquiryId = (await fenceOf(conversationId)).inquiryId;
    await prisma.$transaction(async tx => {
      await tx.botConversation.updateMany({ where: { clientId: gone.id }, data: { clientId: null } });
      expect(await tx.customerMemoryBreak.count({ where: { inquiryId, reason: "client_deleted" } })).toBe(0);
      await tx.client.delete({ where: { id: gone.id } });
    });
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { clientId: true } })).clientId).toBeNull();
    expect(await prisma.customerMemoryBreak.count({ where: { inquiryId: (await fenceOf(conversationId)).inquiryId, reason: "client_deleted" } })).toBe(1);
    const next = await turn(o, "Сколько соток?");
    expect(next.input).not.toContain("Ищу участок под дом");
  });

  it("замена карточки A→B того же чата — тот же собеседник, бот помнит и «второй» выбирает из показанного", async () => {
    const o = await fixture.owner(), { district } = await twoCards(), a = await agent("замена");
    const hello = await turn(o, "Здравствуйте, ищу квартиру для мамы");
    const conversationId = await conversationOf(hello.eventKey);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: await card(a, "Первый") } });
    const shown = await turn(o, "Покажите варианты", [[call("search_public_properties", { type: "APARTMENT", districtName: district.name, rooms: 2 }, "s2")],
      [decision({ kind: "reply", refs: ["e0"], social: "none", question: "none" })]]);
    const cards = shown.sent.publicData?.observations.find(value => value.kind === "property_search");
    if (cards?.kind !== "property_search") throw Error("search not shown");
    const order = customerPresentedShortIds(shown.sent.text, cards.cards.map(c => c.facts.shortId)) ?? [];
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: await card(a, "Второй") } });
    const second = await turn(o, "второй");
    expect(second.input).toContain("ищу квартиру для мамы");
    const focus = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { customerPropertyFocus: true } });
    expect(JSON.stringify(focus.customerPropertyFocus)).toContain(`short:${order[1]}`);
  });

  it("рубильник выключен — как до правки: после смены агента прошлые слова не видны", async () => {
    const o = await fixture.owner(), clientId = await card(await agent("рубильник А"));
    const first = await turn(o, "Ищу квартиру в Фирдавси");
    const conversationId = await conversationOf(first.eventKey);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { botMemoryAcrossCardChangesEnabled: false } });
    try {
      const next = await turn(o, "Сколько стоит?");
      expect(next.input).not.toContain("Ищу квартиру в Фирдавси");
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { botMemoryAcrossCardChangesEnabled: true } });
    }
  });
});
