import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * КЛИЕНТ ИЗ КОРЗИНЫ НАПИСАЛ СНОВА В ТОТ ЖЕ ЧАТ (24.12.2026, поток P2). Настоящая база: дверь lib/trashReturn.ts →
 * lib/restoreClient.ts. Ход ядра здесь не идёт (он в trash-return-core-postgres): переписка собрана в базе, билетов нет —
 * ход «закончен». Подменён только пуш (наружу не уходит, считаем адресатов).
 */
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => 1),
  sendPushToAgents: vi.fn(async () => 1),
}));

const { prisma } = await import("../src/db.js");
const { sendPushToAgent, sendPushToAgents } = await import("../src/push.js");
const { returnTrashedClientOnMessage, trashReturnGaveUp, TRASH_RETURN_JOB } = await import("../src/lib/trashReturn.js");
const { trashClient } = await import("../src/lib/trashClient.js");
const { customerTrashReturnJob } = await import("../src/jobs/customerTrashReturn.js");

const runId = randomUUID().slice(0, 8);
const agentIds: string[] = [], clientIds: string[] = [], conversationIds: string[] = [];
let adminId = "", agentId = "";
let settingsBefore: { trashReturnOnMessageEnabled: boolean; mustReachEnabled: boolean; mustReachSince: Date | null };
const phone = () => `+99297${randomInt(0, 10_000_000).toString().padStart(7, "0")}`;

beforeAll(async () => {
  settingsBefore = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" },
    select: { trashReturnOnMessageEnabled: true, mustReachEnabled: true, mustReachSince: true } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { trashReturnOnMessageEnabled: true, mustReachEnabled: true,
    mustReachSince: new Date(Date.now() - 86_400_000) } });
  adminId = (await prisma.agent.create({ data: { fullName: `Админ Корзины ${runId}`, phone: phone(), role: "ADMIN", passwordHash: "x" } })).id;
  agentId = (await prisma.agent.create({ data: { fullName: `Агент Корзины ${runId}`, phone: phone(), role: "AGENT", passwordHash: "x" } })).id;
  agentIds.push(adminId, agentId);
});
beforeEach(() => { vi.mocked(sendPushToAgent).mockClear(); vi.mocked(sendPushToAgents).mockClear(); });
/** Уведомления руководству о карточке `clientId` (по тегу). */
const askPushes = (clientId: string) => vi.mocked(sendPushToAgents).mock.calls.filter(([, payload]) => payload.tag === `trash-return-${clientId}`);
afterAll(async () => {
  await prisma.backgroundJob.deleteMany({ where: { dedupeKey: { in: conversationIds.map(id => `${TRASH_RETURN_JOB}:${id}`) } } });
  await prisma.processedMessage.deleteMany({ where: { channel: "trash-return-notice", messageId: { contains: runId } } });
  await prisma.processedMessage.deleteMany({ where: { channel: "trash-return-notice",
    OR: conversationIds.map(id => ({ messageId: { contains: id } })) } });
  await prisma.mustReachDuty.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  await prisma.clientDeleteRequest.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.processedMessage.deleteMany({ where: { channel: "trash-return-notice", OR: clientIds.map(id => ({ messageId: { contains: id } })) } });
  await prisma.auditLog.deleteMany({ where: { entityType: "Client", entityId: { in: clientIds } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.interaction.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
  await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
});

/** Карточка агента, убранная в Корзину обычной дверью, и её чат; клиент после удаления написал `lines`. */
/** `reason` — причина одобренной заявки на удаление (по умолчанию «номер нерабочий»); `null` — руководитель убрал сам, без заявки. */
async function trashedWithChat(lines: string[], opts: { kind?: "BUYER" | "OTHER"; reason?: string | null; agent?: string | null; training?: boolean;
  clientPhone?: string } = {}) {
  const client = await prisma.client.create({ data: { fullName: `Клиент Корзины ${runId}`, phone: opts.clientPhone ?? phone(), source: "INSTAGRAM",
    kind: opts.kind ?? "BUYER", status: "CONTACTED", assignedAgentId: opts.agent === undefined ? agentId : opts.agent,
    acceptedAt: new Date(Date.now() - 10 * 86_400_000) } });
  clientIds.push(client.id);
  // Учебную карточку заводит только режим стажёра (lib/trainee/trainingScope.ts); здесь — отметка прямо в базе.
  if (opts.training) await prisma.$executeRaw`UPDATE "Client" SET "isTraining" = true WHERE "id" = ${client.id}`;
  const reason = opts.reason === undefined ? "NO_CONTACT_EVER" : opts.reason;
  if (reason) {
    await prisma.clientDeleteRequest.create({ data: { clientId: client.id, requestedById: agentId, reason, status: "APPROVED",
      decidedById: adminId, decidedAt: new Date() } });
  }
  expect((await trashClient(client.id, adminId, { notifyHolder: false })).ok).toBe(true);
  const deleted = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
  const after = new Date(deleted.deletedAt!.getTime() + 1000);
  const conversation = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `trash-peer-${randomUUID()}`,
    clientId: client.id, messages: [
      { role: "user", content: "Хочу купить квартиру", at: new Date(Date.now() - 30 * 86_400_000).toISOString() },
      ...lines.map((content, i) => ({ role: "user", content, at: new Date(after.getTime() + i * 1000).toISOString() })),
    ] } });
  conversationIds.push(conversation.id);
  return { client: deleted, conversationId: conversation.id };
}

describe("возврат из Корзины, тот же чат", () => {
  it("содержательное сообщение: карточка вернулась прежнему агенту, задача «Дозвониться», одна запись и один пуш", async () => {
    const { client, conversationId } = await trashedWithChat(["Здравствуйте, квартира ещё продаётся?"]);
    const outcome = await returnTrashedClientOnMessage(conversationId);
    expect(outcome).toEqual({ status: "restored", clientId: client.id, agentId });
    const row = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
    expect(row.deletedAt).toBeNull();
    expect(row.assignedAgentId).toBe(agentId);
    expect(row.returnedAt).not.toBeNull();
    const duty = await prisma.mustReachDuty.findFirst({ where: { clientId: client.id, status: { not: "closed" } } });
    expect(duty?.cause).toBe("returning");
    expect(vi.mocked(sendPushToAgent).mock.calls.filter(([to]) => to === agentId)).toHaveLength(1);
    const notes = await prisma.interaction.findMany({ where: { clientId: client.id, notes: { contains: "Клиент из Корзины снова написал" } } });
    expect(notes).toHaveLength(1);
    // Повтор (второе сообщение, второй воркер): ни второго возврата, ни второго пуша.
    expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "skipped", reason: "not_in_trash" });
    expect(vi.mocked(sendPushToAgent).mock.calls.filter(([to]) => to === agentId)).toHaveLength(1);
  });

  it("два воркера одновременно: один возврат, одна запись в истории", async () => {
    const { client, conversationId } = await trashedWithChat(["Добрый день, ещё актуально?"]);
    const results = await Promise.all([returnTrashedClientOnMessage(conversationId), returnTrashedClientOnMessage(conversationId)]);
    expect(results.filter(r => r.status === "restored")).toHaveLength(1);
    expect(await prisma.interaction.count({ where: { clientId: client.id, notes: { contains: "Клиент из Корзины снова написал" } } })).toBe(1);
    expect(vi.mocked(sendPushToAgent).mock.calls.filter(([to]) => to === agentId)).toHaveLength(1);
  });

  it("«ок», смайлик, «спасибо» и «не пишите мне» карточку не возвращают", async () => {
    for (const [lines, reason] of [[["ок", "👍"], "empty"], [["Спасибо"], "empty"], [["Не пишите мне больше"], "opt_out"]] as const) {
      const { client, conversationId } = await trashedWithChat([...lines]);
      expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "skipped", reason });
      expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).deletedAt).not.toBeNull();
      expect(askPushes(client.id)).toHaveLength(0);
    }
    expect(sendPushToAgent).not.toHaveBeenCalled();
  });

  it("удалена как не клиент: «вы набираете?» — нет, «хочу купить квартиру» — да", async () => {
    const job = await trashedWithChat(["Вы набираете сотрудников?"], { reason: "JOB_OR_OTHER" });
    expect(await returnTrashedClientOnMessage(job.conversationId)).toEqual({ status: "skipped", reason: "not_business" });
    const buyer = await trashedWithChat(["Хочу купить квартиру в центре"], { reason: "NOT_A_CLIENT" });
    expect((await returnTrashedClientOnMessage(buyer.conversationId)).status).toBe("restored");
    const other = await trashedWithChat(["Как дела?"], { kind: "OTHER", agent: null });
    expect(await returnTrashedClientOnMessage(other.conversationId)).toEqual({ status: "skipped", reason: "not_business" });
  });

  it("тестовая и учебная карточки не возвращаются", async () => {
    const test = await trashedWithChat(["Хочу купить квартиру"], { reason: "TEST_CARD" });
    expect(await returnTrashedClientOnMessage(test.conversationId)).toEqual({ status: "skipped", reason: "test_card" });
    const training = await trashedWithChat(["Хочу купить квартиру"], { training: true });
    expect(await returnTrashedClientOnMessage(training.conversationId)).toEqual({ status: "skipped", reason: "training" });
  });

  it("агент уволен: карточка в раздачу, сама CRM другому агенту её не отдаёт", async () => {
    const gone = (await prisma.agent.create({ data: { fullName: `Уволенный ${runId}`, phone: phone(), role: "AGENT", passwordHash: "x" } })).id;
    agentIds.push(gone);
    const { client, conversationId } = await trashedWithChat(["Здравствуйте, есть двушка?"], { agent: gone });
    await prisma.agent.update({ where: { id: gone }, data: { isActive: false } });
    expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "restored", clientId: client.id, agentId: null });
    const row = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
    expect(row.deletedAt).toBeNull();
    expect(row.assignedAgentId).toBeNull();
    expect(await prisma.mustReachDuty.count({ where: { clientId: client.id } })).toBe(0);
  });

  it("рубильник выключен: карточка в Корзине, руководству одно уведомление на чат", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { trashReturnOnMessageEnabled: false } });
    try {
      const { client, conversationId } = await trashedWithChat(["Здравствуйте, квартира продаётся?"]);
      expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "notified", reason: "switch_off" });
      expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "notified", reason: "switch_off" });
      expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).deletedAt).not.toBeNull();
      expect(askPushes(client.id)).toHaveLength(1);
      const [to, payload] = askPushes(client.id)[0]!;
      expect(to).toContain(adminId);
      expect(payload.url).toBe(`/messages?open=${conversationId}`);
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { trashReturnOnMessageEnabled: true } });
    }
  });

  it("номер уже у живой карточки: не возвращаем, руководство узнаёт один раз", async () => {
    const shared = phone();
    const { client, conversationId } = await trashedWithChat(["Здравствуйте, ещё продаёте?"], { clientPhone: shared });
    const live = await prisma.client.create({ data: { fullName: `Живая ${runId}`, phone: phone(), extraPhones: [shared], source: "INSTAGRAM", kind: "BUYER", assignedAgentId: agentId } });
    clientIds.push(live.id);
    expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "notified", reason: "duplicate" });
    expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "notified", reason: "duplicate" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).deletedAt).not.toBeNull();
    expect(askPushes(client.id)).toHaveLength(1);
  });

  it("задание сдалось: руководство узнаёт; задание повторяет, пока ход не закончен", async () => {
    const { client, conversationId } = await trashedWithChat(["Хочу посмотреть квартиру"]);
    await trashReturnGaveUp(conversationId);
    await trashReturnGaveUp(conversationId);
    expect(askPushes(client.id)).toHaveLength(1);
    expect(customerTrashReturnJob.backoff(1)).toBeGreaterThan(0);
  });
});

describe("ревью 24.12: когда CRM сама карточку не возвращает, а руководство решает", () => {
  it("руководитель убрал сам, без заявки: реклама — уведомление, карточка в Корзине; слова о покупке — возврат", async () => {
    const spam = await trashedWithChat(["Скидки на рекламу, продвижение"], { reason: null });
    expect(await returnTrashedClientOnMessage(spam.conversationId)).toEqual({ status: "notified", reason: "ask_unclear" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: spam.client.id } })).deletedAt).not.toBeNull();
    const greeting = await trashedWithChat(["Здравствуйте, вы звонили?"], { reason: null });
    expect(await returnTrashedClientOnMessage(greeting.conversationId)).toEqual({ status: "notified", reason: "ask_unclear" });
    const buyer = await trashedWithChat(["Хочу купить квартиру в центре"], { reason: null });
    expect((await returnTrashedClientOnMessage(buyer.conversationId)).status).toBe("restored");
  });

  it("уведомление — одно в сутки на карточку, с тегом и ссылкой на переписку", async () => {
    const { client, conversationId } = await trashedWithChat(["Кто это?"], { reason: null });
    const now = new Date();
    for (let i = 0; i < 3; i++) await returnTrashedClientOnMessage(conversationId, { now });
    expect(askPushes(client.id)).toHaveLength(1);
    expect(askPushes(client.id)[0]![1].url).toBe(`/messages?open=${conversationId}`);
    await returnTrashedClientOnMessage(conversationId, { now: new Date(now.getTime() + 86_400_000) });
    expect(askPushes(client.id)).toHaveLength(2);
  });

  it("пуш не ушёл — отметку снимаем: следующее сообщение уведомит", async () => {
    const { client, conversationId } = await trashedWithChat(["Кто это?"], { reason: null });
    // Падает только наш пуш: параллельно в базе может уйти чужая тревога «много удалений».
    let failed = false;
    vi.mocked(sendPushToAgents).mockImplementation(async (_to, payload) => {
      if (!failed && payload.tag === `trash-return-${client.id}`) { failed = true; throw new Error("push down"); }
      return 1;
    });
    expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "notified", reason: "ask_unclear" });
    await returnTrashedClientOnMessage(conversationId);
    expect(askPushes(client.id)).toHaveLength(2);
  });

  it("«нет» — тишина; «дубль» и «ошиблись номером» — уведомление, а не возврат", async () => {
    const no = await trashedWithChat(["Нет"]);
    expect(await returnTrashedClientOnMessage(no.conversationId)).toEqual({ status: "skipped", reason: "empty" });
    for (const reason of ["DUPLICATE", "WRONG_NUMBER"]) {
      const { client, conversationId } = await trashedWithChat(["Хочу купить квартиру"], { reason });
      expect(await returnTrashedClientOnMessage(conversationId), reason).toEqual({ status: "notified", reason: "ask_mismatch" });
      expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).deletedAt, reason).not.toBeNull();
      expect(askPushes(client.id), reason).toHaveLength(1);
    }
  });

  it("голосовое или фото без текста: уведомление; наклейка — ничего", async () => {
    const voice = await trashedWithChat([]);
    expect(await returnTrashedClientOnMessage(voice.conversationId, { beforeTurn: [""], media: ["audio"] }))
      .toEqual({ status: "notified", reason: "ask_media" });
    expect(askPushes(voice.client.id)).toHaveLength(1);
    const sticker = await trashedWithChat([]);
    expect((await returnTrashedClientOnMessage(sticker.conversationId, { beforeTurn: [""], media: ["unknown"] })).status).toBe("skipped");
    expect(askPushes(sticker.client.id)).toHaveLength(0);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: voice.client.id } })).deletedAt).not.toBeNull();
  });

  it("CRM вернула сама, человек снова убрал: второй раз сама не возвращает, только уведомление", async () => {
    const { client, conversationId } = await trashedWithChat(["Хочу купить квартиру"]);
    expect((await returnTrashedClientOnMessage(conversationId)).status).toBe("restored");
    await vi.waitFor(async () => expect(await prisma.auditLog.count({ where: { entityId: client.id, action: "RESTORE" } })).toBe(1));
    expect((await trashClient(client.id, adminId, { notifyHolder: false })).ok).toBe(true);
    const deleted = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
    await prisma.botConversation.update({ where: { id: conversationId }, data: { messages: [
      { role: "user", content: "Квартира ещё продаётся?", at: new Date(deleted.deletedAt!.getTime() + 1000).toISOString() }] } });
    expect(await returnTrashedClientOnMessage(conversationId)).toEqual({ status: "notified", reason: "ask_returned_before" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).deletedAt).not.toBeNull();
  });

  it("срок принять вернувшегося: правило «Дозвониться» выключено — ставится, как у старого пути; включено — задача «Дозвониться» вместо него", async () => {
    const on = await trashedWithChat(["Хочу купить квартиру"]);
    expect((await returnTrashedClientOnMessage(on.conversationId)).status).toBe("restored");
    expect((await prisma.client.findUniqueOrThrow({ where: { id: on.client.id } })).returnAcceptDueAt).toBeNull();
    await prisma.settings.update({ where: { id: "singleton" }, data: { mustReachEnabled: false } });
    try {
      const off = await trashedWithChat(["Хочу купить квартиру"]);
      expect((await returnTrashedClientOnMessage(off.conversationId)).status).toBe("restored");
      const row = await prisma.client.findUniqueOrThrow({ where: { id: off.client.id } });
      expect(row.returnAcceptDueAt?.getTime()).toBeGreaterThan(Date.now());
      expect(await prisma.mustReachDuty.count({ where: { clientId: off.client.id } })).toBe(0);
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { mustReachEnabled: true } });
    }
  });
});
