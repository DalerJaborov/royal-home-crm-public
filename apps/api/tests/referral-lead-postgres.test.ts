import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Пуш агенту — без сети: проверяем, кому он ушёл.
const sendPushToAgent = vi.fn(async () => 1);
vi.mock("../src/push.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/push.js")>()), sendPushToAgent }));

const { prisma } = await import("../src/db.js");
const { acceptReferralLead, REFERRAL_UNNAMED } = await import("../src/lib/referralLead.js");
const { findPhonesWithoutLead } = await import("../src/lib/phoneLeadWatchdog.js");
const { THIRD_PARTY_NOTE } = await import("../src/ai/operator/decide.js");

/**
 * НОМЕР ЗНАКОМОГО — ОТДЕЛЬНАЯ ЗАЯВКА, НА ДАННЫХ БАЗЫ (ревью #653, п.2). Синтетические имена и номера.
 *  - новой карточке — нейтральное имя (не имя собеседника) или названное клиентом, источник «Рекомендация», заметка «кто
 *    порекомендовал»; переписка к ней не привязана;
 *  - карточка с этим номером уже есть — тип, агент и имя не меняются, её агенту запись в истории и пуш;
 *  - номер карточки самого собеседника — ничего не заводим;
 *  - сторож «номер есть, карточки нет» по номеру знакомого карточку переписке не заводит.
 */
const runId = Date.now();
const tail = String(runId).slice(-6);
const conversationIds: string[] = [];
const clientIds: string[] = [];
let agentId = "";
let n = 0;

async function conversation(data: { clientId?: string; messages?: unknown[] } = {}) {
  const conv = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `referral-${runId}-${n++}`,
    name: `Собеседник ${runId}`, messages: (data.messages ?? []) as never, lastMessageAt: new Date(),
    ...(data.clientId ? { clientId: data.clientId } : {}) } });
  conversationIds.push(conv.id);
  return conv;
}
const note = `${THIRD_PARTY_NOTE}. Слова клиента: «дам номер человека, который хочет дом купить»`;

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: `Агент рекомендаций ${runId}`, role: "AGENT", phone: `+99296${tail}1`,
    passwordHash: "x" } })).id;
});
afterAll(async () => {
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } }).catch(() => undefined);
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } }).catch(() => undefined);
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } }).catch(() => undefined);
  await prisma.$disconnect();
});

describe("номер знакомого — своя карточка, переписка остаётся собеседника", () => {
  it("номера в базе нет: новая карточка с нейтральным именем и пометкой, переписка не привязана, номер запомнен", async () => {
    const conv = await conversation();
    const phone = `+99293${tail}1`;
    const out = await acceptReferralLead({ conversationId: conv.id, phone, name: null, role: "buyer", note, deferAssignment: true });
    expect(out.status).toBe("created");
    const card = await prisma.client.findFirst({ where: { phone }, select: { id: true, fullName: true, source: true, kind: true, requirementsNotes: true } });
    if (card) clientIds.push(card.id);
    expect(card).toMatchObject({ fullName: REFERRAL_UNNAMED, source: "REFERRAL", kind: "BUYER" });
    expect(card?.fullName).not.toContain("Собеседник");
    expect(card?.requirementsNotes).toContain("Номер передал собеседник бота");
    expect(card?.requirementsNotes).toContain(THIRD_PARTY_NOTE);
    const after = await prisma.botConversation.findUnique({ where: { id: conv.id }, select: { clientId: true, referralPhones: true, name: true } });
    expect(after?.clientId).toBeNull();
    expect(after?.name).toBe(`Собеседник ${runId}`);
    expect(after?.referralPhones).toEqual([phone]);
  });

  it("имя, названное клиентом, — имя новой карточки; продавец — тип «продавец»", async () => {
    const conv = await conversation();
    const phone = `+99293${tail}2`;
    await acceptReferralLead({ conversationId: conv.id, phone, name: "Фарход", role: "seller", note, deferAssignment: true });
    const card = await prisma.client.findFirst({ where: { phone }, select: { id: true, fullName: true, kind: true } });
    if (card) clientIds.push(card.id);
    expect(card).toMatchObject({ fullName: "Фарход", kind: "SELLER" });
  });

  it("карточка с этим номером уже есть: не меняется, её агенту запись и пуш, переписка не привязана", async () => {
    const phone = `+99293${tail}3`;
    const existing = await prisma.client.create({ data: { fullName: `Давний клиент ${runId}`, phone, source: "WEBSITE", kind: "SELLER",
      assignedAgentId: agentId } });
    clientIds.push(existing.id);
    const conv = await conversation();
    sendPushToAgent.mockClear();
    const out = await acceptReferralLead({ conversationId: conv.id, phone, name: "Другое имя", role: "buyer", note, deferAssignment: false });
    expect(out).toMatchObject({ status: "existing", clientId: existing.id, agentNotified: true });
    const card = await prisma.client.findUnique({ where: { id: existing.id }, select: { fullName: true, kind: true, assignedAgentId: true, source: true } });
    expect(card).toEqual({ fullName: `Давний клиент ${runId}`, kind: "SELLER", assignedAgentId: agentId, source: "WEBSITE" });
    const history = await prisma.interaction.findMany({ where: { clientId: existing.id }, select: { notes: true } });
    expect(history.some(row => (row.notes ?? "").startsWith("Рекомендация:"))).toBe(true);
    expect(sendPushToAgent).toHaveBeenCalledWith(agentId, expect.objectContaining({ tag: `referral-${existing.id}` }));
    expect((await prisma.botConversation.findUnique({ where: { id: conv.id }, select: { clientId: true } }))?.clientId).toBeNull();
  });

  it("номер совпал с карточкой самого собеседника — его номер, ничего не заводим", async () => {
    const phone = `+99293${tail}4`;
    const own = await prisma.client.create({ data: { fullName: `Собеседник с карточкой ${runId}`, phone, source: "INSTAGRAM", kind: "BUYER",
      assignedAgentId: agentId } });
    clientIds.push(own.id);
    const conv = await conversation({ clientId: own.id });
    const out = await acceptReferralLead({ conversationId: conv.id, phone, name: null, role: "buyer", note, deferAssignment: true });
    expect(out.status).toBe("own_number");
    expect(await prisma.client.count({ where: { phone } })).toBe(1);
  });

  it("сторож «номер есть, карточки нет» номер знакомого пропускает, а свой номер клиента — нет", async () => {
    const friend = `+99293${tail}5`;
    const ownPhone = `+99293${tail}6`;
    const at = new Date().toISOString();
    const conv = await conversation({ messages: [{ role: "user", content: `Номер брата ${friend}`, at }] });
    await prisma.botConversation.update({ where: { id: conv.id }, data: { referralPhones: [friend] } });
    expect((await findPhonesWithoutLead()).some(row => row.conversationId === conv.id)).toBe(false);
    await prisma.botConversation.update({ where: { id: conv.id }, data: { messages: [{ role: "user", content: `Номер брата ${friend}`, at },
      { role: "user", content: `Мой номер ${ownPhone}`, at: new Date().toISOString() }] as never, lastMessageAt: new Date() } });
    const found = (await findPhonesWithoutLead()).find(row => row.conversationId === conv.id);
    expect(found?.phone).toBe(ownPhone);
  });
});
