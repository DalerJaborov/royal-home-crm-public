import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Пуш агенту — без сети: проверяем, кому он ушёл. Модель — без сети (приём в тихом режиме её не зовёт).
const sendPushToAgent = vi.fn(async () => 1);
const { callAiText } = vi.hoisted(() => ({ callAiText: vi.fn(async () => null) }));
vi.mock("../src/ai/client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/client.js")>()), callAiText }));
vi.mock("../src/push.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/push.js")>()), sendPushToAgent }));

const { prisma } = await import("../src/db.js");
const { acceptReferralLead, withoutReferralPhones } = await import("../src/lib/referralLead.js");
const { handleMessageEditWebhook } = await import("../src/lib/messageEdits.js");
const { findPhonesWithoutLead, runPhoneLeadWatchdogTick } = await import("../src/lib/phoneLeadWatchdog.js");
const { acceptLead } = await import("../src/messengers/conversation.js");
const { rememberReferralPhone } = await import("../src/lib/referralLead.js");
const { robotCallPhoneKey } = await import("../src/lib/robotCallPolicy.js");
const { OPERATOR_PHRASES } = await import("../src/ai/operator/phrases.js");
const { bareOwnPhoneFact } = await import("../src/lib/clientPhoneFacts.js");

/**
 * НОМЕР ЗНАКОМОГО: ПРАВКА СООБЩЕНИЯ, КОРЗИНА, «НЕ ЗВОНИТЕ», ДВА НОМЕРА (ревью #653, второй круг, пп. 1–3). Номера вымышленные
 * (код «00»), имена синтетические.
 *  - клиент исправил сообщение с номером знакомого — новый номер тоже знакомого: клиенту в карточку не ложится, сторож по нему
 *    карточку переписке не заводит, агенту карточки знакомого — «проверьте номер»;
 *  - вопрос перед исправленным сообщением ищется по mid, а фразы бота о номере знакомого — «номер другого человека»;
 *  - карточка знакомого в Корзине не воскресает; по номеру с «не звонить» карточку не заводим;
 *  - номер знакомого из того же сообщения клиенту в запасные не кладётся.
 */
const runId = Date.now();
const tail = String(runId).slice(-6);
const phone = (n: number) => `+99200${tail}${n}`;
const conversationIds: string[] = [];
const clientIds: string[] = [];
const stopPhones: string[] = [];
let agentId = "";
let switchBefore: boolean | null = null;
let n = 0;
const ago = (min: number) => new Date(Date.now() - min * 60_000);
const ASK = OPERATOR_PHRASES.other_person_ask.ru[0]!;
const RECEIVED = OPERATOR_PHRASES.third_party_received.ru[0]!;

async function card(phoneNumber: string, data: Record<string, unknown> = {}) {
  const c = await prisma.client.create({ data: { fullName: `Карточка ${runId}-${clientIds.length}`, phone: phoneNumber, source: "INSTAGRAM",
    kind: "BUYER", assignedAgentId: agentId, acceptedAt: new Date(), ...data } });
  clientIds.push(c.id);
  return c;
}
async function chat(clientId: string | null, messages: unknown[], referralPhones: string[] = []) {
  const subscriberId = `refedit-${runId}-${n++}`;
  const c = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId, clientId, messages: messages as never,
    lastMessageAt: new Date(), referralPhones } });
  conversationIds.push(c.id);
  return { id: c.id, subscriberId };
}
const friendDialog = (friendPhone: string, mid: string) => [
  { role: "user", content: "Я вам номер другого человека дам, он хочет дом купить", at: ago(32).toISOString(), mid: `${mid}-0` },
  { role: "assistant", content: ASK, at: ago(31).toISOString() },
  { role: "user", content: friendPhone, at: ago(30).toISOString(), mid },
  { role: "assistant", content: RECEIVED, at: ago(30).toISOString() },
];
const edit = (subscriberId: string, mid: string, text: string) => handleMessageEditWebhook({ object: "instagram", entry: [{ id: "ig-acc",
  messaging: [{ sender: { id: subscriberId }, recipient: { id: "ig-acc" }, timestamp: ago(29).getTime(), message_edit: { mid, text, num_edit: 1 } }] }] });

beforeAll(async () => {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  switchBefore = (await prisma.settings.findUnique({ where: { id: "singleton" }, select: { clientMessageEditsEnabled: true } }))?.clientMessageEditsEnabled ?? null;
  await prisma.settings.update({ where: { id: "singleton" }, data: { clientMessageEditsEnabled: true } });
  agentId = (await prisma.agent.create({ data: { fullName: `Агент знакомых ${runId}`, role: "AGENT", phone: `+99201${tail}9`, passwordHash: "x" } })).id;
});
afterAll(async () => {
  await prisma.messageEditEvent.deleteMany({ where: { senderId: { startsWith: `refedit-${runId}` } } }).catch(() => undefined);
  await prisma.robotCallStop.deleteMany({ where: { phone: { in: stopPhones } } }).catch(() => undefined);
  const made = await prisma.client.findMany({ where: { OR: [{ phone: { startsWith: `+99200${tail}` } }, { phone: { startsWith: `+99202${tail.slice(0, 4)}` } }, { phone: { startsWith: `+99204${tail.slice(0, 4)}` } }] }, select: { id: true } });
  const ids = [...new Set([...clientIds, ...made.map((c) => c.id)])];
  await prisma.notification.deleteMany({ where: { agentId } }).catch(() => undefined);
  await prisma.interaction.deleteMany({ where: { clientId: { in: ids } } }).catch(() => undefined);
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } }).catch(() => undefined);
  await prisma.client.deleteMany({ where: { id: { in: ids } } }).catch(() => undefined);
  await prisma.agent.deleteMany({ where: { id: agentId } }).catch(() => undefined);
  if (switchBefore !== null) await prisma.settings.update({ where: { id: "singleton" }, data: { clientMessageEditsEnabled: switchBefore } });
  await prisma.$disconnect();
});

describe("фразы бота о номере знакомого — «номер другого человека» для двери номера клиента", () => {
  it.each([...OPERATOR_PHRASES.other_person_ask.ru, ...OPERATOR_PHRASES.other_person_ask.tg,
    ...OPERATOR_PHRASES.third_party_received.ru, ...OPERATOR_PHRASES.third_party_received.tg])("после «%s» голый номер — не номер клиента", (question) => {
    expect(bareOwnPhoneFact("+992 00 123 45 67", question)).toBeNull();
  });
});

describe("клиент исправил сообщение с номером знакомого", () => {
  it("с карточкой: клиенту номер не ложится ни главным, ни запасным; карточке знакомого — «проверьте номер» её агенту", async () => {
    const client = await card(phone(1));
    const friend = await card(phone(2), { source: "REFERRAL", fullName: `Знакомый ${runId}` });
    const { id, subscriberId } = await chat(client.id, friendDialog(phone(2), "mid-ref-1"), [phone(2)]);
    sendPushToAgent.mockClear();
    await edit(subscriberId, "mid-ref-1", phone(3));
    const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id }, select: { phone: true, extraPhones: true } });
    expect(after.phone).toBe(phone(1));
    expect(after.extraPhones).not.toContain(phone(3));
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { referralPhones: true } })).referralPhones).toContain(phone(3));
    const friendCard = await prisma.client.findUniqueOrThrow({ where: { id: friend.id }, select: { phone: true } });
    expect(friendCard.phone).toBe(phone(2)); // сами не правим — решает агент
    expect(await prisma.interaction.count({ where: { clientId: friend.id, notes: { contains: "исправил в сообщении номер знакомого" } } })).toBe(1);
    expect(sendPushToAgent).toHaveBeenCalledWith(agentId, expect.objectContaining({ tag: `referral-edit-${friend.id}` }));
    expect(await prisma.notification.count({ where: { agentId, kind: "client_phone_corrected", url: `/clients/${client.id}` } })).toBe(0);
  });

  it("без карточки: сторож по новому номеру карточку переписке не заводит; знакомому — карточка по новому номеру", async () => {
    const { id, subscriberId } = await chat(null, friendDialog(phone(4), "mid-ref-2"), [phone(4)]);
    await edit(subscriberId, "mid-ref-2", phone(5));
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { referralPhones: true, clientId: true } }))).toMatchObject({
      clientId: null, referralPhones: expect.arrayContaining([phone(4), phone(5)]) });
    expect((await findPhonesWithoutLead()).some((row) => row.conversationId === id)).toBe(false);
    const created = await prisma.client.findFirst({ where: { phone: phone(5) }, select: { source: true } });
    expect(created?.source).toBe("REFERRAL");
  });

  it("номер знакомого не запомнен, но вопрос перед сообщением (по mid) — о номере этого человека: клиенту не ложится", async () => {
    const client = await card(phone(6));
    const { subscriberId } = await chat(client.id, friendDialog(phone(7), "mid-ref-3"));
    await edit(subscriberId, "mid-ref-3", phone(8));
    const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id }, select: { phone: true, extraPhones: true } });
    expect(after.phone).toBe(phone(6));
    expect(after.extraPhones).not.toContain(phone(8));
  });
});

describe("номер знакомого: Корзина и «не звонить»", () => {
  it("карточка с этим номером в Корзине — не воскрешаем, новой не заводим", async () => {
    const trashed = await card(`+99203${tail.slice(0, 5)}10`, { deletedAt: new Date() });
    const { id } = await chat(null, []);
    const out = await acceptReferralLead({ conversationId: id, phone: `+99203${tail.slice(0, 5)}10`, name: null, role: "buyer", note: "тест", deferAssignment: true });
    expect(out).toMatchObject({ status: "held", reason: "in_trash", clientId: trashed.id });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: trashed.id }, select: { deletedAt: true } })).deletedAt).not.toBeNull();
    expect(await prisma.client.count({ where: { phone: `+99203${tail.slice(0, 5)}10` } })).toBe(1);
  });

  it("по номеру отметка «не звонить» — карточку не заводим, решает человек", async () => {
    const p = `+99203${tail.slice(0, 5)}11`;
    stopPhones.push(robotCallPhoneKey(p));
    await prisma.robotCallStop.create({ data: { phone: robotCallPhoneKey(p), source: "STAFF" } });
    const { id } = await chat(null, []);
    const out = await acceptReferralLead({ conversationId: id, phone: p, name: null, role: "buyer", note: "тест", deferAssignment: true });
    expect(out).toMatchObject({ status: "held", reason: "no_call" });
    expect(await prisma.client.count({ where: { phone: p } })).toBe(0);
  });
});

describe("«мой номер …, а это номер брата …» — номер брата клиенту в запасные не кладётся", () => {
  it("номера знакомых переписки вычитаются из запасных; без них — как есть", async () => {
    const { id } = await chat(null, [], [phone(9)]);
    expect(await withoutReferralPhones(id, [phone(8), phone(9)])).toEqual([phone(8)]);
    const plain = await chat(null, []);
    expect(await withoutReferralPhones(plain.id, [phone(8), phone(9)])).toEqual([phone(8), phone(9)]);
  });
});

const { PHONE_ROLES_TABLE } = await import("./helpers/phoneRolesTable.js");
/** Номера таблицы для случая i: X — свой, F — знакомого, Y — ещё один; X без последней цифры — «номер с ошибкой». */
const rolePhones = (i: number) => {
  const base = `+99202${tail.slice(0, 4)}${String(i).padStart(2, "0")}`;
  return { X: `${base}1`, F: `${base}2`, Y: `${base}3`, F2: `${base}4`, Xshort: base };
};
const fillRoles = (text: string, p: { X: string; F: string; Y: string }) => text.replace("{X}", p.X).replace("{F}", p.F).replace("{Y}", p.Y);

describe("таблица ролей — сторож «номер есть, карточки нет» берёт первый номер НЕ знакомого", () => {
  it.each(PHONE_ROLES_TABLE.map((c, i) => [c.text, i] as const))("%s", async (text, i) => {
    const p = rolePhones(i);
    const { id } = await chat(null, [{ role: "user", content: fillRoles(text, p), at: new Date().toISOString(), mid: `mid-wd-${i}` }]);
    const row = (await findPhonesWithoutLead()).find((r) => r.conversationId === id);
    expect(row?.phone).toBe(p.X);
  });
});

describe("таблица ролей — правка сообщения: свой номер исправлен — путь клиента, номер знакомого не трогаем", () => {
  it.each(PHONE_ROLES_TABLE.map((c, i) => [c.text, i] as const))("с карточкой: %s", async (text, i) => {
    const p = rolePhones(i);
    const client = await card(p.Xshort);
    const mid = `mid-own-${i}`;
    const { id, subscriberId } = await chat(client.id, [{ role: "user", content: fillRoles(text, { ...p, X: p.Xshort }), at: ago(30).toISOString(), mid }], [p.F]);
    await edit(subscriberId, mid, fillRoles(text, p));
    const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id }, select: { phone: true, extraPhones: true } });
    expect(after.phone).toBe(p.X);
    expect([after.phone, ...after.extraPhones]).not.toContain(p.F);
    const referral = (await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { referralPhones: true } })).referralPhones;
    expect(referral).not.toContain(p.X);
    expect(referral).not.toContain(p.Y);
  });
  it.each(PHONE_ROLES_TABLE.map((c, i) => [c.text, i] as const))("без карточки: %s", async (text, i) => {
    const p = rolePhones(i + 50);
    const mid = `mid-own-nc-${i}`;
    const { id, subscriberId } = await chat(null, [{ role: "user", content: fillRoles(text, { ...p, X: p.Xshort }), at: ago(30).toISOString(), mid }], [p.F]);
    await edit(subscriberId, mid, fillRoles(text, p));
    const referral = (await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { referralPhones: true } })).referralPhones;
    expect(referral).not.toContain(p.X);
    expect((await findPhonesWithoutLead()).find((r) => r.conversationId === id)?.phone).toBe(p.X);
  });
});

describe("таблица ролей — правка: исправлен номер знакомого или оба", () => {
  it.each([["Мой номер {X}, а это номер брата {F}", 80], ["Рақами ман {X}, рақами бародарам {F}", 81]] as const)("знакомого: %s", async (text, slot) => {
    const p = rolePhones(slot);
    const client = await card(p.X);
    const mid = `mid-fr-${p.X}`;
    const { id, subscriberId } = await chat(client.id, [{ role: "user", content: fillRoles(text, p), at: ago(30).toISOString(), mid }], [p.F]);
    await edit(subscriberId, mid, fillRoles(text, { ...p, F: p.F2 }));
    const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id }, select: { phone: true, extraPhones: true } });
    expect(after.phone).toBe(p.X);
    expect(after.extraPhones).not.toContain(p.F2);
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { referralPhones: true } })).referralPhones).toContain(p.F2);
  });
  it("оба: свой — в карточку, знакомого — в его путь", async () => {
    const p = rolePhones(90);
    const client = await card(p.Xshort);
    const text = "Мой номер {X}, а это номер брата {F}";
    const { id, subscriberId } = await chat(client.id, [{ role: "user", content: fillRoles(text, { ...p, X: p.Xshort }), at: ago(30).toISOString(), mid: "mid-both" }], [p.F]);
    await edit(subscriberId, "mid-both", fillRoles(text, { ...p, F: p.F2 }));
    const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id }, select: { phone: true, extraPhones: true } });
    expect(after.phone).toBe(p.X);
    expect(after.extraPhones).not.toContain(p.F2);
    const referral = (await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { referralPhones: true } })).referralPhones;
    expect(referral).toContain(p.F2);
    expect(referral).not.toContain(p.X);
  });
});

describe("вычитание из запасных — только по памяти переписки (ревью #653, четвёртый круг)", () => {
  it("метки текста сами по себе номер знакомого из запасных не убирают; запомненный — убирают", async () => {
    const p = rolePhones(95);
    const { id } = await chat(null, []);
    expect(await withoutReferralPhones(id, [p.X, p.F, p.Y])).toEqual([p.X, p.F, p.Y]);
    await rememberReferralPhone(prisma, id, p.F);
    expect(await withoutReferralPhones(id, [p.X, p.F, p.Y])).toEqual([p.X, p.Y]);
  });
});

describe("номер знакомого не пропадает там, где ему отдельной заявки не заводят (ревью #653, четвёртый круг)", () => {
  const base = `+99204${tail.slice(0, 4)}`;
  it("сторож (runPhoneLeadWatchdogTick): «мой номер O, а это номер брата F» — карточка по O, F у неё запасным, карточки F нет", async () => {
    const O = `${base}011`, F = `${base}012`;
    const { id } = await chat(null, [{ role: "user", content: `Хочу купить квартиру. Мой номер ${O}, а это номер брата ${F}`, at: new Date().toISOString() }]);
    await prisma.botConversation.update({ where: { id }, data: { leadDraft: { stage: "chatting" } as never } });
    await runPhoneLeadWatchdogTick();
    const conv = await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
    expect(conv.clientId).toBeTruthy();
    clientIds.push(conv.clientId!);
    const client = await prisma.client.findUniqueOrThrow({ where: { id: conv.clientId! }, select: { phone: true, extraPhones: true } });
    expect(client.phone).toBe(O);
    expect(client.extraPhones).toContain(F);
    expect(await prisma.client.count({ where: { phone: F } })).toBe(0);
  });
  it("путь оператора: номер знакомого запомнен до приёма — у него отдельная заявка, клиенту ни главным, ни запасным; третий номер — запасной", async () => {
    const O = `${base}021`, F = `${base}022`, Y = `${base}023`;
    const said = `Мой номер ${O}, номер брата ${F}, ещё ${Y}`;
    const history = [{ role: "user" as const, content: said }];
    const { id } = await chat(null, history);
    await prisma.botConversation.update({ where: { id }, data: { leadDraft: { stage: "awaiting_phone" } as never } });
    // Порядок старого пути (messengers/conversation.ts): номера знакомых в память — до любых действий хода.
    await rememberReferralPhone(prisma, id, F);
    await acceptReferralLead({ conversationId: id, phone: F, name: null, role: "buyer", note: "тест", deferAssignment: true });
    const accepted = await acceptLead(id, "INSTAGRAM", "Покупатель", O, { stage: "awaiting_phone", intent: "buy", confident: true } as never,
      history as never, { clientText: said, extraPhones: [O, F, Y], silent: true, deferAssignment: true });
    expect(accepted.accepted).toBe(true);
    const conv = await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { clientId: true } });
    clientIds.push(conv.clientId!);
    const client = await prisma.client.findUniqueOrThrow({ where: { id: conv.clientId! }, select: { phone: true, extraPhones: true } });
    expect(client.phone).toBe(O);
    expect(client.extraPhones).not.toContain(F);
    expect(client.extraPhones).toContain(Y);
    const friend = await prisma.client.findFirst({ where: { phone: F }, select: { id: true, source: true } });
    expect(friend?.source).toBe("REFERRAL");
    expect(friend?.id).not.toBe(conv.clientId);
  });
});
