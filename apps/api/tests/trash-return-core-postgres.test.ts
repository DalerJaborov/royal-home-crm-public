import { createHmac, randomInt, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * КЛИЕНТ ИЗ КОРЗИНЫ НАПИСАЛ СНОВА — НА НАСТОЯЩЕМ ХОДЕ ЯДРА (24.12.2026, поток P2). Обязательный тест задания: ответ ушёл
 * И карточка вернулась. Подписанный вход Instagram → билет → ход ядра (lib/customerDmAgentTurn.ts) → ответ в P12. Чат
 * привязан к карточке в Корзине. ФАКТ: при карточке в Корзине ядро удерживает ход (client_deleted), а вернуть её
 * после приёма сообщения — «состарить» его ревизию (триггер customer_client_binding_revisions, проверка не ослаблена):
 * поэтому карточка возвращается в начале хода, до приёма сообщения, и ход отвечает уже при живой карточке.
 * Внешний HTTP подменён (синтетические адреса .invalid), пуш подменён (считаем адресатов).
 */
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => 1),
  sendPushToAgents: vi.fn(async () => 1),
}));

const { prisma } = await import("../src/db.js");
const { encryptSecret } = await import("../src/crypto.js");
const { sendPushToAgent } = await import("../src/push.js");
const { createCustomerAgentProviderSnapshot } = await import("../src/ai/customerAgentProviderConfig.js");
const { registerCurrentCustomerAgentRevision } = await import("../src/lib/customerAgentRegistration.js");
const { registerAuthenticatedMetaCustomerRequest, verifyAndRegisterMetaCustomerIssuer } = await import("../src/lib/customerIngressAuthority.js");
const { persistVerifiedCustomerIngressBatch } = await import("../src/lib/customerIngressProducer.js");
const { consumeCustomerInboxTicket } = await import("../src/lib/customerIngressProducer.js");
const { ensureCustomerEndpoint } = await import("../src/lib/customerConversationScope.js");
const { drainBackgroundTasks } = await import("../src/lib/shutdownState.js");
const { trashClient } = await import("../src/lib/trashClient.js");
const { TRASH_RETURN_JOB } = await import("../src/lib/trashReturn.js");
const { customerTrashReturnJob } = await import("../src/jobs/customerTrashReturn.js");

const runId = randomUUID().slice(0, 8), cohortId = randomUUID(), apiKey = "synthetic-trash-return-core-key";
const accounts: string[] = [], events: string[] = [], natives: string[] = [], clientIds: string[] = [], agentIds: string[] = [];
const allowed: Array<{ surface: "dm"; channel: "INSTAGRAM"; endpointScopeId: string }> = [];
let revisionId = "", dnsLookup: ReturnType<typeof vi.spyOn>;
let settingsBefore: Record<string, unknown>, policyBefore: Awaited<ReturnType<typeof prisma.customerRuntimePolicy.findUniqueOrThrow>>;
let savedRollout: unknown;
const IG = "https://synthetic-trash-return-ig.invalid", GEMINI = "https://synthetic-trash-return-gemini.invalid";
const phone = () => `+99297${randomInt(0, 10_000_000).toString().padStart(7, "0")}`;

beforeAll(async () => {
  dnsLookup = vi.spyOn(dns, "lookup").mockImplementation((async () => { throw Error("Unexpected external DNS"); }) as typeof dns.lookup);
  settingsBefore = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { botEnabled: true, metaEnabled: true,
    botInstagramEnabled: true, geminiApiKey: true, geminiApiKey2: true, geminiApiKeysExtra: true, botLeadOnlyMode: true,
    workHoursStart: true, workHoursEnd: true, trashReturnOnMessageEnabled: true, mustReachEnabled: true, mustReachSince: true } });
  policyBefore = await prisma.customerRuntimePolicy.findUniqueOrThrow({ where: { id: "singleton" } });
  const [row] = await prisma.$queryRaw<Array<{ rolloutConfig: unknown }>>`SELECT "rolloutConfig" FROM "CustomerRuntimePolicy" WHERE "id"='singleton'`;
  savedRollout = row.rolloutConfig;
  await prisma.settings.update({ where: { id: "singleton" }, data: { botEnabled: true, metaEnabled: true, botInstagramEnabled: true,
    geminiApiKey: encryptSecret(apiKey), geminiApiKey2: null, geminiApiKeysExtra: [], botLeadOnlyMode: false,
    workHoursStart: "00:00", workHoursEnd: "24:00", trashReturnOnMessageEnabled: true, mustReachEnabled: true,
    mustReachSince: new Date(Date.now() - 86_400_000) } });
  vi.stubEnv("IG_PROXY_URL", IG); vi.stubEnv("IG_PROXY_KEY", "");
  vi.stubEnv("GEMINI_PROXY_URL", GEMINI); vi.stubEnv("GEMINI_PROXY_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", apiKey); vi.stubEnv("GEMINI_API_KEY_2", "");
  vi.stubEnv("BOT_PROPERTY_CONTEXT_ENABLED", "0"); vi.stubEnv("CUSTOMER_PROPERTY_MEDIA_EXECUTION_MODE", "OFF");
  revisionId = (await registerCurrentCustomerAgentRevision(createCustomerAgentProviderSnapshot())).id;
  await prisma.customerRuntimePolicy.update({ where: { id: "singleton" }, data: {
    contractVersion: "scoped", rolloutMode: "ACTIVE", activeAgentRevisionId: revisionId, capabilities: { publicRead: true } } });
});
afterAll(async () => {
  dnsLookup?.mockRestore(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await drainBackgroundTasks(2000);
  try {
    const owned = await prisma.botConversation.findMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } }, select: { id: true } });
    natives.push(...owned.map(row => row.id).filter(id => !natives.includes(id)));
    const parts = await prisma.customerOutboxPart.findMany({ where: { ticketEventKey: { in: events } }, select: { id: true } });
    await prisma.backgroundJob.deleteMany({ where: { dedupeKey: { in: [...events.map(key => `customer-inbox-consume:${key}`),
      ...parts.map(p => `customer-outbox-dispatch:${p.id}`), ...natives.map(id => `${TRASH_RETURN_JOB}:${id}`)] } } });
    await prisma.customerDeliveryAttempt.deleteMany({ where: { partId: { in: parts.map(p => p.id) } } });
    await prisma.customerOutboxPart.deleteMany({ where: { id: { in: parts.map(p => p.id) } } });
    await prisma.customerPropertyIngressTicket.deleteMany({ where: { eventKey: { in: events } } });
    await prisma.customerAction.deleteMany({ where: { inquiry: { endpointScope: { messengerAccountId: { in: accounts } } } } });
    await prisma.customerInquiry.deleteMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } } });
    await prisma.mustReachDuty.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.botConversation.deleteMany({ where: { id: { in: natives } } });
    await prisma.outboundShieldState.deleteMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } } });
    await prisma.customerEndpointScope.deleteMany({ where: { messengerAccountId: { in: accounts } } });
    await prisma.messengerAccount.deleteMany({ where: { id: { in: accounts } } });
    await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
    await prisma.interaction.deleteMany({ where: { agentId: { in: agentIds } } });
    await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
  } finally {
    await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
    await prisma.customerRuntimePolicy.update({ where: { id: "singleton" }, data: { contractVersion: policyBefore.contractVersion,
      rolloutMode: policyBefore.rolloutMode, capabilities: policyBefore.capabilities!, activeAgentRevisionId: policyBefore.activeAgentRevisionId } });
    if (savedRollout === null) await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=NULL WHERE "id"='singleton'`;
    else await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=${JSON.stringify(savedRollout)}::jsonb WHERE "id"='singleton'`;
  }
});

/** Собеседник Instagram на ядре: `send(text)` — его подписанное сообщение (билет, ход зовёт тест). */
async function coreCustomer() {
  const id = randomUUID(), externalId = `synthetic-trash-return-${id}`, secret = `synthetic-trash-return-secret-${id}`;
  await prisma.messengerAccount.create({ data: { id, channel: "INSTAGRAM", externalId, username: `synthetic_trash_${id.replaceAll("-", "")}`,
    title: "Synthetic trash return core", enabled: true, token: encryptSecret(`token-${id}`), appSecret: encryptSecret(secret) } });
  accounts.push(id);
  const peer = `synthetic-trash-return-peer-${id}`;
  const endpoint = await prisma.$transaction(tx => ensureCustomerEndpoint(tx, { channel: "INSTAGRAM", subscriberId: peer, accountId: id, accountExternalId: externalId }));
  allowed.push({ surface: "dm", channel: "INSTAGRAM", endpointScopeId: endpoint.endpointScopeId });
  await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=${JSON.stringify({ version: 1, cohortId,
    candidateRevisionId: revisionId, percentBasisPoints: 10_000, allowed })}::jsonb WHERE "id"='singleton'`;
  let duringModel: (() => Promise<void>) | null = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.origin === IG && u.pathname.endsWith(`/${peer}`) && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ id: peer, username: "synthetic_trash_customer" }));
    }
    if (u.origin === IG && u.pathname.endsWith("/me/messages") && init?.method === "POST") return new Response("{}");
    if (u.origin !== GEMINI || init?.method !== "POST") throw new Error(`Unexpected HTTP ${u.origin}${u.pathname}`);
    if (u.pathname.endsWith(":countTokens")) return new Response(JSON.stringify({ totalTokens: 1000 }));
    if (u.pathname.endsWith(":generateContent")) {
      if (!String(init.body).includes("serverSurface")) {
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "{}" }] }, finishReason: "STOP" }] }));
      }
      if (duringModel) { const hook = duringModel; duringModel = null; await hook(); }
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify({
        kind: "reply", refs: [], social: "greet", question: "budget" }) }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 30, thoughtsTokenCount: 0, cachedContentTokenCount: 0 } }));
    }
    throw new Error("Unqualified synthetic endpoint");
  }));
  async function send(text: string): Promise<string> {
    const body = { object: "instagram", entry: [{ id: externalId, messaging: [{ sender: { id: peer }, recipient: { id: externalId },
      timestamp: Date.now(), message: { mid: randomUUID(), text } }] }] };
    const rawBody = Buffer.from(JSON.stringify(body));
    const request = { rawBody, get: () => `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}` };
    registerAuthenticatedMetaCustomerRequest(request);
    const stored = await persistVerifiedCustomerIngressBatch(request);
    if (stored.status !== "persisted") throw new Error(`not persisted: ${JSON.stringify(stored)}`);
    expect(await verifyAndRegisterMetaCustomerIssuer(request, { channel: "INSTAGRAM", accountId: id, accountExternalId: externalId })).toBe(true);
    const eventKey = stored.tickets[0].eventKey; events.push(eventKey);
    // Задание хода в очереди не нужно: ход зовём сами.
    await prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-inbox-consume:${eventKey}` }, data: { runAt: new Date("2099-01-01") } });
    const ticket = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey }, select: { conversationId: true } });
    if (ticket.conversationId && !natives.includes(ticket.conversationId)) natives.push(ticket.conversationId);
    return eventKey;
  }
  return { send, accountId: id, peer, onModel(hook: () => Promise<void>) { duringModel = hook; } };
}
/** Ход ядра до плана ответа; задание отправки отложено — «отправку» делает тест. */
async function plannedTurn(eventKey: string): Promise<string> {
  const turn = await consumeCustomerInboxTicket(eventKey);
  expect(turn.status, JSON.stringify(turn)).toBe("planned");
  if (turn.status !== "planned") throw new Error("turn not planned");
  const partId = turn.partIds[0]!;
  await prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-outbox-dispatch:${partId}` }, data: { runAt: new Date("2099-01-01") } });
  return partId;
}
/** Пуши агенту о возврате этой карточки (другие пуши хода — заявка, задачи — не считаем). */
const trashPushes = (agentId: string, clientId: string) => vi.mocked(sendPushToAgent).mock.calls
  .filter(([to, payload]) => to === agentId && payload.tag === `trash-return-${clientId}`);
/** Задание хода отработало (ход тест звал сам). */
const consumed = (eventKey: string) => prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-inbox-consume:${eventKey}` },
  data: { status: "DONE" } });
const accepted = (partId: string) => prisma.customerOutboxPart.update({ where: { id: partId },
  data: { status: "ACCEPTED", projectionRecordedAt: new Date(), acceptedAt: new Date() } });

describe("клиент из Корзины написал снова: настоящий ход ядра", () => {
  it("«ок» карточку не возвращает; вопрос возвращает её в начале хода — ответ ушёл, карточка у прежнего агента, задача «Дозвониться»", async () => {
    const agentId = (await prisma.agent.create({ data: { fullName: `Агент ядра Корзины ${runId}`, phone: phone(), role: "AGENT", passwordHash: "x" } })).id;
    const adminId = (await prisma.agent.create({ data: { fullName: `Админ ядра Корзины ${runId}`, phone: phone(), role: "ADMIN", passwordHash: "x" } })).id;
    agentIds.push(agentId, adminId);
    // Клиент писал в этот чат раньше: его карточку завели, потом убрали в Корзину.
    const customer = await coreCustomer();
    const first = await customer.send("Здравствуйте");
    await accepted(await plannedTurn(first));
    await consumed(first);
    const conversationId = (await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: first } })).conversationId!;
    const card = await prisma.client.create({ data: { fullName: `Клиент ядра Корзины ${runId}`, phone: phone(), source: "INSTAGRAM",
      kind: "BUYER", status: "CONTACTED", assignedAgentId: agentId, acceptedAt: new Date(Date.now() - 10 * 86_400_000) } });
    clientIds.push(card.id);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: card.id } });
    expect((await trashClient(card.id, adminId, { notifyHolder: false })).ok).toBe(true);

    // «Ок» — не новое обращение: карточка в Корзине, ход удержан, как и раньше при карточке в Корзине.
    const ok = await customer.send("ок");
    expect(await consumeCustomerInboxTicket(ok)).toEqual({ status: "held", reason: "original_context_changed" });
    await consumed(ok);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: card.id } })).deletedAt).not.toBeNull();

    // Содержательное сообщение: карточка возвращается в начале хода, и ход отвечает уже при живой карточке.
    const asked = await customer.send("Здравствуйте, квартира ещё продаётся?");
    const partId = await plannedTurn(asked);
    await consumed(asked);
    await accepted(partId);
    expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: asked } })).processingState).toBe("PLANNED");
    expect((await prisma.customerOutboxPart.findUniqueOrThrow({ where: { id: partId } })).status).toBe("ACCEPTED");
    const restored = await prisma.client.findUniqueOrThrow({ where: { id: card.id } });
    expect(restored.deletedAt).toBeNull();
    expect(restored.assignedAgentId).toBe(agentId);
    expect(restored.returnedAt).not.toBeNull();
    expect((await prisma.mustReachDuty.findFirst({ where: { clientId: card.id, status: { not: "closed" } } }))?.cause).toBe("returning");
    expect(trashPushes(agentId, card.id)).toHaveLength(1);
    // Решено в начале хода: запасного задания нет; повтор двери безопасен — ни второго возврата, ни второго пуша.
    expect(await prisma.backgroundJob.findUnique({ where: { dedupeKey: `${TRASH_RETURN_JOB}:${conversationId}` } })).toBeNull();
    await customerTrashReturnJob.run({ version: 1, conversationId }, {} as never);
    expect(trashPushes(agentId, card.id)).toHaveLength(1);
  });

  it("сообщение не клиента (наш аккаунт): отсеяно до возврата — карточка остаётся в Корзине (ревью 24.12, п.2)", async () => {
    const adminId = (await prisma.agent.create({ data: { fullName: `Админ отсева ${runId}`, phone: phone(), role: "ADMIN", passwordHash: "x" } })).id;
    agentIds.push(adminId);
    const customer = await coreCustomer();
    const first = await customer.send("Здравствуйте");
    await accepted(await plannedTurn(first));
    await consumed(first);
    const conversationId = (await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: first } })).conversationId!;
    const card = await prisma.client.create({ data: { fullName: `Карточка отсева ${runId}`, phone: phone(), source: "INSTAGRAM",
      kind: "BUYER", status: "CONTACTED", assignedAgentId: adminId } });
    clientIds.push(card.id);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: card.id } });
    expect((await trashClient(card.id, adminId, { notifyHolder: false })).ok).toBe(true);
    // Собеседник оказался нашим же аккаунтом (сотрудник, эхо — тот же отсев классификатора).
    await prisma.messengerAccount.update({ where: { id: customer.accountId }, data: { extraExternalIds: [customer.peer] } });
    try {
      const own = await customer.send("Хочу купить квартиру в центре");
      const turn = await consumeCustomerInboxTicket(own);
      expect(turn.status, JSON.stringify(turn)).not.toBe("planned");
      await consumed(own);
      expect((await prisma.client.findUniqueOrThrow({ where: { id: card.id } })).deletedAt).not.toBeNull();
    } finally {
      await prisma.messengerAccount.update({ where: { id: customer.accountId }, data: { extraExternalIds: [] } });
    }
  });

  for (const [mode, second] of [["sequential", "И сколько она стоит?"], ["concurrent", "И сколько она стоит?"],
    ["sequential", "👍"], ["reversed", "👍"], ["concurrent", "👍"], ["reversed", "И сколько она стоит?"]] as const) {
    // Порядок ходов: по очереди, второе раньше первого, одновременно. До правки «👍» вторым, принятый раньше возврата
    // карточки первым, оставлял без ответа оба сообщения (первое — «отказ в приёме», второе — «устарело»).
    it(`пачка из двух сообщений (${mode}, «${second}»): клиенту ответили, карточка вернулась (ревью 24.12, п.5)`, async () => {
      const agentId = (await prisma.agent.create({ data: { fullName: `Агент пачки ${mode} ${runId}`, phone: phone(), role: "AGENT", passwordHash: "x" } })).id;
      const adminId = (await prisma.agent.create({ data: { fullName: `Админ пачки ${mode} ${runId}`, phone: phone(), role: "ADMIN", passwordHash: "x" } })).id;
      agentIds.push(agentId, adminId);
      const customer = await coreCustomer();
      const first = await customer.send("Здравствуйте");
      await accepted(await plannedTurn(first));
      await consumed(first);
      const conversationId = (await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: first } })).conversationId!;
      const card = await prisma.client.create({ data: { fullName: `Клиент пачки ${mode} ${runId}`, phone: phone(), source: "INSTAGRAM",
        kind: "BUYER", status: "CONTACTED", assignedAgentId: agentId } });
      clientIds.push(card.id);
      await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: card.id } });
      expect((await trashClient(card.id, adminId, { notifyHolder: false })).ok).toBe(true);
      const a = await customer.send("Здравствуйте, квартира ещё продаётся?");
      const b = await customer.send(second);
      const turns = mode === "sequential"
        ? [await consumeCustomerInboxTicket(a), await consumeCustomerInboxTicket(b)]
        : mode === "reversed" ? [await consumeCustomerInboxTicket(b), await consumeCustomerInboxTicket(a)]
          : await Promise.all([consumeCustomerInboxTicket(a), consumeCustomerInboxTicket(b)]);
      await consumed(a); await consumed(b);
      for (const turn of turns) if (turn.status === "planned") for (const partId of turn.partIds) await accepted(partId);
      expect((await prisma.client.findUniqueOrThrow({ where: { id: card.id } })).deletedAt).toBeNull();
      expect(turns.some(turn => turn.status === "planned"), JSON.stringify(turns)).toBe(true);
    });
  }
});
