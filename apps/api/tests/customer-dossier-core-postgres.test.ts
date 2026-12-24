import { createHmac, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * ДОСЬЕ СОБЕСЕДНИКА В ЧАТАХ ЯДРА — НА НАСТОЯЩЕМ ХОДЕ (24.12.2026, поток N2).
 *
 * ФАКТ (прод, 30 дней до 24.12): досье заводил только старый путь (messengers/conversationStore.ts), и у 1 123 новых чатов
 * ядра его не было. ОПАСНО: смена `BotConversation.contactProfileId` поднимает ревизию привязки (триггер
 * customer_native_revisions), а ход сверяет `knownContact`: запись посреди хода = ход удержан (HELD), клиент без ответа.
 * Поэтому: новый чат получает досье ПРИ СОЗДАНИИ (вставка, не правка — ревизия не движется), а старый чат без досье —
 * только после хода (lib/conversationDossier.ts). Триггер и сверки не ослаблены.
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
const { resolveContactProfile } = await import("../src/lib/contactProfiles.js");
const { createCustomerAgentProviderSnapshot } = await import("../src/ai/customerAgentProviderConfig.js");
const { registerCurrentCustomerAgentRevision } = await import("../src/lib/customerAgentRegistration.js");
const { registerAuthenticatedMetaCustomerRequest, verifyAndRegisterMetaCustomerIssuer } = await import("../src/lib/customerIngressAuthority.js");
const { persistVerifiedCustomerIngressBatch, consumeCustomerInboxTicket } = await import("../src/lib/customerIngressProducer.js");
const { ensureCustomerEndpoint } = await import("../src/lib/customerConversationScope.js");
const { drainBackgroundTasks } = await import("../src/lib/shutdownState.js");
const { CONVERSATION_DOSSIER_JOB, syncConversationDossier } = await import("../src/lib/conversationDossier.js");
const { conversationDossierJob } = await import("../src/jobs/conversationDossier.js");

const cohortId = randomUUID(), apiKey = "synthetic-dossier-core-key";
const accounts: string[] = [], events: string[] = [], natives: string[] = [], profiles: string[] = [];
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
    await prisma.botConversation.deleteMany({ where: { id: { in: natives } } });
    await prisma.outboundShieldState.deleteMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } } });
    await prisma.customerEndpointScope.deleteMany({ where: { messengerAccountId: { in: accounts } } });
    const own = await prisma.messengerAccount.findMany({ where: { id: { in: accounts } }, select: { externalId: true } });
    await prisma.whatsappOwnNumber.deleteMany({ where: { phoneNumberId: { in: own.map(row => row.externalId) } } });
    await prisma.messengerAccount.deleteMany({ where: { id: { in: accounts } } });
    await prisma.contactLinkCandidate.deleteMany({ where: { OR: [{ leftId: { in: profiles } }, { rightId: { in: profiles } }] } });
    await prisma.contactIdentity.deleteMany({ where: { profileId: { in: profiles } } });
    await prisma.contactProfile.deleteMany({ where: { id: { in: profiles } } });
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
  return { send, accountId: id, peer, onModel(hook: () => Promise<void>) { duringModel = hook; } };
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

describe("досье собеседника в чатах ядра", () => {
  it("новый чат ядра: досье есть с первого сообщения, ответ ушёл (не HELD)", async () => {
    const customer = await coreCustomer();
    const first = await customer.send("Здравствуйте, хочу купить квартиру");
    const parts = await plannedTurn(first);
    await consumed(first); await accepted(parts);
    const conversationId = await conversationOf(first);
    const profileId = await profileOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    // Досье легло в саму вставку чата, а не правкой: ревизия привязки обращения не сдвигалась ни разу.
    expect((await prisma.customerInquiry.findFirstOrThrow({ where: { conversationId } })).bindingRevision).toBe(0n);
    expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: first } })).processingState).toBe("PLANNED");
    const identity = await prisma.contactIdentity.findMany({ where: { profileId: profileId! } });
    expect(identity.map(row => `${row.kind}:${row.trust}`)).toEqual(["IG_ID:TRANSPORT"]);
    // Касание и язык считает общий вход ядра (lib/inboundSideEffects.ts) — досье уже было.
    await vi.waitFor(async () => expect((await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId! } })).messagesIn).toBe(1));
  });

  it("два сообщения подряд в новом чате: одно досье, оба хода без удержания из-за досье", async () => {
    const customer = await coreCustomer();
    const [a, b] = await Promise.all([customer.send("Здравствуйте"), customer.send("Ищу двухкомнатную в Сино")]);
    const turns = await Promise.all([consumeCustomerInboxTicket(a), consumeCustomerInboxTicket(b)]);
    await consumed(a); await consumed(b);
    // Один чат на собеседника (второй билет мог уступить первому до привязки к чату).
    const chats = await prisma.botConversation.findMany({ where: { subscriberId: customer.peer }, select: { id: true } });
    expect(chats).toHaveLength(1);
    const conversationId = chats[0]!.id;
    if (!natives.includes(conversationId)) natives.push(conversationId);
    const profileId = await profileOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    for (const turn of turns) if (turn.status === "planned") await accepted(turn.partIds);
    expect(turns.some(turn => turn.status === "planned"), JSON.stringify(turns)).toBe(true);
    // Ни один ход не удержан из-за смены привязки (досье не менялось посреди хода).
    // Соседний ход мог уступить более новому сообщению (обычное правило ядра), но привязка чата не менялась ни разу.
    expect((await prisma.customerInquiry.findFirstOrThrow({ where: { conversationId } })).bindingRevision).toBe(0n);
    expect(await profileOf(conversationId)).toBe(profileId);
    expect(await prisma.contactIdentity.count({ where: { kind: "IG_ID", value: customer.peer } })).toBe(1);
  });

  it("ОБЯЗАТЕЛЬНЫЙ: старый чат без досье, ход открыт — ответ клиенту ушёл, досье появилось после хода", async () => {
    const customer = await coreCustomer();
    const first = await customer.send("Здравствуйте");
    await accepted(await plannedTurn(first));
    await consumed(first);
    const conversationId = await conversationOf(first);
    // Чат «из прошлого»: досье у него нет (так живут 1 123 чата прода).
    const early = await profileOf(conversationId);
    if (early) profiles.push(early);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: null } });

    const asked = await customer.send("Ищу 2-комнатную в Сино, бюджет 650 тыс");
    let during: Awaited<ReturnType<typeof syncConversationDossier>> | null = null;
    // Посреди хода (модель думает) приходит задание досье: оно обязано ждать, а не писать привязку.
    customer.onModel(async () => { during = await syncConversationDossier(conversationId); });
    const parts = await plannedTurn(asked);
    expect(during).toEqual({ status: "busy" });
    // Ответ ушёл, привязка за время хода не менялась.
    expect((await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: asked } })).processingState).toBe("PLANNED");
    expect(await profileOf(conversationId)).toBeNull();
    // Задание досье поставлено ходом и ждёт.
    expect(await prisma.backgroundJob.findUnique({ where: { dedupeKey: `${CONVERSATION_DOSSIER_JOB}:${conversationId}` } })).not.toBeNull();
    // Пока ответ не отправлен — всё ещё ждём.
    await consumed(asked);
    await expect(conversationDossierJob.run({ version: 1, conversationId }, {} as never)).rejects.toThrow(/turn_not_settled/);
    expect(await profileOf(conversationId)).toBeNull();
    // Ответ ушёл — задание привязывает досье.
    await accepted(parts);
    await conversationDossierJob.run({ version: 1, conversationId }, {} as never);
    const profileId = await profileOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
    // Повтор безопасен: та же привязка, без второго досье.
    await conversationDossierJob.run({ version: 1, conversationId }, {} as never);
    expect(await profileOf(conversationId)).toBe(profileId);
    expect(await prisma.contactIdentity.count({ where: { kind: "IG_ID", value: customer.peer } })).toBe(1);
  });

  it("контроль механизма: прямая запись привязки посреди хода удерживает ответ (поэтому досье ждёт конца хода)", async () => {
    const customer = await coreCustomer();
    const first = await customer.send("Здравствуйте");
    await accepted(await plannedTurn(first));
    await consumed(first);
    const conversationId = await conversationOf(first);
    const early = await profileOf(conversationId);
    if (early) profiles.push(early);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { contactProfileId: null } });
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

  it("сбой записи досье при создании чата не мешает ответу; досье догоняет после хода", async () => {
    const customer = await coreCustomer();
    vi.mocked(resolveContactProfile).mockRejectedValueOnce(new Error("synthetic dossier storage failure"));
    const first = await customer.send("Здравствуйте, продаю дом");
    const parts = await plannedTurn(first);
    await consumed(first); await accepted(parts);
    const conversationId = await conversationOf(first);
    expect(await profileOf(conversationId)).toBeNull();
    await conversationDossierJob.run({ version: 1, conversationId }, {} as never);
    const profileId = await profileOf(conversationId);
    expect(profileId).not.toBeNull();
    profiles.push(profileId!);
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

  it("рубильник выключен: новый чат ядра без досье, задание ничего не пишет, ответ уходит", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { chatDossierEnabled: false } });
    try {
      const customer = await coreCustomer();
      const first = await customer.send("Здравствуйте");
      const parts = await plannedTurn(first);
      await consumed(first); await accepted(parts);
      const conversationId = await conversationOf(first);
      expect(await profileOf(conversationId)).toBeNull();
      expect(await syncConversationDossier(conversationId)).toEqual({ status: "skipped", reason: "switch_off" });
      expect(await profileOf(conversationId)).toBeNull();
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { chatDossierEnabled: true } });
    }
  });
});
