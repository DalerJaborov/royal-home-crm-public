import { createHmac, randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Понимание оператора — настоящее (ai/operator/understand.ts), подменена только его модель: тест решает, что она ответит
// (по умолчанию null — запасные правила). Подмена через importOriginal: остальной модуль живой (audit:mocks).
const { understandModel } = vi.hoisted(() => ({ understandModel: vi.fn() }));
vi.mock("../src/ai/operator/understand.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/ai/operator/understand.js")>();
  return { ...actual, understandTurn: (input: Parameters<typeof actual.understandTurn>[0], state: Parameters<typeof actual.understandTurn>[1],
    ctx: Parameters<typeof actual.understandTurn>[2]) => actual.understandTurn(input, state, ctx, understandModel, 2000) };
});
import { prisma } from "../src/db.js";
import { encryptSecret } from "../src/crypto.js";
import { createCustomerAgentProviderSnapshot } from "../src/ai/customerAgentProviderConfig.js";
import { registerCurrentCustomerAgentRevision } from "../src/lib/customerAgentRegistration.js";
import { registerAuthenticatedMetaCustomerRequest, verifyAndRegisterMetaCustomerIssuer } from "../src/lib/customerIngressAuthority.js";
import { persistVerifiedCustomerIngressBatch } from "../src/lib/customerIngressProducer.js";
import { runCustomerDmAgentTurn } from "../src/lib/customerDmAgentTurn.js";
import { decodeCustomerOutboxPayload } from "../src/lib/customerOutbox.js";
import { ensureCustomerEndpoint } from "../src/lib/customerConversationScope.js";
import { CUSTOMER_LEAD_ONLY_INTAKE_JOB, LEAD_ONLY_OPERATOR_SILENT, planCustomerLeadOnlyTurn, runCustomerLeadOnlyIntake,
  sealCustomerLeadOnlyIntake } from "../src/lib/customerLeadOnlyCore.js";
import { customerLeadOnlyIntakeJob } from "../src/jobs/customerLeadOnlyIntake.js";
import { noteLeadOnlyNewPhone } from "../src/lib/leadOnlyHandover.js";
import { LEAD_ONLY_DEFAULTS } from "../src/ai/leadOnlyMode.js";
import { initialOperatorState } from "../src/ai/operator/decide.js";
import { serializeOperatorState } from "../src/ai/operator/state.js";
import { decryptSecret } from "../src/crypto.js";
import { ensureScopedBotConversation } from "../src/lib/customerConversationScope.js";
import { drainBackgroundTasks } from "../src/lib/shutdownState.js";
import { waitFor } from "./helpers/waitFor.js";
import { ACK_REACTION_HELD } from "../src/ai/ackTurnDoor.js";
import { OPT_OUT_QUIET } from "../src/lib/customerDmAgentTurn.js";
import { OPT_OUT_REPLY_LINES } from "../src/lib/optOutPhrases.js";
import { initiativeOptedOut } from "../src/lib/customerOptOut.js";
import { hasOptedOutOfContact } from "../src/lib/robotCallPolicy.js";
import { AI_HARD_LIMIT_MULTIPLIER, AI_TURNS_PER_DAY_STRANGER, dushanbeDayKey } from "../src/lib/aiDailyBudget.js";

/**
 * ОПЕРАТОР ПРИЁМА ЗАЯВОК НА НАСТОЯЩЕМ ПУТИ ЯДРА (этап 1.2): подписанный вход → билет → ход ядра (lib/customerDmAgentTurn.ts)
 * → оператор (lib/customerLeadOnlyCore.ts → ai/operator) → план ответа в P12 и задание заявки. Цепочки случаев SPEC 3, 4, 6, 10,
 * 15 с памятью между ходами. Внешний HTTP подменён (Gemini — синтетический адрес): ход модели ядра в режиме не должен
 * начаться ни разу. Сценарии прежних шаблонов режима (lead-only-mode-core-postgres) удалены вместе с шаблонами.
 */
const EMPTY_ANSWER = { role: "none", roleQuote: "", question: "none", aboutThisProperty: false, rooms: "", district: "", budget: "", area: "",
  floor: "", renovation: "", price: "", units: "", callbackWhen: "", callbackQuote: "", textOnly: false, noCall: false, language: "none",
  bargain: false, rude: false, botQuestion: false, offTopic: false, complaint: false, jobPosition: "", outsidePlace: "" };
const accounts: string[] = [], events: string[] = [], clientIds: string[] = [], nativeExtra: string[] = [];
const cohortId = randomUUID(), apiKey = "synthetic-lead-only-core-key";
const allowed: Array<{ surface: "dm"; channel: "INSTAGRAM" | "WHATSAPP"; endpointScopeId: string }> = [];
let revisionId: string, dnsLookup: ReturnType<typeof vi.spyOn>;
let waPeerCounter = Math.floor(Math.random() * 900000);
let settingsBefore: Record<string, unknown>, policyBefore: Awaited<ReturnType<typeof prisma.customerRuntimePolicy.findUniqueOrThrow>>;
let savedRollout: unknown;
let ownerId: string, propertyId: string, propertyShortId: number;
// Ядро держит ровно один номер WhatsApp компании: все сценарии WhatsApp идут через один аккаунт.
let waAccount: { id: string; externalId: string; secret: string; token: string } | null = null;

async function coreFixture(text: string, channel: "INSTAGRAM" | "WHATSAPP", igAttachments?: unknown[]) {
  let id = randomUUID(), externalId = `synthetic-lead-only-${id}`, secret = `synthetic-lead-only-secret-${id}`, token = `synthetic-lead-only-token-${id}`;
  if (channel === "WHATSAPP" && waAccount) ({ id, externalId, secret, token } = waAccount);
  else {
    await prisma.messengerAccount.create({ data: { id, channel, externalId, username: `synthetic_lead_only_${id.replaceAll("-", "")}`,
      title: "Synthetic lead-only core", enabled: true, token: encryptSecret(token), appSecret: encryptSecret(secret) } });
    accounts.push(id);
    if (channel === "WHATSAPP") waAccount = { id, externalId, secret, token };
  }
  const peer = channel === "WHATSAPP" ? `992917${String(++waPeerCounter).padStart(6, "0")}` : `synthetic-lead-only-peer-${id}`;
  const endpoint = await prisma.$transaction(tx => ensureCustomerEndpoint(tx, { channel, subscriberId: peer, accountId: id, accountExternalId: externalId }));
  if (!allowed.some(value => value.endpointScopeId === endpoint.endpointScopeId)) allowed.push({ surface: "dm", channel, endpointScopeId: endpoint.endpointScopeId });
  await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=${JSON.stringify({ version: 1, cohortId,
    candidateRevisionId: revisionId, percentBasisPoints: 10_000, allowed })}::jsonb WHERE "id"='singleton'`;
  const eventId = randomUUID();
  const body = channel === "INSTAGRAM" ? { object: "instagram", entry: [{ id: externalId, messaging: [{
    sender: { id: peer }, recipient: { id: externalId }, timestamp: Date.now(),
    // Пересланный пост Instagram приходит без поля text, только вложением (прод 21.11.2026, 6a122f7a).
    message: { mid: eventId, ...(igAttachments ? { attachments: igAttachments } : { text }) } }] }] }
    : { object: "whatsapp_business_account", entry: [{ id: externalId, changes: [{ field: "messages", value: {
      metadata: { phone_number_id: externalId, display_phone_number: "+992 918 999 999" }, contacts: [{ wa_id: peer, profile: { name: "Synthetic customer" } }],
      messages: [{ from: peer, id: eventId, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }] };
  const rawBody = Buffer.from(JSON.stringify(body));
  const request = { rawBody, get: () => `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}` };
  registerAuthenticatedMetaCustomerRequest(request);
  const stored = await persistVerifiedCustomerIngressBatch(request);
  if (stored.status !== "persisted") throw new Error(`not persisted: ${JSON.stringify(stored)}`);
  expect(await verifyAndRegisterMetaCustomerIssuer(request, { channel, accountId: id, accountExternalId: externalId })).toBe(true);
  const eventKey = stored.tickets[0].eventKey; events.push(eventKey);
  const io: string[] = [], bodies: Array<{ tools?: Array<{ functionDeclarations?: Array<{ name: string }> }> }> = [];
  let replies: unknown[][] = [[{ text: JSON.stringify({ kind: "reply", refs: [], social: "greet", question: "budget" }) }]], generated = 0;
  // Пятое ревью: действие посреди хода (например, режим включили, пока модель думала) — перед ответом модели номер N.
  let beforeGenerate: ((round: number) => Promise<void>) | null = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    // Ядро читает ник отправителя Instagram (защита от собственного аккаунта).
    if (u.origin === "https://synthetic-lead-only-instagram.invalid" && u.pathname === `/v23.0/${peer}` && (init?.method ?? "GET") === "GET") {
      io.push("profile"); return new Response(JSON.stringify({ id: peer, username: "synthetic_lead_only_customer" }));
    }
    // Реакция Instagram на «ок / спасибо» (26.11.2026): sender_action react — жест, не сообщение.
    if (u.origin === "https://synthetic-lead-only-instagram.invalid" && u.pathname.endsWith("/me/messages") && init?.method === "POST") {
      const sent = JSON.parse(String(init.body)) as { sender_action?: string; payload?: { message_id?: string; reaction?: string } };
      if (sent.sender_action === "react") { io.push(`react:${sent.payload?.reaction}:${sent.payload?.message_id}`); return new Response("{}"); }
    }
    if (u.origin !== "https://synthetic-lead-only-gemini.invalid" || init?.method !== "POST") throw new Error(`Unexpected HTTP ${u.origin}${u.pathname}`);
    if (u.pathname.endsWith(":countTokens")) { io.push("count"); return new Response(JSON.stringify({ totalTokens: 1000 })); }
    if (u.pathname.endsWith(":generateContent")) {
      // Фоновые разборы карточки после заявки прошлого сценария тоже ходят сюда: им пустой ответ, ходу ядра — заданный.
      if (!String(init.body).includes("serverSurface")) {
        io.push("background");
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "{}" }] }, finishReason: "STOP" }] }));
      }
      io.push("generate"); bodies.push(JSON.parse(String(init.body)));
      if (beforeGenerate) await beforeGenerate(generated);
      const parts = replies[generated++];
      if (!parts) throw new Error("Unexpected extra model round");
      return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 30, thoughtsTokenCount: 0, cachedContentTokenCount: 0 } }));
    }
    throw new Error("Unqualified synthetic endpoint");
  }));
  return { eventKey, peer, endpoint, io, bodies, setReplies(value: unknown[][]) { replies = value; generated = 0; },
    onGenerate(hook: (round: number) => Promise<void>) { beforeGenerate = hook; },
    /** Следующее подписанное сообщение того же собеседника (Instagram или WhatsApp). */
    async receive(nextText: string, nextAttachments?: unknown[]): Promise<string> {
      const nextBody = channel === "INSTAGRAM" ? { object: "instagram", entry: [{ id: externalId, messaging: [{ sender: { id: peer }, recipient: { id: externalId },
        timestamp: Date.now(), message: { mid: randomUUID(), ...(nextAttachments ? { attachments: nextAttachments } : { text: nextText }) } }] }] }
        : { object: "whatsapp_business_account", entry: [{ id: externalId, changes: [{ field: "messages", value: {
          metadata: { phone_number_id: externalId, display_phone_number: "+992 918 999 999" }, contacts: [{ wa_id: peer, profile: { name: "Synthetic customer" } }],
          messages: [{ from: peer, id: randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: nextText } }] } }] }] };
      const raw = Buffer.from(JSON.stringify(nextBody));
      const next = { rawBody: raw, get: () => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` };
      registerAuthenticatedMetaCustomerRequest(next);
      const saved = await persistVerifiedCustomerIngressBatch(next);
      if (saved.status !== "persisted") throw new Error("next input not persisted");
      expect(await verifyAndRegisterMetaCustomerIssuer(next, { channel, accountId: id, accountExternalId: externalId })).toBe(true);
      events.push(saved.tickets[0].eventKey); return saved.tickets[0].eventKey;
    } };
}
async function plannedText(eventKey: string): Promise<string> {
  const result = await runCustomerDmAgentTurn(eventKey);
  expect(result.status, JSON.stringify(result)).toBe("planned");
  if (result.status !== "planned") throw new Error(JSON.stringify(result));
  const part = await prisma.customerOutboxPart.findUniqueOrThrow({ where: { id: result.partIds[0] } });
  await prisma.backgroundJob.updateMany({ where: { dedupeKey: `customer-outbox-dispatch:${part.id}` }, data: { runAt: new Date("2099-01-01") } });
  const payload = decodeCustomerOutboxPayload(part);
  return payload.kind === "text" ? payload.text : "";
}

beforeAll(async () => {
  dnsLookup = vi.spyOn(dns, "lookup").mockImplementation((async () => { throw Error("Unexpected external DNS"); }) as typeof dns.lookup);
  settingsBefore = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { botEnabled: true, metaEnabled: true,
    botInstagramEnabled: true, botWhatsappEnabled: true, geminiApiKey: true, geminiApiKey2: true, geminiApiKeysExtra: true,
    botLeadOnlyMode: true, botUseWhatsappNumber: true, botMaxPhoneAsks: true, botHotIntentHandover: true,
    workHoursStart: true, workHoursEnd: true, botCanRequestCallback: true, botCanAskOwner: true, botCanBookShowings: true,
    botSpamFilterEnabled: true } });
  policyBefore = await prisma.customerRuntimePolicy.findUniqueOrThrow({ where: { id: "singleton" } });
  const [row] = await prisma.$queryRaw<Array<{ rolloutConfig: unknown }>>`SELECT "rolloutConfig" FROM "CustomerRuntimePolicy" WHERE "id"='singleton'`;
  savedRollout = row.rolloutConfig;
  await prisma.settings.update({ where: { id: "singleton" }, data: { botEnabled: true, metaEnabled: true, botInstagramEnabled: true,
    botWhatsappEnabled: true, geminiApiKey: encryptSecret(apiKey), geminiApiKey2: null, geminiApiKeysExtra: [],
    workHoursStart: "00:00", workHoursEnd: "24:00" } });
  vi.stubEnv("IG_PROXY_URL", "https://synthetic-lead-only-instagram.invalid"); vi.stubEnv("IG_PROXY_KEY", "");
  vi.stubEnv("GEMINI_PROXY_URL", "https://synthetic-lead-only-gemini.invalid"); vi.stubEnv("GEMINI_PROXY_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", apiKey); vi.stubEnv("GEMINI_API_KEY_2", "");
  vi.stubEnv("BOT_PROPERTY_CONTEXT_ENABLED", "0"); vi.stubEnv("CUSTOMER_PROPERTY_MEDIA_EXECUTION_MODE", "OFF");
  revisionId = (await registerCurrentCustomerAgentRevision(createCustomerAgentProviderSnapshot())).id;
  await prisma.customerRuntimePolicy.update({ where: { id: "singleton" }, data: {
    contractVersion: "scoped", rolloutMode: "ACTIVE", activeAgentRevisionId: revisionId, capabilities: { publicRead: true } } });
  ownerId = (await prisma.agent.create({ data: { fullName: `Хозяин ядра ${cohortId.slice(0, 8)}`, phone: `+992908${Date.now().toString().slice(-6)}`,
    role: "AGENT", passwordHash: "x" } })).id;
  const property = await prisma.property.create({ data: { title: "Lead-only core property", type: "APARTMENT", status: "AVAILABLE",
    publishedOnSite: true, price: 520000, currency: "TJS", rooms: 2, areaSqm: 60, condition: "GOOD", assignedAgentId: ownerId } });
  propertyId = property.id; propertyShortId = property.shortId;
});
beforeEach(async () => {
  // Фоновые разборы карточки после заявки прошлого сценария (card-fill и т. п.) не должны попасть в подмену этого.
  await drainBackgroundTasks(5000);
  await prisma.settings.update({ where: { id: "singleton" }, data: { botLeadOnlyMode: true, botUseWhatsappNumber: true, botMaxPhoneAsks: 2,
    botHotIntentHandover: true, botSpamFilterEnabled: true } });
});
afterAll(async () => {
  dnsLookup?.mockRestore(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await drainBackgroundTasks(2000);
  try {
    const parts = await prisma.customerOutboxPart.findMany({ where: { ticketEventKey: { in: events } }, select: { id: true } });
    const natives = await prisma.customerPropertyIngressTicket.findMany({ where: { eventKey: { in: events } }, select: { conversationId: true } });
    const nativeIds = [...natives.flatMap(row => row.conversationId ? [row.conversationId] : []), ...nativeExtra];
    const linked = await prisma.botConversation.findMany({ where: { id: { in: nativeIds } }, select: { clientId: true } });
    clientIds.push(...linked.flatMap(row => row.clientId ? [row.clientId] : []));
    await prisma.backgroundJob.deleteMany({ where: { dedupeKey: { in: [...events.map(key => `customer-inbox-consume:${key}`),
      ...events.map(key => `${CUSTOMER_LEAD_ONLY_INTAKE_JOB}:${key}`), ...events.map(key => `${CUSTOMER_LEAD_ONLY_INTAKE_JOB}:${key}:note`),
      ...parts.map(row => `customer-outbox-dispatch:${row.id}`)] } } });
    await prisma.customerDeliveryAttempt.deleteMany({ where: { partId: { in: parts.map(row => row.id) } } });
    await prisma.customerOutboxPart.deleteMany({ where: { id: { in: parts.map(row => row.id) } } });
    await prisma.customerPropertyIngressTicket.deleteMany({ where: { eventKey: { in: events } } });
    await prisma.customerInquiry.deleteMany({ where: { conversationId: { in: nativeIds } } });
    await prisma.botConversation.deleteMany({ where: { id: { in: nativeIds } } });
    await prisma.outboundShieldState.deleteMany({ where: { endpointScope: { messengerAccountId: { in: accounts } } } });
    await prisma.customerEndpointScope.deleteMany({ where: { messengerAccountId: { in: accounts } } });
    await prisma.messengerAccount.deleteMany({ where: { id: { in: accounts } } });
    await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
    await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
    await prisma.property.deleteMany({ where: { id: propertyId } });
    await prisma.agent.deleteMany({ where: { id: ownerId } });
  } finally {
    await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
    await prisma.customerRuntimePolicy.update({ where: { id: "singleton" }, data: { contractVersion: policyBefore.contractVersion,
      rolloutMode: policyBefore.rolloutMode, capabilities: policyBefore.capabilities!, activeAgentRevisionId: policyBefore.activeAgentRevisionId } });
    if (savedRollout === null) await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=NULL WHERE "id"='singleton'`;
    else await prisma.$executeRaw`UPDATE "CustomerRuntimePolicy" SET "rolloutConfig"=${JSON.stringify(savedRollout)}::jsonb WHERE "id"='singleton'`;
  }
});

async function conversationOf(eventKey: string): Promise<string> {
  const ticket = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey }, select: { conversationId: true } });
  if (!ticket.conversationId) throw new Error("ticket without conversation");
  return ticket.conversationId;
}
/** Ответ хода «ушёл» (как после отправки): следующий ход видит его в памяти, задание заявки может работать. */
async function settle(eventKey: string): Promise<void> {
  await prisma.customerOutboxPart.updateMany({ where: { ticketEventKey: eventKey }, data: { status: "ACCEPTED", projectionRecordedAt: new Date(), acceptedAt: new Date() } });
}
async function silent(eventKey: string): Promise<void> {
  expect(await runCustomerDmAgentTurn(eventKey)).toEqual({ status: "held", reason: LEAD_ONLY_OPERATOR_SILENT });
}
const intakeJob = (eventKey: string, note = false) =>
  prisma.backgroundJob.findUnique({ where: { dedupeKey: `${CUSTOMER_LEAD_ONLY_INTAKE_JOB}:${eventKey}${note ? ":note" : ""}` } });
/** Модель ответа ядра в режиме не звалась ни разу: её ход всегда начинается с подсчёта токенов и идёт с serverSurface. */
function coreModelUntouched(f: { io: string[] }): void {
  expect(f.io.filter(entry => entry === "count" || entry === "generate")).toEqual([]);
}
async function operatorStateOf(conversationId: string): Promise<Record<string, unknown>> {
  const row = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { leadOnlyPending: true } });
  return (row.leadOnlyPending ?? {}) as Record<string, unknown>;
}

describe("оператор приёма заявок на настоящем пути ядра (этап 1.2)", () => {
  beforeEach(() => { understandModel.mockReset(); understandModel.mockResolvedValue(null); });

  it("случай 3, WhatsApp: заявка в этот же ход и вопрос о деталях; ответ — заметка; модель ядра не звалась; память v2 переживает приём", async () => {
    const f = await coreFixture("Хочу продать квартиру, 2 комнаты", "WHATSAPP");
    // 24.11.2026: роль и суть (комнаты) есть — заявка сразу; срок звонка не называем (владелец 22.11.2026).
    expect(await plannedText(f.eventKey)).toBe("Поможем с продажей, комиссия агентства 2%. Спасибо, передаю специалисту, он с вами свяжется, " +
      "а пока можете рассказать о квартире: район, сколько комнат и цену.");
    const lead = await intakeJob(f.eventKey);
    expect(lead?.payload).toMatchObject({ scenario: "seller", propertyId: null });
    const sealed = JSON.parse(decryptSecret((lead!.payload as { sealed: string }).sealed)) as { phone: string; note: string };
    expect(sealed.phone).toContain(f.peer.slice(-9));
    expect(sealed.note).toContain("Хочет продать");
    // Номер — только в зашифрованной части задания (перенесено из lead-only-mode-core-postgres, ревью 13.11, №8).
    expect(JSON.stringify(lead!.payload)).not.toContain(f.peer.slice(-9));
    await settle(f.eventKey);
    expect(await runCustomerLeadOnlyIntake(lead!.payload)).toEqual({ status: "accepted" });
    // Повтор задания безопасен: карточка уже есть — второй карточки нет (перенесено оттуда же).
    expect(await runCustomerLeadOnlyIntake(lead!.payload)).toEqual({ status: "accepted", reason: "card_exists" });
    const conversationId = await conversationOf(f.eventKey);
    // П6: приём заявки стирает только прежнюю память (версия 1), память оператора остаётся с «заявка принята».
    expect(await operatorStateOf(conversationId)).toMatchObject({ version: 2, role: "seller", leadAccepted: true, step: "done" });
    const second = await f.receive("Сино, 3 комнаты, 5 этаж, 80 кв, ремонт есть, 90 000$");
    expect(await plannedText(second)).toBe("Передал специалисту.");
    const note = await intakeJob(second, true);
    expect(note?.payload).toMatchObject({ scenario: "note" });
    await settle(second);
    expect(await runCustomerLeadOnlyIntake(note!.payload)).toEqual({ status: "noted" });
    const third = await f.receive("ок");
    // 26.11.2026: «ок» после «Передал агенту.» решает дверь до оператора (ai/ackTurnDoor.ts) — реакция, без текста.
    expect(await runCustomerDmAgentTurn(third)).toEqual({ status: "held", reason: ACK_REACTION_HELD });
    expect(await prisma.customerOutboxPart.count({ where: { ticketEventKey: third } })).toBe(0);
    coreModelUntouched(f);
    const conv = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { clientId: true } });
    clientIds.push(conv.clientId!);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: conv.clientId! } })).kind).toBe("SELLER");
  });

  it("случай 4, WhatsApp: «С 11 до 2.30 удобно» после заявки — время агенту заметкой, клиенту — его же время без нашего срока", async () => {
    const f = await coreFixture("Продать недвижимость, 3 комнаты", "WHATSAPP");
    expect(await plannedText(f.eventKey)).toContain("а пока можете");
    await settle(f.eventKey);
    const second = await f.receive("С 11 до 2.30 удобно");
    // Пожелание клиента повторяем его словами (живая находка 33, 25.11.2026); своего срока бот не называет.
    // Часы не досчитываем: «с 11 до 2:30» — слова клиента (ревью #425).
    expect(await plannedText(second)).toBe("Записал для специалиста удобное вам время: «с 11 до 2:30».");
    expect((await intakeJob(second, true))?.payload).toMatchObject({ scenario: "note" });
    coreModelUntouched(f);
  });

  it("случай 6, WhatsApp по-таджикски: покупатель — заявка сразу, ответ «2 хонага…» — «Ба мутахассис расондам.», без списка", async () => {
    understandModel.mockImplementation(async (request: { user: string }) => {
      const current = (JSON.parse(request.user) as { currentClientMessage: string }).currentClientMessage;
      return current.startsWith("Хона") ? { ...EMPTY_ANSWER, role: "buyer", roleQuote: "Хона мехарам", district: "Сино", language: "tg" } : null;
    });
    // 24.11.2026: роль и район — суть есть, заявка сразу (голая роль сначала получила бы вопрос по сути).
    const f = await coreFixture("Хона мехарам дар Сино", "WHATSAPP");
    const first = await plannedText(f.eventKey);
    expect(first).toContain("ба мутахассис мерасонам");
    expect(first).toContain("чанд ҳуҷра ва то чанд пул");
    expect((await intakeJob(f.eventKey))?.payload).toMatchObject({ scenario: "buyer", propertyId: null });
    await settle(f.eventKey);
    const second = await f.receive("2 хонага, ремонт, 700 ҳазор");
    const text = await plannedText(second);
    expect(text).toBe("Ба мутахассис расондам.");
    expect(text).not.toMatch(/№|https?:/u);
    coreModelUntouched(f);
  });

  it("случай 10, Instagram, реклама объекта: объект и цена из базы + предложение звонка (без просьбы номера, 21.11.2026); номер — заявка агенту-хозяину объекта", async () => {
    const f = await coreFixture("Сколько стоят ваши услуги?", "INSTAGRAM");
    // Объект рекламы — запасной фокус оператора (BotConversation.adPropertyId), которого прежде у ядра не было. Диалог
    // заводим заранее той же дверью, что ядро (метку рекламы пишет вход вебхука первым касанием).
    const { subscriberId: _peer, ...transport } = f.endpoint;
    const conversationId = (await prisma.$transaction(tx => ensureScopedBotConversation(tx, { channel: "INSTAGRAM", subscriberId: f.peer, transport }))).id;
    nativeExtra.push(conversationId);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { adPropertyId: propertyId, adTopic: "property" } });
    // 24.11.2026 (находка 17, 71178348): вопрос об услугах — ответ об услугах, а не цена объекта.
    expect(await plannedText(f.eventKey)).toBe("Для покупателя наши услуги бесплатны. " +
      "Если хотите, специалист позвонит, всё подробно расскажет и покажет.");
    await settle(f.eventKey);
    const second = await f.receive("918 22 33 47");
    // Аудит личек 09.12.2026, класс 1: голый номер цену не спрашивает — строки объекта с ценой нет, заявка по объекту есть.
    expect(await plannedText(second)).toBe("Спасибо, номер получил, специалист вам позвонит.");
    const lead = await intakeJob(second);
    expect(lead?.payload).toMatchObject({ scenario: "property", propertyId });
    await settle(second);
    expect(await runCustomerLeadOnlyIntake(lead!.payload)).toEqual({ status: "accepted" });
    const conv = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { clientId: true } });
    clientIds.push(conv.clientId!);
    const client = await prisma.client.findUniqueOrThrow({ where: { id: conv.clientId! } });
    expect(client.assignedAgentId).toBe(ownerId);
    coreModelUntouched(f);
    // Живой случай 26.11.2026 (Instagram): после «номер получил» клиент пишет «Ок» — ни текста (раньше оператор писал
    // «Ваша заявка у специалиста, он с вами свяжется.»), ни понимания моделью; одна реакция «love» на это сообщение.
    understandModel.mockClear();
    const ack = await f.receive("Ок");
    expect(await runCustomerDmAgentTurn(ack)).toEqual({ status: "held", reason: ACK_REACTION_HELD });
    expect(await prisma.customerOutboxPart.count({ where: { ticketEventKey: ack } })).toBe(0);
    expect(understandModel).not.toHaveBeenCalled();
    await waitFor(async () => f.io.some(entry => entry.startsWith("react:love:")), { timeoutMs: 5000, label: "реакция Instagram" });
    expect(f.io.filter(entry => entry.startsWith("react:"))).toHaveLength(1);
    // «Пока» и «Рахмат, худо ҳофиз» — тоже реакция; вопрос — снова обычный ход оператора.
    const bye = await f.receive("Рахмат, худо ҳофиз");
    expect(await runCustomerDmAgentTurn(bye)).toEqual({ status: "held", reason: ACK_REACTION_HELD });
    const question = await f.receive("Ок, а когда позвонят?");
    expect((await runCustomerDmAgentTurn(question)).status).not.toBe("held");
    coreModelUntouched(f);
  });

  it("случай 15, WhatsApp: «Мефурушам» → продавец; «Я хочу продоват свою квартиру» — роль не теряется, вопроса покупателю нет, «заявка у агента»", async () => {
    const f = await coreFixture("Мефурушам", "WHATSAPP");
    const first = await plannedText(f.eventKey);
    expect(first).toContain("комиссияи агентӣ 2%");
    // 24.11.2026: голая роль — вопрос по сути, заявка на ответ (владелец 22.11.2026).
    expect(await intakeJob(f.eventKey)).toBeNull();
    await settle(f.eventKey);
    const answer = await f.receive("Сино, 2 хона");
    expect(await plannedText(answer)).toMatch(/WhatsApp/u);
    await settle(answer);
    const second = await f.receive("Я хочу продоват свою квартиру");
    // 20.11.2026: после заявки не тишина — «Ваша заявка у агента…» (язык разговора — по последним словам клиента).
    expect(await plannedText(second)).toMatch(/^(?:Ваша заявка у специалиста, он с вами свяжется\.|Дархостатон назди мутахассис аст, ӯ бо шумо тамос мегирад\.)$/u);
    expect(await operatorStateOf(await conversationOf(f.eventKey))).toMatchObject({ version: 2, role: "seller", leadAccepted: true });
    coreModelUntouched(f);
  });

  it("прод 21.11, 6a122f7a: новый клиент первым сообщением переслал пост без слов (сервер чужим шумом не признал) — вопрос «купить или продать?»", async () => {
    const share = (id: string) => [{ type: "ig_post", payload: { url: `https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=${id}&signature=synthetic`,
      ig_post_media_id: id, title: "Продаётся 2-комнатная квартира, цена 500 000 сомони" } }];
    const f = await coreFixture("", "INSTAGRAM", share("18000000000000001"));
    // Язык разговора неизвестен, вложение — пересланный пост: таджикский (SPEC, случай 20). Без «Спасибо, получил», без номера.
    expect(await plannedText(f.eventKey)).toBe("Шумо хона мехаред ё мефурӯшед?");
    expect(await operatorStateOf(await conversationOf(f.eventKey))).toMatchObject({ role: "unknown", step: "role", asked: { role: 1, phone: 0 } });
    // ГОНКА (слепое ревью #371): второй пост через секунду, вопрос на первый ещё в очереди отправки (READY, не доставлен — память
    // ядра его не видит). Счётчик вопроса о роли учитывает и очередь: второй раз вопрос не звучит — тишина, как у повтора.
    const queued = await prisma.customerOutboxPart.findMany({ where: { ticketEventKey: f.eventKey }, select: { status: true } });
    expect(queued.map(part => part.status)).toEqual(["READY"]);
    await silent(await f.receive("", share("18000000000000002")));
    expect(await operatorStateOf(await conversationOf(f.eventKey))).toMatchObject({ asked: { role: 1 } });
    coreModelUntouched(f);
  });

  it("чужой шум (сервер доказал: поиск «такого нет», CDN Meta, подпись не о жилье) при выключенном фильтре спама — тишина и на первый пост", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { botSpamFilterEnabled: false } });
    const f = await coreFixture("", "INSTAGRAM", [{ type: "ig_post", payload: {
      url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=18000000000000003&signature=synthetic", ig_post_media_id: "18000000000000003" } }]);
    await silent(f.eventKey);
    coreModelUntouched(f);
  });

  it("сбой понимания (модель бросает): запасные правила оператора, свободная модель ядра не вызывается", async () => {
    understandModel.mockRejectedValue(new Error("model down"));
    const f = await coreFixture("Салом", "INSTAGRAM");
    expect(await plannedText(f.eventKey)).toBe("Ассалому алайкум! Шумо хона мехаред ё мефурӯшед?");
    coreModelUntouched(f);
  });
});

describe("ревью 19.11: недостающие тесты подключения ядра", () => {
  beforeEach(() => { understandModel.mockReset(); understandModel.mockResolvedValue(null); });
  const phone9 = () => `93${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

  it("Т1: режим выключен — прежний путь ядра (модель ответа зовётся), оператор не вызывается, задания заявки нет", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { botLeadOnlyMode: false } });
    const f = await coreFixture("Хочу продать квартиру", "WHATSAPP");
    await runCustomerDmAgentTurn(f.eventKey);
    expect(f.io).toContain("count");
    expect(understandModel).not.toHaveBeenCalled();
    expect(await intakeJob(f.eventKey)).toBeNull();
  });

  it("Т2: Instagram — условия и один вопрос по делу (номер не первым ответом, SPEC п. 8), номер следующим ходом, заявка продавца", async () => {
    const f = await coreFixture("Хочу продать квартиру", "INSTAGRAM");
    expect(await plannedText(f.eventKey)).toBe("Поможем с продажей, комиссия агентства 2%. Напишите, что продаёте и в каком районе, всё расскажем.");
    expect(await intakeJob(f.eventKey)).toBeNull();
    await settle(f.eventKey);
    const second = await f.receive("918 22 33 49");
    // Вопрос о деталях уже звучал первым ответом — строка заявки его не повторяет.
    expect(await plannedText(second)).toBe("Спасибо, номер получил, специалист вам позвонит.");
    expect((await intakeJob(second))?.payload).toMatchObject({ scenario: "seller", propertyId: null });
    coreModelUntouched(f);
  });

  it("Т3: задание заявки ждёт ответ хода; последняя попытка (force) заводит заявку; нечитаемые данные — тревога, не тихий пропуск", async () => {
    const f = await coreFixture("Хочу продать квартиру, 2 комнаты", "WHATSAPP");
    await plannedText(f.eventKey);
    const job = await intakeJob(f.eventKey);
    expect(await runCustomerLeadOnlyIntake(job!.payload)).toEqual({ status: "wait", reason: "turn_not_settled" });
    await customerLeadOnlyIntakeJob.onGiveUp(customerLeadOnlyIntakeJob.schema.parse(job!.payload));
    const conv = await prisma.botConversation.findUniqueOrThrow({ where: { id: await conversationOf(f.eventKey) }, select: { clientId: true } });
    expect(conv.clientId).not.toBeNull();
    clientIds.push(conv.clientId!);
    const garbage = { ...(job!.payload as Record<string, unknown>), eventKey: "e".repeat(64), sealed: "не-шифр" };
    expect(await runCustomerLeadOnlyIntake(garbage)).toEqual({ status: "notified", reason: "unsealed" });
  });

  it("Р14: память изменил параллельный ход, пока этот ждал модель понимания — решение не пишется, ход решается заново, одна заявка", async () => {
    const f = await coreFixture("Хочу продать квартиру, 2 комнаты", "WHATSAPP");
    understandModel.mockImplementationOnce(async () => {
      const ticket = await prisma.customerPropertyIngressTicket.findUniqueOrThrow({ where: { eventKey: f.eventKey }, select: { conversationId: true } });
      await prisma.botConversation.update({ where: { id: ticket.conversationId! }, data: { leadOnlyPending: serializeOperatorState(initialOperatorState()) as object } });
      return null;
    });
    expect(await plannedText(f.eventKey)).toContain("Поможем с продажей");
    expect(understandModel).toHaveBeenCalledTimes(2);
    expect(await prisma.customerOutboxPart.count({ where: { ticketEventKey: f.eventKey } })).toBe(1);
    expect(await prisma.backgroundJob.count({ where: { dedupeKey: `${CUSTOMER_LEAD_ONLY_INTAKE_JOB}:${f.eventKey}` } })).toBe(1);
  });

  it("Р6: вакансия в режиме — ход доходит до пути рекрутёра (модель ядра), оператор не отвечает и помнит роль", async () => {
    const before = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { botCanHandleVacancies: true } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { botCanHandleVacancies: true } });
    try {
      const f = await coreFixture("Вакансия SMM-специалиста ещё актуальна?", "INSTAGRAM");
      await runCustomerDmAgentTurn(f.eventKey);
      expect(f.io).toContain("count");
      expect(await operatorStateOf(await conversationOf(f.eventKey))).toMatchObject({ version: 2, role: "job" });
      expect(await intakeJob(f.eventKey)).toBeNull();
    } finally { await prisma.settings.update({ where: { id: "singleton" }, data: before }); }
  });

  it("Р4: карточка без живого агента — «Записали, увидит сотрудник» (разбор 23.11), пометка и сигнал руководству (ядро)", async () => {
    const peer = `operator-noagent-${randomUUID()}`;
    const client = await prisma.client.create({ data: { fullName: "Клиент оператора без агента", phone: `+992${phone9()}`, source: "INSTAGRAM" } });
    clientIds.push(client.id);
    const conv = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: peer, messages: [], clientId: client.id } });
    nativeExtra.push(conv.id);
    const plan = await planCustomerLeadOnlyTurn({ config: { ...LEAD_ONLY_DEFAULTS, enabled: true, workHoursStart: "00:00", workHoursEnd: "24:00" },
      channel: "INSTAGRAM", peer, conversationId: conv.id, eventKey: "a".repeat(64), inputText: "Сино, 3 комнаты, 5 этаж", focusPropertyId: null,
      turns: [], model: async () => null });
    expect(plan?.text).toBe("Записали, ваше сообщение увидит сотрудник.");
    expect(plan?.signal).toEqual({ kind: "follow_up" });
    expect(plan?.intakes[0]).toMatchObject({ scenario: "note" });
  });

  it("расхождение №2 (20.11): жалоба до заявки — «Ваше сообщение увидит руководитель.» и сигнал руководству через ход ядра", async () => {
    const f = await coreFixture("По этим номерам никто не отвечает", "INSTAGRAM");
    expect(await plannedText(f.eventKey)).toBe("Ваше сообщение увидит руководитель.");
    const conversationId = await conversationOf(f.eventKey);
    // Сигнал идёт фоном из самого хода (lib/customerDmAgentTurn.ts, plan.signal): ждём строку очереди руководства.
    const alerts = await waitFor(async () => {
      const rows = await prisma.pendingDirectorAlert.findMany({ where: { tag: `client-waiting-${conversationId}` }, select: { title: true, urgent: true } });
      return rows.length ? rows : null;
    }, { label: "сигнал руководству по жалобе (ядро)", timeoutMs: 5000 });
    expect(alerts).toEqual([{ title: "💬 Жалоба клиента", urgent: false }]);
    await prisma.pendingDirectorAlert.deleteMany({ where: { tag: `client-waiting-${conversationId}` } });
  });

  it("Т6: приём заявки (acceptLead) стирает память версии 1, а память оператора (версия 2) сохраняет с «заявка принята»", async () => {
    const seed = await coreFixture("Салом", "WHATSAPP");
    const { subscriberId: _peer, ...transport } = seed.endpoint;
    for (const [memory, expected] of [[{ version: 1, scenario: "seller", propertyId: null, askedAt: new Date().toISOString() }, null],
      [serializeOperatorState({ ...initialOperatorState(), role: "seller", language: "tg" }), { version: 2, role: "seller", language: "tg", leadAccepted: true, step: "done" }]] as const) {
      const peer = `992915${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
      const conversation = await prisma.$transaction(tx => ensureScopedBotConversation(tx, { channel: "WHATSAPP", subscriberId: peer, transport }));
      nativeExtra.push(conversation.id);
      await prisma.botConversation.update({ where: { id: conversation.id }, data: { leadOnlyPending: memory as object } });
      const result = await runCustomerLeadOnlyIntake(sealCustomerLeadOnlyIntake({ eventKey: randomUUID().replaceAll("-", "").padEnd(64, "0"),
        conversationId: conversation.id, scenario: "seller", propertyId: null },
      { phone: `+${peer}`, whatsappPhone: `+${peer}`, clientText: "Хочу продать квартиру", promised: "call", lead: true }), { force: true });
      expect(result).toEqual({ status: "accepted" });
      const row = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversation.id }, select: { clientId: true, leadOnlyPending: true } });
      clientIds.push(row.clientId!);
      if (expected === null) expect(row.leadOnlyPending).toBeNull(); else expect(row.leadOnlyPending).toMatchObject(expected);
    }
  });

  it("Т4: новый номер клиента карточки — пометка; тот же номер — «уже известен»; без карточки — no_card", async () => {
    const phone = `+992${phone9()}`;
    const client = await prisma.client.create({ data: { fullName: "Клиент оператора с номером", phone, source: "INSTAGRAM" } });
    clientIds.push(client.id);
    const linked = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `operator-phone-${randomUUID()}`, messages: [], clientId: client.id } });
    const loose = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `operator-phone-${randomUUID()}`, messages: [] } });
    nativeExtra.push(linked.id, loose.id);
    expect(await noteLeadOnlyNewPhone({ conversationId: linked.id, phone: `+992${phone9()}`, note: "Клиент написал номер" })).toBe("noted");
    expect(await noteLeadOnlyNewPhone({ conversationId: linked.id, phone, note: "Клиент написал номер" })).toBe("known");
    expect(await noteLeadOnlyNewPhone({ conversationId: loose.id, phone, note: "Клиент написал номер" })).toBe("no_card");
  });
});

describe("«не пишите мне» на настоящем пути ядра в режиме заявок (поток O, 24.12.2026)", () => {
  beforeEach(() => { understandModel.mockReset(); understandModel.mockResolvedValue(null); });
  const markOf = async (id: string) => (await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { optedOutAt: true } })).optedOutAt;
  const revisionsOf = (conversationId: string) => prisma.customerInquiry.findFirstOrThrow({ where: { conversationId, closedAt: null },
    select: { bindingRevision: true, ownershipEpoch: true } });

  it("живой случай 18.12: отказ → одна фраза; повтор и «спасибо» → тишина; инициатива закрыта во всех чатах; «хочу 2-комнатную» → ответ, отметка снята", async () => {
    const f = await coreFixture("Здравствуйте", "WHATSAPP");
    await plannedText(f.eventKey); await settle(f.eventKey);
    const conversationId = await conversationOf(f.eventKey);
    // Карточка с агентом и второй чат того же человека (Instagram): отметка стоит на одном, инициатива закрыта в обоих.
    const client = await prisma.client.create({ data: { fullName: "Клиент «не пишите»", phone: `+${f.peer}`, source: "WHATSAPP", assignedAgentId: ownerId } });
    clientIds.push(client.id);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: client.id } });
    const sibling = await prisma.botConversation.create({ data: { channel: "INSTAGRAM", subscriberId: `opt-out-sibling-${randomUUID()}`, messages: [], clientId: client.id } });
    nativeExtra.push(sibling.id);
    const before = await revisionsOf(conversationId);
    understandModel.mockClear();

    const refusal = await f.receive("Я не хочу покупать дом. Удаляй меня");
    expect(await plannedText(refusal)).toBe(OPT_OUT_REPLY_LINES.ru);
    coreModelUntouched(f);
    expect(understandModel).not.toHaveBeenCalled();
    expect(await intakeJob(refusal)).toBeNull();
    await waitFor(async () => !!(await markOf(conversationId)));
    await settle(refusal);

    const again = await f.receive("удалите меня");
    expect(await runCustomerDmAgentTurn(again)).toEqual({ status: "held", reason: OPT_OUT_QUIET });
    const thanks = await f.receive("спасибо");
    expect(await runCustomerDmAgentTurn(thanks)).toEqual({ status: "held", reason: OPT_OUT_QUIET });
    expect(await prisma.customerOutboxPart.count({ where: { ticketEventKey: { in: [again, thanks] } } })).toBe(0);

    // Все, кто пишет первым (напоминания, реактивация, опрос сделки, подтверждение показа, просьба номера), спрашивают
    // initiativeOptedOut; робот-звонки — hasOptedOutOfContact. Второй чат без своей отметки тоже закрыт.
    expect(await markOf(sibling.id)).toBeNull();
    expect(await initiativeOptedOut(conversationId)).toBe(true);
    expect(await initiativeOptedOut(sibling.id)).toBe(true);
    expect(await hasOptedOutOfContact({ clientId: client.id })).toBe(true);
    const notes = await prisma.interaction.findMany({ where: { clientId: client.id, type: "SYSTEM" }, select: { notes: true, nextActionDate: true } });
    expect(notes.filter(row => row.notes?.includes("попросил больше ему не писать"))).toHaveLength(1);
    expect(notes.every(row => row.nextActionDate === null)).toBe(true);

    const back = await f.receive("Хочу 2-комнатную в Сино");
    const answer = await plannedText(back);
    expect(answer).not.toBe(OPT_OUT_REPLY_LINES.ru);
    expect(answer.length).toBeGreaterThan(0);
    await waitFor(async () => !(await markOf(conversationId)));
    expect(await initiativeOptedOut(sibling.id)).toBe(false);
    expect(await revisionsOf(conversationId)).toEqual(before);
    // Карточка и переписка на месте.
    expect(await prisma.client.findUnique({ where: { id: client.id }, select: { deletedAt: true } })).toEqual({ deletedAt: null });
    expect(await prisma.botConversation.count({ where: { id: { in: [conversationId, sibling.id] } } })).toBe(2);
  });

  it("рубильник выключен: отдельной фразы нет, отметка не ставится — обычный ход оператора", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { botOptOutReplyEnabled: false } });
    try {
      const f = await coreFixture("не пишите мне больше", "WHATSAPP");
      const result = await runCustomerDmAgentTurn(f.eventKey);
      if (result.status === "planned") {
        const part = await prisma.customerOutboxPart.findUniqueOrThrow({ where: { id: result.partIds[0] } });
        const payload = decodeCustomerOutboxPayload(part);
        expect(payload.kind === "text" ? payload.text : "").not.toBe(OPT_OUT_REPLY_LINES.ru);
      }
      await drainBackgroundTasks(2000);
      expect(await markOf(await conversationOf(f.eventKey))).toBeNull();
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { botOptOutReplyEnabled: true } });
    }
  });

  it("смена канала — не отказ: «Хочу продать квартиру, 2 комнаты. Не звоните мне, пишите сюда» — заявка в этот ход, отметки нет", async () => {
    const f = await coreFixture("Хочу продать квартиру, 2 комнаты. Не звоните мне, пишите сюда", "WHATSAPP");
    expect(await plannedText(f.eventKey)).not.toBe(OPT_OUT_REPLY_LINES.ru);
    expect((await intakeJob(f.eventKey))?.payload).toMatchObject({ scenario: "seller" });
    await drainBackgroundTasks(2000);
    expect(await markOf(await conversationOf(f.eventKey))).toBeNull();
  });

  it("пачка: «Хочу продать квартиру, 2 комнаты» и следом «Не пишите мне» — обычный ход и заявка, отметки нет (ревью 24.12)", async () => {
    const f = await coreFixture("Здравствуйте", "WHATSAPP");
    await plannedText(f.eventKey); await settle(f.eventKey);
    const conversationId = await conversationOf(f.eventKey);
    const lead = await f.receive("Хочу продать квартиру, 2 комнаты");
    const refusal = await f.receive("Не пишите мне");
    await drainBackgroundTasks(3000);
    expect(await markOf(conversationId)).toBeNull();
    await runCustomerDmAgentTurn(lead).catch(() => undefined);
    const last = await runCustomerDmAgentTurn(refusal);
    const texts = await prisma.customerOutboxPart.findMany({ where: { ticketEventKey: { in: [lead, refusal] } } });
    expect(texts.map(part => JSON.stringify(decodeCustomerOutboxPayload(part)))).not.toContainEqual(expect.stringContaining(OPT_OUT_REPLY_LINES.ru));
    expect(last).not.toMatchObject({ reason: OPT_OUT_QUIET });
    expect(await intakeJob(lead) ?? await intakeJob(refusal)).not.toBeNull();
    expect(await markOf(conversationId)).toBeNull();
  });

  it("голый отказ от звонка «Рахмат занг назанан» — не прощание: обычный письменный ответ без просьбы номера, отметка «не звонить» (ревью 24.12)", async () => {
    const f = await coreFixture("Здравствуйте, хочу купить квартиру в Сино", "WHATSAPP");
    await plannedText(f.eventKey); await settle(f.eventKey);
    const conversationId = await conversationOf(f.eventKey);
    const noCall = await f.receive("Рахмат занг назанан");
    const result = await runCustomerDmAgentTurn(noCall);
    expect(result).not.toMatchObject({ reason: OPT_OUT_QUIET });
    if (result.status === "planned") {
      const text = JSON.stringify(decodeCustomerOutboxPayload(await prisma.customerOutboxPart.findUniqueOrThrow({ where: { id: result.partIds[0] } })));
      expect(text).not.toContain(OPT_OUT_REPLY_LINES.tg);
      expect(text).not.toContain(OPT_OUT_REPLY_LINES.ru);
      expect(text).not.toMatch(/рақам|номер|занг\s+мезан|позвон/iu);
    }
    await drainBackgroundTasks(3000);
    const row = await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { optedOutAt: true, noCallAt: true } });
    expect(row.optedOutAt).toBeNull();
    expect(row.noCallAt).not.toBeNull();
  });

  it("таджикский отказ — фраза на «шумо»", async () => {
    const f = await coreFixture("Дигар ба ман нанависед", "WHATSAPP");
    expect(await plannedText(f.eventKey)).toBe(OPT_OUT_REPLY_LINES.tg);
  });
});

describe("дневной потолок ИИ в режиме заявок (поток O, 24.12.2026; parity-24-12 п.2)", () => {
  beforeEach(() => { understandModel.mockReset(); understandModel.mockResolvedValue(null); });

  it("ход оператора тратит счётчик; на потолке модель не зовётся, клиенту одна фраза (дверь #638), дальше тишина с причиной", async () => {
    const f = await coreFixture("Хочу купить квартиру, 2 комнаты", "WHATSAPP");
    const today = dushanbeDayKey(new Date());
    await plannedText(f.eventKey);
    const conversationId = await conversationOf(f.eventKey);
    expect((await prisma.botConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { aiTurnsToday: true } })).aiTurnsToday).toBe(1);
    await settle(f.eventKey);

    // Незнакомец: жёсткий потолок = мягкий × 5 (lib/aiDailyBudget.ts). Ставим его прямо в счётчик.
    await prisma.botConversation.update({ where: { id: conversationId }, data: { aiBudgetDate: today, aiTurnsToday: 100_000 } });
    understandModel.mockClear();
    const capped = await f.receive("А какие районы есть?");
    const result = await runCustomerDmAgentTurn(capped);
    expect(understandModel).not.toHaveBeenCalled();
    expect(result.status === "planned" || result.status === "held", JSON.stringify(result)).toBe(true);
    if (result.status === "planned") {
      const part = await prisma.customerOutboxPart.findUniqueOrThrow({ where: { id: result.partIds[0] } });
      expect(decodeCustomerOutboxPayload(part).kind).toBe("text");
      await settle(capped);
    }
    const next = await f.receive("Алло?");
    expect(await runCustomerDmAgentTurn(next)).toMatchObject({ status: "held", reason: "customer_turn_budget_or_context" });
    expect(understandModel).not.toHaveBeenCalled();
  });
  it("известный клиент (карточка привязана) — свой, более высокий потолок: на потолке незнакомца ему ещё отвечают (ревью 24.12)", async () => {
    const f = await coreFixture("Здравствуйте", "WHATSAPP");
    await plannedText(f.eventKey); await settle(f.eventKey);
    const conversationId = await conversationOf(f.eventKey);
    const client = await prisma.client.create({ data: { fullName: "Клиент с карточкой, потолок", phone: `+${f.peer}`, source: "WHATSAPP" } });
    clientIds.push(client.id);
    await prisma.botConversation.update({ where: { id: conversationId }, data: { clientId: client.id,
      aiBudgetDate: dushanbeDayKey(new Date()), aiTurnsToday: AI_TURNS_PER_DAY_STRANGER * AI_HARD_LIMIT_MULTIPLIER } });
    understandModel.mockClear();
    const turn = await f.receive("Хочу купить квартиру, 2 комнаты");
    const result = await runCustomerDmAgentTurn(turn);
    expect(result, JSON.stringify(result)).not.toMatchObject({ reason: "customer_turn_budget_or_context" });
    expect(understandModel).toHaveBeenCalled();
  });
});
