import { createHmac, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * ДОСЬЕ СОБЕСЕДНИКА В ЧАТАХ ЯДРА — НА НАСТОЯЩЕМ ХОДЕ (24.12.2026, поток N2; ревью: «привязка к существующему чату стирает
 * память бота»).
 *
 * ФАКТ (прод, 30 дней до 24.12): у 1 123 новых чатов ядра досье не было. ОПАСНО: смена `BotConversation.contactProfileId`
 * у существующего чата поднимает `bindingRevision` (триггер customer_native_revisions), а ревизия сверяется не только в
 * текущем ходе, но и для прошлых реплик бота, выбора «второй», перезвона, имени и продолжения заявки. Поэтому ссылку получает
 * только новый чат прямо во вставке, а старый чат — никогда: досье находится по признаку канала. Триггер и сверки не ослаблены.
 *
 * Подписанный вход Instagram/WhatsApp → билет → ход ядра (lib/customerDmAgentTurn.ts) → ответ в P12. Внешний HTTP подменён
 * (синтетические адреса .invalid).
 */
vi.mock("../src/lib/contactProfiles.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/lib/contactProfiles.js")>();
  return { ...original, resolveContactProfile: vi.fn(original.resolveContactProfile) };
});

const { prisma } = await import("../src/db.js");
const { encryptSecret } = await import("../src/crypto.js");
const { resolveContactProfile, findConversationDossier, mergeContactProfilesInTransaction } = await import("../src/lib/contactProfiles.js");
const { ensureScopedBotConversation } = await import("../src/lib/customerConversationScope.js");
const { loadCustomerStateSnapshot } = await import("../src/lib/customerState.js");
const { customerExactFenceMatches, customerMemoryFenceMatches } = await import("../src/lib/customerAgentVerifiedContext.js");
const { readCustomerMemoryFloor } = await import("../src/lib/customerMemoryContinuity.js");
const { ownBotConversationWhere } = await import("../src/lib/ownBotConversationScope.js");
const { createCustomerAgentProviderSnapshot } = await import("../src/ai/customerAgentProviderConfig.js");
const { registerCurrentCustomerAgentRevision } = await import("../src/lib/customerAgentRegistration.js");
const { registerAuthenticatedMetaCustomerRequest, verifyAndRegisterMetaCustomerIssuer } = await import("../src/lib/customerIngressAuthority.js");
const { persistVerifiedCustomerIngressBatch, consumeCustomerInboxTicket } = await import("../src/lib/customerIngressProducer.js");
const { ensureCustomerEndpoint } = await import("../src/lib/customerConversationScope.js");
const { drainBackgroundTasks } = await import("../src/lib/shutdownState.js");
const { CONVERSATION_DOSSIER_JOB, backfillChatDossiers, syncConversationDossier } = await import("../src/lib/conversationDossier.js");
const { conversationDossierJob } = await import("../src/jobs/conversationDossier.js");

const cohortId = randomUUID(), apiKey = "synthetic-dossier-core-key";
const accounts: string[] = [], events: string[] = [], natives: string[] = [], profiles: string[] = [];
const agents: string[] = [], districts: string[] = [], properties: string[] = [], clients: string[] = [];
const allowed: Array<{ surface: "dm"; channel: "INSTAGRAM" | "WHATSAPP"; endpointScopeId: string }> = [];
let revisionId = "", dnsLookup: ReturnType<typeof vi.spyOn>;
let settingsBefore: Record<string, unknown>, policyBefore: Awaited<ReturnType<typeof prisma.customerRuntimePolicy.findUniqueOrThrow>>;
let savedRollout: unknown;
let waCounter = 0;
const IG = "https://synthetic-dossier-ig.invalid", GEMINI = "https://synthetic-dossier-gemini.invalid";

beforeAll(async () => {
  dnsLookup = vi.spyOn(dns, "lookup").mockImplementation((async () => { throw Error("Unexpected external DNS"); }) as typeof dns.lookup);
  settingsBefore = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { botEnabled: true, metaEnabled: true,
    botInstagramEnabled: true, botWhatsappEnabled: true, geminiApiKey: true, geminiApiKey2: true, geminiApiKeysExtra: true, botLeadOnlyMode: true,
    workHoursStart: true, workHoursEnd: true, chatDossierEnabled: true } });
  policyBefore = await prisma.customerRuntimePolicy.findUniqueOrThrow({ where: { id: "singleton" } });
  const [row] = await prisma.$queryRaw<Array<{ rolloutConfig: unknown }>>`SELECT "rolloutConfig" FROM "CustomerRuntimePolicy" WHERE "id"='singleton'`;
  savedRollout = row.rolloutConfig;
  await prisma.settings.update({ where: { id: "singleton" }, data: { botEnabled: true, metaEnabled: true, botInstagramEnabled: true,
    botWhatsappEnabled: true, geminiApiKey: encryptSecret(apiKey), geminiApiKey2: null, geminiApiKeysExtra: [], botLeadOnlyMode: false,
    workHoursStart: "00:00", workHoursEnd: "24:00", chatDossierEnabled: true } });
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
    const owned = await prisma.botConversation.findMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } },
      select: { id: true, contactProfileId: true } });
    natives.push(...owned.map(row => row.id).filter(id => !natives.includes(id)));
    profiles.push(...owned.flatMap(row => row.contactProfileId && !profiles.includes(row.contactProfileId) ? [row.contactProfileId] : []));
    const parts = await prisma.customerOutboxPart.findMany({ where: { ticketEventKey: { in: events } }, select: { id: true } });
    await prisma.backgroundJob.deleteMany({ where: { dedupeKey: { in: [...events.map(key => `customer-inbox-consume:${key}`),
      ...parts.map(p => `customer-outbox-dispatch:${p.id}`), ...natives.map(id => `${CONVERSATION_DOSSIER_JOB}:${id}`)] } } });
    await prisma.customerDeliveryAttempt.deleteMany({ where: { partId: { in: parts.map(p => p.id) } } });
    await prisma.customerOutboxPart.deleteMany({ where: { id: { in: parts.map(p => p.id) } } });
    await prisma.customerPropertyIngressTicket.deleteMany({ where: { eventKey: { in: events } } });
    await prisma.customerAction.deleteMany({ where: { inquiry: { endpointScope: { messengerAccountId: { in: accounts } } } } });
    await prisma.customerInquiry.deleteMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } } });
    await prisma.conversationProperty.deleteMany({ where: { conversationId: { in: natives } } });
    await prisma.botConversation.deleteMany({ where: { id: { in: natives } } });
    await prisma.property.deleteMany({ where: { id: { in: properties } } });
    await prisma.district.deleteMany({ where: { id: { in: districts } } });
    await prisma.outboundShieldState.deleteMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } } });
    await prisma.customerEndpointScope.deleteMany({ where: { messengerAccountId: { in: accounts } } });
    const own = await prisma.messengerAccount.findMany({ where: { id: { in: accounts } }, select: { externalId: true } });
    await prisma.whatsappOwnNumber.deleteMany({ where: { phoneNumberId: { in: own.map(row => row.externalId) } } });
    await prisma.messengerAccount.deleteMany({ where: { id: { in: accounts } } });
    await prisma.contactLinkCandidate.deleteMany({ where: { OR: [{ leftId: { in: profiles } }, { rightId: { in: profiles } }] } });
    await prisma.contactIdentity.deleteMany({ where: { profileId: { in: profiles } } });
    await prisma.contactProfileMerge.deleteMany({ where: { OR: [{ targetId: { in: profiles } }, { sourceId: { in: profiles } }] } });
    await prisma.contactProfile.updateMany({ where: { id: { in: profiles } }, data: { mergedIntoId: null, clientId: null } });
    await prisma.contactProfile.deleteMany({ where: { id: { in: profiles } } });
    await prisma.client.deleteMany({ where: { id: { in: clients } } });
    await prisma.agent.deleteMany({ where: { id: { in: agents } } });
  } finally {
    await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
    await prisma.customerRuntimePolicy.update({ where: { id: "singleton" }, data: { contractVersion: policyBefore.contractVersion,
      rolloutMode: policyBefore.rolloutMode, capabilities: policyBefore.capabilities!, activeAgentRevisionId: policyBefore.activeAgentRevisionId } });
    if (savedRollout === null) await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=NULL WHERE "id"='singleton'`;
    else await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=${JSON.stringify(savedRollout)}::jsonb WHERE "id"='singleton'`;
  }
});

/** Собеседник на ядре: `send(text)` — его подписанное сообщение (билет; ход зовёт тест). */
async function coreCustomer(channel: "INSTAGRAM" | "WHATSAPP" = "INSTAGRAM", fixedPeer?: string) {
  const id = randomUUID(), externalId = `synthetic-dossier-${id}`, secret = `synthetic-dossier-secret-${id}`;
  await prisma.messengerAccount.create({ data: { id, channel, externalId, username: `synthetic_dossier_${id.replaceAll("-", "")}`,
    title: "Synthetic dossier core", enabled: true, token: encryptSecret(`token-${id}`), appSecret: encryptSecret(secret) } });
  accounts.push(id);
  // WhatsApp: wa_id — цифры номера (синтетический диапазон теста), Instagram — непрозрачный id.
  const peer = fixedPeer ?? (channel === "WHATSAPP" ? `99291877${String(++waCounter).padStart(4, "0")}` : `synthetic-dossier-peer-${id}`);
  const endpoint = await prisma.$transaction(tx => ensureCustomerEndpoint(tx, { channel, subscriberId: peer, accountId: id, accountExternalId: externalId }));
  allowed.push({ surface: "dm", channel, endpointScopeId: endpoint.endpointScopeId });
  await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=${JSON.stringify({ version: 1, cohortId,
    candidateRevisionId: revisionId, percentBasisPoints: 10_000, allowed })}::jsonb WHERE "id"='singleton'`;
  let duringModel: (() => Promise<void>) | null = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.origin === IG && u.pathname.endsWith(`/${peer}`) && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ id: peer, username: "synthetic_dossier_customer" }));
    }
    if ((u.origin === IG || u.origin === "https://graph.facebook.com") && init?.method === "POST") {
      return new Response(JSON.stringify({ message_id: `synthetic-mid-${randomUUID()}` }));
    }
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
    const mid = randomUUID();
    const body = channel === "INSTAGRAM"
      ? { object: "instagram", entry: [{ id: externalId, messaging: [{ sender: { id: peer }, recipient: { id: externalId },
        timestamp: Date.now(), message: { mid, text } }] }] }
      : { object: "whatsapp_business_account", entry: [{ id: externalId, changes: [{ field: "messages", value: {
        metadata: { phone_number_id: externalId, display_phone_number: "+992 918 999 999" }, contacts: [{ wa_id: peer, profile: { name: "Synthetic" } }],
        messages: [{ from: peer, id: mid, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }] };
    const rawBody = Buffer.from(JSON.stringify(body));
    const request = { rawBody, get: () => `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}` };
    registerAuthenticatedMetaCustomerRequest(request);
    const stored = await persistVerifiedCustomerIngressBatch(request);
    if (stored.status !== "persisted") throw new Error(`not persisted: ${JSON.stringify(stored)}`);
    expect(await verifyAndRegisterMetaCustomerIssuer(request, { channel, accountId: id, accountExternalId: externalId })).toBe(true);
    const eventKey = stored.tickets[0].eventKey; events.push(eventKey);
    // Задание хода в очереди не нужно: ход зовём сами.
    await prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-inbox-consume:${eventKey}` }, data: { runAt: new Date("2099-01-01") } });
    const ticket = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey }, select: { conversationId: true } });
    if (ticket.conversationId && !natives.includes(ticket.conversationId)) natives.push(ticket.conversationId);
    return eventKey;
  }
  return { send, accountId: id, externalId, peer, onModel(hook: () => Promise<void>) { duringModel = hook; } };
}

/** Ход ядра до плана ответа (ответ клиенту ушёл в P12); задание отправки отложено. */
async function plannedTurn(eventKey: string): Promise<string[]> {
  const turn = await consumeCustomerInboxTicket(eventKey);
  expect(turn.status, JSON.stringify(turn)).toBe("planned");
  if (turn.status !== "planned") throw new Error("turn not planned");
  await prisma.backgroundJob.updateMany({ where: { dedupeKey: { in: turn.partIds.map(id => `customer-outbox-dispatch:${id}`) } },
    data: { runAt: new Date("2099-01-01") } });
  return turn.partIds;
}
const consumed = (eventKey: string) => prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-inbox-consume:${eventKey}` },
  data: { status: "DONE" } });
const accepted = (partIds: string[]) => prisma.customerOutboxPart.updateMany({ where: { id: { in: partIds } },
  data: { status: "ACCEPTED", projectionRecordedAt: new Date(), acceptedAt: new Date() } });
const conversationOf = async (eventKey: string) =>
  (await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey } })).conversationId!;
const profileOf = async (conversationId: string) =>
  (await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { contactProfileId: true } })).contactProfileId;

const setDossier = (on: boolean) => prisma.settings.update({ where: { id: "singleton" }, data: { chatDossierEnabled: on } });
const fenceOf = async (conversationId: string) => (await loadCustomerStateSnapshot({ conversationId }))!.fence;
const partBindings = async (partIds: string[]) => (await prisma.customerOutboxPart.findMany({ where: { id: { in: partIds } },
  select: { fenceJson: true } })).map(part => String((part.fenceJson as { bindingRevision?: unknown }).bindingRevision));
const dossierOf = async (conversationId: string) => findConversationDossier(await prisma.botConversation.findUniqueOrThrow({
  where: { id: conversationId }, select: { channel: true, subscriberId: true, contactProfileId: true } }));

/** Старый чат ядра: создан, когда досье в чатах ядра не заводилось (так живут 1 123 чата прода); бот уже ответил. */
async function oldChatWithReply(customer: Awaited<ReturnType<typeof coreCustomer>>, text: string) {
  // Чат заводит ход (приём или восстановление билета): рубильник выключен до конца первого хода.
  await setDossier(false);
  let first: string, parts: string[];
  try { first = await customer.send(text); parts = await plannedTurn(first); } finally { await setDossier(true); }
  await consumed(first); await accepted(parts);
  const conversationId = await conversationOf(first);
  expect(await profileOf(conversationId)).toBeNull();
  expect(await dossierOf(conversationId)).toBeNull();
  return { conversationId, parts };
}

describe("досье собеседника в чатах ядра", () => {
  it("новый чат ядра: ссылка на досье лежит в самой вставке, ответ ушёл (не HELD), ревизия привязки не двигалась", async () => {
    const customer = await coreCustomer();
    const first = await customer.send("Здравствуйте, хочу купить квартиру");
    const parts = await plannedTurn(first);
    await consumed(first); await accepted(parts);
    const conversationId = await conversationOf(first);
    const profileId = await profileOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    expect((await prisma.customerInquiry.findFirstOrThrow({ where: { conversationId } })).bindingRevision).toBe(0n);
    expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: first } })).processingState).toBe("PLANNED");
    const identity = await prisma.contactIdentity.findMany({ where: { profileId: profileId! } });
    expect(identity.map(row => `${row.kind}:${row.trust}`)).toEqual(["IG_ID:TRANSPORT"]);
    await vi.waitFor(async () => expect((await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId! } })).messagesIn).toBe(1));
  });

  it("два сообщения подряд в новом чате: одно досье, ни один ход не удержан из-за досье", async () => {
    const customer = await coreCustomer();
    const [a, b] = await Promise.all([customer.send("Здравствуйте"), customer.send("Ищу двухкомнатную в Сино")]);
    const turns = await Promise.all([consumeCustomerInboxTicket(a), consumeCustomerInboxTicket(b)]);
    await consumed(a); await consumed(b);
    const chats = await prisma.botConversation.findMany({ where: { subscriberId: customer.peer }, select: { id: true } });
    expect(chats).toHaveLength(1);
    const conversationId = chats[0]!.id;
    if (!natives.includes(conversationId)) natives.push(conversationId);
    const profileId = await profileOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    for (const turn of turns) if (turn.status === "planned") await accepted(turn.partIds);
    expect(turns.some(turn => turn.status === "planned"), JSON.stringify(turns)).toBe(true);
    expect((await prisma.customerInquiry.findFirstOrThrow({ where: { conversationId } })).bindingRevision).toBe(0n);
    expect(await prisma.contactIdentity.count({ where: { kind: "IG_ID", value: customer.peer } })).toBe(1);
  });

  it("ОБЯЗАТЕЛЬНЫЙ: старый чат, бот ответил; задание досье (и посреди следующего хода) — ссылка и ревизия привязки прежние, прошлые ответы остаются памятью бота, «второй» обслуживается", async () => {
    const customer = await coreCustomer();
    const { conversationId, parts: shown } = await oldChatWithReply(customer, "Здравствуйте, покажите двухкомнатные в Сино");
    const before = await fenceOf(conversationId);
    const shownBinding = await partBindings(shown);
    expect(shownBinding.length).toBeGreaterThan(0);
    // Задание после хода.
    await conversationDossierJob.run({ version: 1, conversationId }, { attempt: 1 });
    const profileId = await dossierOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    expect(await profileOf(conversationId)).toBeNull();
    const after = await fenceOf(conversationId);
    expect(after.bindingRevision).toBe(before.bindingRevision);
    expect(after.ownershipEpoch).toBe(before.ownershipEpoch);
    // Ровно это правило решает, помнит ли бот свои прошлые реплики (customerAgentVerifiedContext.ts) и выбор «второй»
    // (customerSearchSelection.ts: ревизия ответа с вариантами = текущей).
    expect(customerExactFenceMatches(before, after)).toBe(true);
    expect(shownBinding.every(rev => rev === String(after.bindingRevision))).toBe(true);
    // Клиент пишет «второй»; задание досье срабатывает посреди этого хода — ход не удержан.
    customer.onModel(async () => { await conversationDossierJob.run({ version: 1, conversationId }, { attempt: 1 }); });
    const second = await customer.send("второй");
    const answer = await plannedTurn(second);
    await consumed(second); await accepted(answer);
    expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: second } })).processingState).toBe("PLANNED");
    // Ответ на «второй» идёт с той же привязкой, что и ответ с вариантами: выбор из них остаётся действительным.
    expect(await partBindings(answer)).toEqual(answer.map(() => shownBinding[0]));
    expect(customerExactFenceMatches(before, await fenceOf(conversationId))).toBe(true);
    expect(await profileOf(conversationId)).toBeNull();
    // Повтор безопасен: то же досье, второго нет.
    expect(await dossierOf(conversationId)).toBe(profileId);
    expect(await prisma.contactIdentity.count({ where: { kind: "IG_ID", value: customer.peer } })).toBe(1);
  });

  it("ОБЯЗАТЕЛЬНЫЙ: то же для команды заполнения — пробный прогон ничего не пишет, запись не трогает чат, повтор безопасен", async () => {
    const customer = await coreCustomer();
    const { conversationId, parts: shown } = await oldChatWithReply(customer, "Здравствуйте, покажите трёхкомнатные");
    const before = await fenceOf(conversationId);
    const dry = await backfillChatDossiers({ conversationIds: [conversationId] });
    expect(dry).toMatchObject({ scanned: 1, noIdentity: 0, found: 0, busy: 0, created: 0, failed: 0 });
    expect(await dossierOf(conversationId)).toBeNull();
    const done = await backfillChatDossiers({ apply: true, conversationIds: [conversationId] });
    expect(done).toMatchObject({ scanned: 1, created: 1, failed: 0 });
    const profileId = await dossierOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    expect(await profileOf(conversationId)).toBeNull();
    const after = await fenceOf(conversationId);
    expect(after.bindingRevision).toBe(before.bindingRevision);
    expect(customerExactFenceMatches(before, after)).toBe(true);
    const again = await backfillChatDossiers({ apply: true, conversationIds: [conversationId] });
    expect(again).toMatchObject({ scanned: 1, found: 1, created: 0, failed: 0 });
    expect(await dossierOf(conversationId)).toBe(profileId);
    const second = await customer.send("второй");
    const answer = await plannedTurn(second);
    await consumed(second); await accepted(answer);
    const shownBinding = await partBindings(shown);
    expect(shownBinding.every(rev => rev === String(before.bindingRevision))).toBe(true);
    expect(await partBindings(answer)).toEqual(answer.map(() => shownBinding[0]));
  });

  it("контроль: ссылка старого чата после хода сдвигает ревизию (ход и действия — строго), но память бота переживает её (поток V)", async () => {
    const customer = await coreCustomer();
    const { conversationId } = await oldChatWithReply(customer, "Здравствуйте");
    const before = await fenceOf(conversationId);
    const stray = await prisma.contactProfile.create({ data: { facts: {} } });
    profiles.push(stray.id);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: stray.id } });
    const after = await fenceOf(conversationId);
    expect(after.bindingRevision).not.toBe(before.bindingRevision);
    expect(customerExactFenceMatches(before, after)).toBe(false);
    // Пустое досье → досье — тот же человек: прошлые реплики остаются памятью (lib/customerMemoryContinuity.ts).
    expect(customerMemoryFenceMatches(before, after, await readCustomerMemoryFloor(after.inquiryId))).toBe(true);
  });

  it("контроль: запись ссылки посреди хода удерживает ответ", async () => {
    const customer = await coreCustomer();
    const { conversationId } = await oldChatWithReply(customer, "Здравствуйте");
    const stray = await prisma.contactProfile.create({ data: { facts: {} } });
    profiles.push(stray.id);
    const asked = await customer.send("Квартира ещё продаётся?");
    customer.onModel(async () => {
      await prisma.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: stray.id } });
    });
    const turn = await consumeCustomerInboxTicket(asked);
    await consumed(asked);
    expect(turn.status, JSON.stringify(turn)).not.toBe("planned");
  });

  it("сбой досье до приёма не мешает ответу; досье заводит задание, ссылка чата остаётся пустой", async () => {
    const customer = await coreCustomer();
    vi.mocked(resolveContactProfile).mockRejectedValueOnce(new Error("synthetic dossier storage failure"));
    const first = await customer.send("Здравствуйте, продаю дом");
    const parts = await plannedTurn(first);
    await consumed(first); await accepted(parts);
    const conversationId = await conversationOf(first);
    expect(await profileOf(conversationId)).toBeNull();
    await conversationDossierJob.run({ version: 1, conversationId }, { attempt: 1 });
    const profileId = await dossierOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    expect(await profileOf(conversationId)).toBeNull();
  });

  it("два канала одного человека: чат WhatsApp находит досье, заведённое по его номеру раньше (звонок)", async () => {
    const peer = `99291878${String(randomUUID().replace(/\D/g, "").slice(0, 4)).padStart(4, "0")}`;
    const earlier = await prisma.contactProfile.create({ data: { facts: {},
      identities: { create: [{ kind: "PHONE", value: peer.slice(3), trust: "TRANSPORT" }] } } });
    profiles.push(earlier.id);
    const customer = await coreCustomer("WHATSAPP", peer);
    const first = await customer.send("Здравствуйте, ищу квартиру");
    const parts = await plannedTurn(first);
    await consumed(first); await accepted(parts);
    const conversationId = await conversationOf(first);
    expect(await profileOf(conversationId)).toBe(earlier.id);
    const kinds = (await prisma.contactIdentity.findMany({ where: { profileId: earlier.id } })).map(row => row.kind).sort();
    expect(kinds).toEqual(["PHONE", "WA_ID"]);
  });

  it("слияние между поиском досье и вставкой: чат не остаётся со ссылкой на надгробие (иначе ядро молчит в нём навсегда)", async () => {
    const customer = await coreCustomer();
    const make = async () => (await prisma.contactProfile.create({ data: { facts: {} } })).id;
    const insertChat = (peer: string, contactProfileId: string, hold?: Promise<void>, inserted?: () => void) =>
      prisma.$transaction(async tx => {
        const row = await ensureScopedBotConversation(tx, { channel: "INSTAGRAM", subscriberId: peer, accountId: customer.accountId,
          accountExternalId: customer.externalId }, { contactProfileId });
        natives.push(row.id);
        inserted?.();
        await hold;
        return row.id;
      }, { maxWait: 10_000, timeout: 20_000 });
    const merge = (targetId: string, sourceId: string, hold?: Promise<void>, locked?: () => void) =>
      prisma.$transaction(async tx => {
        await mergeContactProfilesInTransaction(tx, { targetId, sourceId, reason: "synthetic race" });
        locked?.();
        await hold;
      }, { maxWait: 10_000, timeout: 20_000 });

    // 1) Слияние первым: вставка ждёт его конца и видит надгробие — чат без ссылки (досье найдётся по признаку).
    {
      const [target, source] = [await make(), await make()];
      profiles.push(target, source);
      let release!: () => void; let locked!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const lockedNow = new Promise<void>(resolve => { locked = resolve; });
      const merging = merge(target, source, hold, locked);
      await lockedNow;
      const inserting = insertChat(`synthetic-dossier-race-a-${randomUUID()}`, source);
      await new Promise(resolve => setTimeout(resolve, 300));
      release();
      await merging;
      const id = await inserting;
      expect(await profileOf(id)).toBeNull();
    }
    // 2) Вставка первой: слияние ждёт её конца и перепривязывает уже видимый чат к выжившему.
    {
      const [target, source] = [await make(), await make()];
      profiles.push(target, source);
      let release!: () => void; let inserted!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const insertedNow = new Promise<void>(resolve => { inserted = resolve; });
      const inserting = insertChat(`synthetic-dossier-race-b-${randomUUID()}`, source, hold, inserted);
      await insertedNow;
      const merging = merge(target, source);
      await new Promise(resolve => setTimeout(resolve, 300));
      release();
      const id = await inserting;
      await merging;
      expect(await profileOf(id)).toBe(target);
    }
  });

  it("видимость: заполнение не отнимает у агента чат, который он видит сейчас (ownBotConversationScope)", async () => {
    const customer = await coreCustomer();
    const { conversationId } = await oldChatWithReply(customer, "Здравствуйте, по объявлению");
    const tag = randomUUID().slice(0, 8);
    const [owner, other] = await Promise.all([0, 1].map(i => prisma.agent.create({ data: { fullName: `synthetic-dossier-${tag}-${i}`,
      phone: `+99290${tag.replace(/\D/g, "0").slice(0, 6)}${i}`, role: "AGENT" } })));
    agents.push(owner.id, other.id);
    const district = await prisma.district.create({ data: { name: `synthetic-dossier-${tag}` } });
    districts.push(district.id);
    const property = await prisma.property.create({ data: { title: `synthetic-dossier-${tag}`, type: "APARTMENT", districtId: district.id,
      areaSqm: 70, price: 500000, address: "Синтетическая", currency: "TJS", condition: "GOOD", status: "AVAILABLE", intakeAgentId: owner.id } });
    properties.push(property.id);
    await prisma.conversationProperty.create({ data: { conversationId, propertyId: property.id, source: "AD_REFERRAL" } });
    // Досье этого человека уже есть (другой канал) и связано с карточкой ДРУГОГО агента.
    const client = await prisma.client.create({ data: { fullName: "Synthetic", phone: `+99290${tag.replace(/\D/g, "1").slice(0, 6)}9`,
      source: "INSTAGRAM", assignedAgentId: other.id } });
    clients.push(client.id);
    const known = await prisma.contactProfile.create({ data: { facts: {}, clientId: client.id,
      identities: { create: [{ kind: "IG_ID", value: customer.peer, trust: "TRANSPORT" }] } } });
    profiles.push(known.id);
    const sees = async () => prisma.botConversation.count({ where: { id: conversationId, ...ownBotConversationWhere(owner.id) } });
    expect(await sees()).toBe(1);
    const done = await backfillChatDossiers({ apply: true, conversationIds: [conversationId] });
    expect(done).toMatchObject({ found: 1, created: 0, failed: 0 });
    expect(await dossierOf(conversationId)).toBe(known.id);
    expect(await sees()).toBe(1);
    // Контроль: ссылка чата на это досье (как ставила прежняя правка) спрятала бы чат от агента.
    await prisma.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: known.id } });
    expect(await sees()).toBe(0);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: null } });
  });

  it("рубильник выключен: новый чат ядра без досье, задание ничего не пишет, ответ уходит", async () => {
    await setDossier(false);
    try {
      const customer = await coreCustomer();
      const first = await customer.send("Здравствуйте");
      const parts = await plannedTurn(first);
      await consumed(first); await accepted(parts);
      const conversationId = await conversationOf(first);
      expect(await profileOf(conversationId)).toBeNull();
      expect(await syncConversationDossier(conversationId)).toEqual({ status: "skipped", reason: "switch_off" });
      expect(await dossierOf(conversationId)).toBeNull();
    } finally {
      await setDossier(true);
    }
  });
});
