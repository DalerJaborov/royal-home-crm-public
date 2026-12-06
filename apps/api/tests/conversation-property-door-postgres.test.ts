import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { LEAD_ONLY_DEFAULTS } from "../src/ai/leadOnlyMode.js";
import { conversationAdPropertyForLead, latestClientAdPropertyForLead, resolveConversationProperty } from "../src/lib/conversationProperty.js";
import { customerPropertyRegistry } from "../src/lib/customerPropertyRegistry.js";
import { loadOperatorTurnSetup } from "../src/lib/operatorTurn.js";
import { correctLeadOwnerForFocus, LEAD_PROPERTY_CORRECTION_SOURCE } from "../src/lib/leadPropertyCorrection.js";
import { deleteAgentsWithTraces } from "./helpers/cleanupAgents.js";
import { waitFor } from "./helpers/waitFor.js";

/**
 * ОБЪЕКТ РАЗГОВОРА — ДВЕРЬ НА ДАННЫХ БАЗЫ (05.12.2026). (а) реклама А и неузнанная ссылка клиента — объекта нет, вопрос;
 * (б) реклама А снята или остановлена больше N дней назад — объекта нет, метка остаётся; (г) заявка ушла хозяину А, а
 * клиент назвал объект Б другого агента — заявка хозяину Б (непринятая) или одно уведомление руководителю.
 * Чистая часть (решение оператора, узнавание цитаты) — tests/conversation-property-05-12.test.ts.
 */
const runId = Date.now();
const tail = String(runId).slice(-6);
const scopeKey = "b".repeat(64);
const DAY = 24 * 60 * 60 * 1000;
let districtId: string;
let ownerA: string, ownerB: string, supervisor: string;
let propA: { id: string; shortId: number };
let propB: { id: string; shortId: number };
const adIds: string[] = [];
const conversationIds: string[] = [];
const clientIds: string[] = [];
let n = 0;

async function ad(label: string, data: { status?: string; stopTime?: Date | null }) {
  const externalId = `door-${runId}-${label}`;
  await prisma.ad.create({ data: { externalId, name: `Объект №${propA.shortId} ${label}`, propertyId: propA.id, ...data } });
  adIds.push(externalId);
  return externalId;
}

function focusWith(status: "resolved" | "missing", kinds: Array<"url" | "public_selector" | "ad" | "reply" | "story_media">, eventKey: string,
  propertyId: string | null = null, adRef = "x") {
  return { version: 1, scopeKey, generation: randomUUID(), lastEvidenceOrder: "7", eventKey, status, propertyId,
    evidence: kinds.map(kind => kind === "story_media" ? { kind: "media", origin: "story", reference: "storymedia1" }
      : ({ kind, origin: kind === "ad" ? "referral" : kind === "reply" ? "reply_to" : "message",
        reference: kind === "url" ? "https://www.instagram.com/reel/UNKNOWN1234/" : kind === "public_selector" ? `short:${propB.shortId}` : kind === "ad" ? adRef : "x" })) };
}

async function conversation(data: { adExternalId?: string | null; focus?: unknown; clientId?: string | null; adPropertyId?: string | null;
  lastMessageAt?: Date }) {
  const conv = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `door-${runId}-${n++}`, messages: [],
    adPropertyId: data.adPropertyId === undefined ? propA.id : data.adPropertyId, adTopic: "property", adExternalId: data.adExternalId ?? null,
    ...(data.lastMessageAt ? { lastMessageAt: data.lastMessageAt } : {}),
    ...(data.focus ? { customerPropertyFocus: data.focus as never } : {}), ...(data.clientId ? { clientId: data.clientId } : {}) } });
  conversationIds.push(conv.id);
  return conv;
}

async function setSettings(data: { botStaleAdPropertyDays?: number; botLeadOwnerCorrectionEnabled?: boolean; chatObjectToOwnerEnabled?: boolean }) {
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
}

async function leadOnA(over: { acceptedAt?: Date | null; lastAgentAttemptAt?: Date | null; assignReason?: string | null; assignedAt?: Date;
  conversationAd?: string | null } = {}) {
  const client = await prisma.client.create({ data: { fullName: `Поправка объекта ${runId} ${clientIds.length}`, phone: `+99299${tail}${clientIds.length}`,
    source: "WHATSAPP", kind: "BUYER", assignedAgentId: ownerA, matchedPropertyId: propA.id, ownPropertyLead: true,
    assignReason: over.assignReason === undefined ? "own_property_explicit" : over.assignReason,
    acceptedAt: over.acceptedAt ?? null, lastAgentAttemptAt: over.lastAgentAttemptAt ?? null, ...(over.assignedAt ? { assignedAt: over.assignedAt } : {}) } });
  clientIds.push(client.id);
  const conv = await conversation({ clientId: client.id, ...(over.conversationAd !== undefined ? { adPropertyId: over.conversationAd } : {}) });
  return { client, conv };
}

const focusB = () => ({ status: "resolved", propertyId: propB.id, evidence: [{ kind: "public_selector", origin: "message" }] });

beforeAll(async () => {
  await setSettings({ botStaleAdPropertyDays: 7, botLeadOwnerCorrectionEnabled: true, chatObjectToOwnerEnabled: true });
  districtId = (await prisma.district.create({ data: { name: `Район-дверь-объекта-${runId}` } })).id;
  const mk = (fullName: string, i: number, role: "AGENT" | "DIRECTOR" = "AGENT") =>
    prisma.agent.create({ data: { fullName, role, phone: `+99296${tail}${i}`, passwordHash: "x" } });
  ownerA = (await mk("Хозяин А (дверь объекта)", 1)).id;
  ownerB = (await mk("Хозяин Б (дверь объекта)", 2)).id;
  supervisor = (await mk("Руководитель (дверь объекта)", 3, "DIRECTOR")).id;
  const mkProp = (label: string, intakeAgentId: string) => prisma.property.create({ data: {
    title: `Объект дверь ${label} ${runId}`, type: "APARTMENT", areaSqm: 60, rooms: 2, price: 500_000, currency: "TJS",
    districtId, address: "Тестовая, 1", condition: "GOOD", status: "AVAILABLE", intakeAgentId } , select: { id: true, shortId: true } });
  propA = await mkProp("A", ownerA);
  propB = await mkProp("B", ownerB);
});

afterAll(async () => {
  await setSettings({ botStaleAdPropertyDays: 7, botLeadOwnerCorrectionEnabled: true });
  await prisma.notification.deleteMany({ where: { tag: { startsWith: "lead-property-correction-" }, agentId: supervisor } });
  await prisma.conversationProperty.deleteMany({ where: { conversationId: { in: conversationIds } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: clientIds } } });
  await prisma.clientWorkflowObservation.deleteMany({ where: { clientId: { in: clientIds } } }).catch(() => undefined);
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.ad.deleteMany({ where: { externalId: { in: adIds } } });
  await prisma.property.deleteMany({ where: { id: { in: [propA.id, propB.id] } } });
  await deleteAgentsWithTraces([ownerA, ownerB, supervisor]);
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.$disconnect();
});

describe("(а) реклама А и неузнанная ссылка клиента", () => {
  it("этим сообщением — объекта нет ни в ходе, ни в заявке, оператор спрашивает номер или ссылку", async () => {
    const live = await ad("live-a", { status: "ACTIVE" });
    const conv = await conversation({ adExternalId: live, focus: focusWith("missing", ["ad", "url"], "e".repeat(64)) });
    const choice = await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: null, turnEventKey: "e".repeat(64) });
    expect(choice).toMatchObject({ propertyId: null, adProperty: null, referenceUnknown: true });
    expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBeNull();
    const setup = await loadOperatorTurnSetup({ channel: "WHATSAPP", conversationId: conv.id, config: { ...LEAD_ONLY_DEFAULTS, enabled: true },
      focusPropertyId: null, phoneKnownByChannel: true, turnEventKey: "e".repeat(64) });
    expect(setup.ctx.focus).toBeNull();
    expect(setup.ctx.ad.propertyId).toBeNull();
    expect(setup.ctx.propertyRefUnknown).toBe(true);
  });

  it("ссылка прошлого хода: объект рекламы по-прежнему не подставляется, но второй раз не спрашиваем", async () => {
    const live = await ad("live-b", { status: "ACTIVE" });
    const conv = await conversation({ adExternalId: live, focus: focusWith("missing", ["url"], "e".repeat(64)) });
    const choice = await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: propA.id, turnEventKey: "f".repeat(64) });
    expect(choice).toMatchObject({ propertyId: null, referenceUnknown: false });
  });

  it("неузнанная цитата сообщения бота — не указание на объект: живая реклама остаётся", async () => {
    const live = await ad("live-c", { status: "ACTIVE" });
    const conv = await conversation({ adExternalId: live, focus: focusWith("missing", ["reply"], "e".repeat(64)) });
    expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBe(propA.id);
  });

  it("без признаков живая реклама объекта — объект разговора; продавцу в заявку — нет", async () => {
    const live = await ad("live-d", { status: "ACTIVE", stopTime: new Date(Date.now() - 2 * DAY) });
    const conv = await conversation({ adExternalId: live });
    expect(await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: null }))
      .toMatchObject({ propertyId: propA.id, adProperty: propA.id, source: "ad" });
    expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBe(propA.id);
    expect(await conversationAdPropertyForLead(conv.id, "SELLER")).toBeNull();
  });
});

describe("(б) срок годности рекламы", () => {
  it("снятая (ARCHIVED) и остановленная 30 дней назад реклама объект не называет; метка рекламы остаётся", async () => {
    const archived = await ad("archived", { status: "ARCHIVED", stopTime: new Date(Date.now() - DAY) });
    const old = await ad("old", { status: "PAUSED", stopTime: new Date(Date.now() - 30 * DAY) });
    for (const externalId of [archived, old]) {
      const conv = await conversation({ adExternalId: externalId });
      expect(await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: null }))
        .toMatchObject({ propertyId: null, adProperty: null });
      expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBeNull();
      const row = await prisma.botConversation.findUniqueOrThrow({ where: { id: conv.id }, select: { adExternalId: true } });
      expect(row.adExternalId).toBe(externalId);
    }
    expect(await customerPropertyRegistry.ad(old)).toEqual({ ids: [] });
  });

  it("срок — настройка компании: 0 — по дате не судим, 60 дней — месячная реклама ещё живая", async () => {
    const old = await ad("old-setting", { status: "PAUSED", stopTime: new Date(Date.now() - 30 * DAY) });
    const conv = await conversation({ adExternalId: old });
    try {
      await setSettings({ botStaleAdPropertyDays: 0 });
      expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBe(propA.id);
      await setSettings({ botStaleAdPropertyDays: 60 });
      expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBe(propA.id);
      expect(await customerPropertyRegistry.ad(old)).toEqual({ ids: [propA.id] });
    } finally {
      await setSettings({ botStaleAdPropertyDays: 7 });
    }
    expect(await conversationAdPropertyForLead(conv.id, "BUYER")).toBeNull();
  });
});

describe("(г) заявка ушла хозяину А, клиент назвал объект Б другого агента", () => {
  it("непринятая заявка «по объекту» переходит хозяину Б, в истории — запись", async () => {
    const { client, conv } = await leadOnA();
    const result = await correctLeadOwnerForFocus(conv.id, focusB());
    expect(result).toEqual({ status: "moved", toAgentId: ownerB });
    const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
    expect(after).toMatchObject({ assignedAgentId: ownerB, matchedPropertyId: propB.id, assignReason: "own_property_explicit", ownPropertyLead: true, acceptedAt: null });
    const note = await prisma.interaction.findFirst({ where: { clientId: client.id, notes: { contains: `[${LEAD_PROPERTY_CORRECTION_SOURCE}]` } } });
    expect(note?.notes).toContain(`№${propB.shortId}`);
    // Повтор того же признака ничего не меняет: объект уже тот.
    expect(await correctLeadOwnerForFocus(conv.id, focusB())).toMatchObject({ status: "skipped", reason: "same_property" });
  });

  it("принята только что, звонка не было — тоже переходит; принята давно — одно уведомление руководителю", async () => {
    const fresh = await leadOnA({ acceptedAt: new Date(Date.now() - 30 * 60 * 1000) });
    expect(await correctLeadOwnerForFocus(fresh.conv.id, focusB())).toMatchObject({ status: "moved" });
    const old = await leadOnA({ acceptedAt: new Date(Date.now() - 5 * 60 * 60 * 1000) });
    expect(await correctLeadOwnerForFocus(old.conv.id, focusB())).toEqual({ status: "notified", reason: "accepted" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: old.client.id } })).assignedAgentId).toBe(ownerA);
    const notice = await waitFor(() => prisma.notification.findFirst({ where: { agentId: supervisor, tag: `lead-property-correction-${old.client.id}-${propB.shortId}` } }));
    expect(notice?.body).toContain(`№${propB.shortId}`);
  });

  it("принята и агент уже звонил — закон П-3: не передаём, дверь эскалирует сама", async () => {
    const { client, conv } = await leadOnA({ acceptedAt: new Date(Date.now() - 20 * 60 * 1000), lastAgentAttemptAt: new Date() });
    expect(await correctLeadOwnerForFocus(conv.id, focusB())).toEqual({ status: "notified", reason: "policy" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).assignedAgentId).toBe(ownerA);
  });

  it("рубильник выключен — заявка остаётся, руководителю уведомление", async () => {
    const { client, conv } = await leadOnA();
    try {
      await setSettings({ botLeadOwnerCorrectionEnabled: false });
      expect(await correctLeadOwnerForFocus(conv.id, focusB())).toEqual({ status: "notified", reason: "switch_off" });
    } finally {
      await setSettings({ botLeadOwnerCorrectionEnabled: true });
    }
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).assignedAgentId).toBe(ownerA);
  });

  it("реклама — не поправка; заявка не «по объекту» — не трогаем", async () => {
    const byAd = await leadOnA();
    expect(await correctLeadOwnerForFocus(byAd.conv.id, { status: "resolved", propertyId: propB.id, evidence: [{ kind: "ad", origin: "referral" }] }))
      .toMatchObject({ status: "skipped", reason: "no_explicit_sign" });
    const queued = await leadOnA({ assignReason: null });
    expect(await correctLeadOwnerForFocus(queued.conv.id, focusB())).toMatchObject({ status: "skipped", reason: "not_own_property" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: queued.client.id } })).assignedAgentId).toBe(ownerA);
  });
});

describe("ревью 05.12.2026: дыры первой версии", () => {
  it("4: ответ на историю — не указание на объект: не переспрашиваем, живая реклама остаётся", async () => {
    const live = await ad("story", { status: "ACTIVE" });
    const conv = await conversation({ adExternalId: live, focus: focusWith("missing", ["story_media"], "e".repeat(64)) });
    expect(await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: null, turnEventKey: "e".repeat(64) }))
      .toMatchObject({ propertyId: propA.id, referenceUnknown: false, memoryVoid: false });
  });

  it("ссылка на TikTok, набранная клиентом, — объект рекламы её не подменяет, бот спрашивает номер", async () => {
    const live = await ad("tiktok", { status: "ACTIVE" });
    const conv = await conversation({ adExternalId: live, focus: { version: 1, scopeKey, generation: randomUUID(), lastEvidenceOrder: "7",
      eventKey: "e".repeat(64), status: "denied", propertyId: null,
      evidence: [{ kind: "untrusted_reference", origin: "message", reference: "https://www.tiktok.com/@someone/video/1" }] } });
    expect(await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: null, turnEventKey: "e".repeat(64) }))
      .toMatchObject({ propertyId: null, adProperty: null, referenceUnknown: true });
  });

  it("3: неузнанная ссылка гасит и память оператора об объекте рекламы (memoryVoid)", async () => {
    const live = await ad("void", { status: "ACTIVE" });
    const conv = await conversation({ adExternalId: live, focus: focusWith("missing", ["url"], "e".repeat(64)) });
    expect(await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: null, rememberedPropertyId: propA.id }))
      .toMatchObject({ propertyId: null, memoryVoid: true });
  });

  it("6: фокус только по рекламе, которая с тех пор просрочена, объект не называет; память о нём тоже", async () => {
    const old = await ad("focus-old", { status: "PAUSED", stopTime: new Date(Date.now() - 30 * DAY) });
    const conv = await conversation({ adExternalId: old, focus: focusWith("resolved", ["ad"], "e".repeat(64), propA.id, old) });
    expect(await resolveConversationProperty({ conversationId: conv.id, turnPropertyId: propA.id, rememberedPropertyId: propA.id }))
      .toMatchObject({ propertyId: null, adProperty: null, memoryVoid: true });
    // Фокус по рекламе из памяти собеседника (другой разговор): у этого разговора своей атрибуции нет, срок сверяется по фокусу.
    const remembered = await conversation({ adExternalId: null, adPropertyId: null, focus: focusWith("resolved", ["ad"], "e".repeat(64), propA.id, old) });
    expect(await resolveConversationProperty({ conversationId: remembered.id, turnPropertyId: propA.id, rememberedPropertyId: propA.id }))
      .toMatchObject({ propertyId: null, memoryVoid: true });
    // Клиент сам назвал этот же объект — он остаётся, даже если реклама просрочена.
    const named = await conversation({ adExternalId: old, focus: { ...focusWith("resolved", ["ad"], "e".repeat(64), propA.id, old),
      evidence: [{ kind: "ad", origin: "referral", reference: old }, { kind: "public_selector", origin: "message", reference: `short:${propA.shortId}` }] } });
    expect(await resolveConversationProperty({ conversationId: named.id, turnPropertyId: propA.id, rememberedPropertyId: null }))
      .toMatchObject({ propertyId: propA.id });
  });

  it("7: для звонка срок рекламы — на момент, когда клиент писал в переписке", async () => {
    const stopped = await ad("call", { status: "PAUSED", stopTime: new Date(Date.now() - 10 * DAY) });
    const wroteWhileLive = await prisma.client.create({ data: { fullName: `Звонок ${runId} a`, phone: `+99299${tail}71`, source: "WHATSAPP", kind: "BUYER" } });
    const wroteAfter = await prisma.client.create({ data: { fullName: `Звонок ${runId} b`, phone: `+99299${tail}72`, source: "WHATSAPP", kind: "BUYER" } });
    clientIds.push(wroteWhileLive.id, wroteAfter.id);
    await conversation({ adExternalId: stopped, clientId: wroteWhileLive.id, lastMessageAt: new Date(Date.now() - 12 * DAY) });
    await conversation({ adExternalId: stopped, clientId: wroteAfter.id, lastMessageAt: new Date(Date.now() - 1 * DAY) });
    const since = new Date(Date.now() - 14 * DAY);
    expect(await latestClientAdPropertyForLead(wroteWhileLive.id, "BUYER", since)).toBe(propA.id);
    expect(await latestClientAdPropertyForLead(wroteAfter.id, "BUYER", since)).toBeNull();
  });

  it("7б (06.12.2026): снятая (ARCHIVED) реклама для звонка судится по дате остановки на момент сообщения", async () => {
    const archived = await ad("call-archived", { status: "ARCHIVED", stopTime: new Date(Date.now() - 10 * DAY) });
    const noDate = await ad("call-archived-nodate", { status: "ARCHIVED", stopTime: null });
    const mk = async (suffix: string) => {
      const c = await prisma.client.create({ data: { fullName: `Звонок ${runId} ${suffix}`, phone: `+99299${tail}7${suffix}`, source: "WHATSAPP", kind: "BUYER" } });
      clientIds.push(c.id);
      return c;
    };
    const wroteWhileLive = await mk("3");
    const wroteAfter = await mk("4");
    const unknownStop = await mk("5");
    await conversation({ adExternalId: archived, clientId: wroteWhileLive.id, lastMessageAt: new Date(Date.now() - 12 * DAY) });
    await conversation({ adExternalId: archived, clientId: wroteAfter.id, lastMessageAt: new Date(Date.now() - 1 * DAY) });
    await conversation({ adExternalId: noDate, clientId: unknownStop.id, lastMessageAt: new Date(Date.now() - 12 * DAY) });
    const since = new Date(Date.now() - 14 * DAY);
    expect(await latestClientAdPropertyForLead(wroteWhileLive.id, "BUYER", since)).toBe(propA.id);
    expect(await latestClientAdPropertyForLead(wroteAfter.id, "BUYER", since)).toBeNull();
    expect(await latestClientAdPropertyForLead(unknownStop.id, "BUYER", since)).toBeNull();
  });

  it("гонка (06.12.2026): объект узнан раньше, чем завели заявку, — заявку сверяет тот, кто её завёл", async () => {
    const { reconcileLeadOwnerWithFocus } = await import("../src/lib/customerFocusOwner.js");
    const { client, conv } = await leadOnA();
    // Фокус уже указывает на Б (поправка в момент узнавания карточки не видела).
    await prisma.botConversation.update({ where: { id: conv.id },
      data: { customerPropertyFocus: focusWith("resolved", ["public_selector"], "f".repeat(64), propB.id) as never } });
    await reconcileLeadOwnerWithFocus(conv.id);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).assignedAgentId).toBe(ownerB);

    // Фокус не узнан — заявку не трогаем; пустой id и битый фокус не бросают.
    const other = await leadOnA();
    await prisma.botConversation.update({ where: { id: other.conv.id },
      data: { customerPropertyFocus: focusWith("missing", ["url"], "f".repeat(64)) as never } });
    await reconcileLeadOwnerWithFocus(other.conv.id);
    await reconcileLeadOwnerWithFocus(null);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: other.client.id } })).assignedAgentId).toBe(ownerA);
  });

  it("1: одна поправка на заявку — без пинг-понга; объект, названный клиентом, не поправляется; вне окна — руководителю", async () => {
    const { client, conv } = await leadOnA();
    expect(await correctLeadOwnerForFocus(conv.id, focusB())).toMatchObject({ status: "moved" });
    // Теперь заявка по объекту, который клиент назвал сам: следующий объект — только строка в истории.
    expect(await correctLeadOwnerForFocus(conv.id, { status: "resolved", propertyId: propA.id, evidence: [{ kind: "url", origin: "message" }] }))
      .toEqual({ status: "noted", reason: "named_by_client" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).assignedAgentId).toBe(ownerB);
    // Руководитель вернул заявку на объект рекламы — повторная поправка уже не двигает её сама.
    const { changeClientAgent } = await import("../src/lib/changeClientAgent.js");
    await changeClientAgent({ clientId: client.id, toAgentId: ownerA, actorId: supervisor, source: "lifecycle.assign", reason: "тест",
      data: { matchedPropertyId: propA.id, assignReason: "own_property_explicit" } });
    expect(await correctLeadOwnerForFocus(conv.id, focusB())).toEqual({ status: "notified", reason: "already_corrected" });
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).assignedAgentId).toBe(ownerA);
    const old = await leadOnA({ assignedAt: new Date(Date.now() - 30 * 60 * 60 * 1000) });
    expect(await correctLeadOwnerForFocus(old.conv.id, focusB())).toEqual({ status: "notified", reason: "window" });
    const named = await leadOnA({ conversationAd: null });
    expect(await correctLeadOwnerForFocus(named.conv.id, focusB())).toEqual({ status: "noted", reason: "named_by_client" });
  });

  it("5: «Переписка по объекту: заявка хозяину» выключена — поправки нет", async () => {
    const { client, conv } = await leadOnA();
    try {
      await setSettings({ chatObjectToOwnerEnabled: false });
      expect(await correctLeadOwnerForFocus(conv.id, focusB())).toMatchObject({ status: "skipped", reason: "chat_switch_off" });
    } finally {
      await setSettings({ chatObjectToOwnerEnabled: true });
    }
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).assignedAgentId).toBe(ownerA);
  });
});
