/**
 * ОБЪЕКТ РАЗГОВОРА — ОДНА ДВЕРЬ (05.12.2026, разбор заявки, отданной не тому агенту).
 *
 * ФАКТ (прод 03.12.2026): клиент прислал ссылку на ролик объекта другого агента, ссылка не узналась, и оператор
 * приёма заявок молча взял запасной объект — объект рекламы, остановленной за семь недель до чата. Бот назвал клиенту
 * чужой объект и отдал заявку его хозяину. Объект рекламы (`BotConversation.adPropertyId`) читали четыре места
 * порознь (оператор, приём заявки ядра, приём старого пути, звонок), и ни одно не спрашивало ни «реклама ещё живая?»,
 * ни «клиент сам указал на что-то, чего мы не узнали?».
 *
 * Здесь три правила, и читать объект рекламы для решения можно только через эту дверь (сторож —
 * apps/api/tests/conversation-property-door.test.ts):
 *  1. Явный признак клиента (ссылка, номер объекта, пересланный пост) не узнан или противоречит другим — объект
 *     рекламы не подставляется, бот просит номер объекта или ссылку (`referenceUnknown`).
 *  2. Реклама просрочена (ARCHIVED/DELETED или остановлена больше N дней назад, Настройки `botStaleAdPropertyDays`,
 *     по умолчанию 7) — её объект не берётся. Метка рекламы для статистики (adExternalId, sourceAdId) остаётся.
 *  3. Объект рекламы — только покупателю и только с рекламы объекта (прежнее правило lib/adPropertyRule.ts, 13.11.2026).
 * Запись первого касания (lib/adAttribution.ts) хранит факт «реклама была про объект X» без изменений: решает дверь.
 */
import { customerPropertyFocusSchema, type CustomerPropertyFocus } from "@royal-home/shared";
import { prisma } from "../db.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/** Сколько дней после остановки объявления его объект ещё направляет разговор (умолчание Настроек). */
export const STALE_AD_PROPERTY_DAYS_DEFAULT = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Объявление снято навсегда — о каком объекте пишет клиент, оно уже не говорит. */
const DEAD_AD_STATUSES: ReadonlySet<string> = new Set(["ARCHIVED", "DELETED"]);
/**
 * Признаки, которыми клиент САМ указывает на объект: набранная ссылка на наш сайт или Instagram, номер объекта, пересланный
 * пост или ролик, кнопка с объектом. Не его указание: реклама и ролик рекламы (метка Meta), ответ на историю, цитата
 * сообщения бота (неопознанная нейтральна, lib/customerPropertyResolver.ts) — по ним клиента не переспрашиваем и объект
 * рекламы не гасим (ревью 05.12.2026: «здравствуйте» под постом и смайлик на историю).
 * Ссылка, которую клиент НАБРАЛ сам (TikTok, YouTube, неразобранный Instagram — `untrusted_reference` из сообщения), объекта
 * не называет, но показывает на «не тот, что в рекламе»: это неузнанный явный признак (повторное ревью 05.12.2026).
 */
const EXPLICIT_EVIDENCE_KINDS: ReadonlySet<string> = new Set(["url", "public_selector", "media"]);
const EXPLICIT_EVIDENCE_ORIGINS: ReadonlySet<string> = new Set(["message", "shared_media", "postback_payload"]);

/** Чистое правило: объект рекламы — только покупателю и только с рекламы объекта (второе ревью 13.11.2026, находка №3). */
export function adPropertyForLead(input: { kind: string | null | undefined; adPropertyId: string | null | undefined;
  adTopic: string | null | undefined }): string | null {
  if (!input.adPropertyId) return null;
  // Тема рекламы не записана — реклама объекта (старые диалоги до 13.11 писали только объект).
  if ((input.adTopic ?? "property") !== "property") return null;
  return input.kind === "BUYER" ? input.adPropertyId : null;
}

/**
 * Срок годности меряется на момент прошлого сообщения клиента, а не «сейчас» (звонок по переписке недельной давности).
 * Статус объявления (ARCHIVED/DELETED) — факт «сейчас», а не на тот момент: снятое после сообщения объявление тогда ещё
 * работало. Поэтому для прошлого момента снятое объявление судится по дате остановки, если она известна и уже прошла;
 * без даты — объект не берём (когда сняли, неизвестно). Отложено из ревью #580, 06.12.2026.
 */
export interface AdFreshnessOptions {
  /** Момент проверки (`now`) — время прошлого сообщения клиента, а не текущий ход. */
  historical?: boolean;
  /** Настоящее «сейчас» (тесты). */
  realNow?: Date;
}

/** Чистое правило срока годности: объявление ещё говорит, о каком объекте пишет клиент. Нет строки — судить не по чему. */
export function adStillNamesProperty(ad: { status?: string | null; stopTime?: Date | null } | null | undefined,
  maxAgeDays: number, now: Date = new Date(), options: AdFreshnessOptions = {}): boolean {
  if (!ad) return true;
  const ageLimitMs = Math.max(0, maxAgeDays) * DAY_MS;
  if (ad.status && DEAD_AD_STATUSES.has(ad.status.trim().toUpperCase())) {
    const realNow = options.realNow ?? new Date();
    if (!options.historical || !ad.stopTime || ad.stopTime.getTime() > realNow.getTime()) return false;
    // Снято позже, чем клиент писал: на момент сообщения объявление работало (или остановлено не дольше срока).
    return ad.stopTime.getTime() >= now.getTime() - ageLimitMs;
  }
  if (maxAgeDays > 0 && ad.stopTime && ad.stopTime.getTime() < now.getTime() - ageLimitMs) return false;
  return true;
}

/** Среди признаков фокуса есть указание самого клиента (ссылка, номер, пост), а не только метка рекламы или цитата. */
export function focusHasExplicitSign(evidence: readonly { kind: string; origin?: string }[]): boolean {
  return evidence.some(item => EXPLICIT_EVIDENCE_KINDS.has(item.kind) && !!item.origin && EXPLICIT_EVIDENCE_ORIGINS.has(item.origin));
}

/** Явный признак клиента в фокусе есть, а объект по нему не определён (не найден, несколько, чужой сайт). */
export function focusExplicitSignUnresolved(focus: Pick<CustomerPropertyFocus, "status" | "evidence"> | null | undefined): boolean {
  if (!focus || focus.status === "resolved" || focus.status === "pending") return false;
  return focusHasExplicitSign(focus.evidence) ||
    focus.evidence.some(item => item.kind === "untrusted_reference" && item.origin === "message");
}

/** Настройка «срок годности рекламы» (дни). Сбой чтения — умолчание, а не «вечная реклама». */
export async function staleAdPropertyDays(): Promise<number> {
  try {
    const row = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { botStaleAdPropertyDays: true } });
    const days = row?.botStaleAdPropertyDays;
    return typeof days === "number" && Number.isInteger(days) && days >= 0 ? days : STALE_AD_PROPERTY_DAYS_DEFAULT;
  } catch {
    return STALE_AD_PROPERTY_DAYS_DEFAULT;
  }
}

/**
 * Объявление Meta с этим номером ещё может направлять разговор к своему объекту. Номера нет (страница сайта, старые
 * диалоги) — да. Сбой чтения — НЕТ: подставить чужой объект хуже, чем спросить клиента.
 */
export async function adExternalIdStillNamesProperty(externalId: string | null | undefined, now: Date = new Date(),
  options: AdFreshnessOptions = {}): Promise<boolean> {
  if (!externalId) return true;
  try {
    const [ad, days] = await Promise.all([
      prisma.ad.findUnique({ where: { platform_externalId: { platform: "META", externalId } }, select: { status: true, stopTime: true } }),
      staleAdPropertyDays(),
    ]);
    return adStillNamesProperty(ad, days, now, options);
  } catch (err) {
    void logSystemError("api", `Срок рекламы для объекта разговора не прочитан, объект рекламы не подставлен: ${describeError(err)}`,
      { dedupKey: "conversation-property-ad-fresh" });
    return false;
  }
}

/**
 * Фокус узнан ТОЛЬКО по рекламе (слов клиента о объекте нет), а реклама уже просрочена на момент `at` (время сообщения
 * клиента): такой фокус объект разговора не называет — иначе первое касание с живой рекламы держало бы объект вечно.
 */
export async function focusAdOnlyStale(focus: Pick<CustomerPropertyFocus, "status" | "evidence"> | null | undefined, at: Date = new Date()): Promise<boolean> {
  if (!focus || focus.status !== "resolved" || focusHasExplicitSign(focus.evidence)) return false;
  for (const item of focus.evidence) {
    if (item.kind === "ad" && !await adExternalIdStillNamesProperty(item.reference, at)) return true;
  }
  return false;
}

/** Объект рекламы ЭТОГО хода (метка Meta во входящем, старый путь): тот же срок годности. */
export async function turnAdPropertyId(input: { adExternalId?: string | null; adPropertyId?: string | null }, now: Date = new Date()): Promise<string | null> {
  if (!input.adPropertyId) return null;
  return await adExternalIdStillNamesProperty(input.adExternalId, now) ? input.adPropertyId : null;
}

interface ConversationAdBasis {
  adPropertyId: string | null;
  adExternalId: string | null;
  adTopic: string | null;
  focus: CustomerPropertyFocus | null;
}

async function readBasis(conversationId: string): Promise<ConversationAdBasis | null> {
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId },
    select: { adPropertyId: true, adExternalId: true, adTopic: true, customerPropertyFocus: true } });
  if (!row) return null;
  const focus = customerPropertyFocusSchema.safeParse(row.customerPropertyFocus);
  return { adPropertyId: row.adPropertyId, adExternalId: row.adExternalId, adTopic: row.adTopic, focus: focus.success ? focus.data : null };
}

async function usableAdProperty(basis: ConversationAdBasis, now: Date, options: AdFreshnessOptions = {}): Promise<string | null> {
  if (!basis.adPropertyId || focusExplicitSignUnresolved(basis.focus)) return null;
  return await adExternalIdStillNamesProperty(basis.adExternalId, now, options) ? basis.adPropertyId : null;
}

export interface ConversationPropertyChoice {
  /** Явный признак клиента (этого или прошлого сообщения) не узнан: память оператора об объекте до заявки недействительна. */
  memoryVoid: boolean;
  /** Объект разговора на этот ход. */
  propertyId: string | null;
  /** Объект рекламы, которым ещё можно пользоваться (живая реклама, клиент не указал на другое). */
  adProperty: string | null;
  /** Тема рекламы, как она записана первым касанием. */
  adTopic: string | null;
  source: "turn" | "memory" | "ad" | null;
  /**
   * Клиент указал на объект (ссылка, номер, пост) ИМЕННО этим сообщением, а мы его не узнали: спросить номер объекта
   * или ссылку. Неузнанный признак прошлого хода объект рекламы по-прежнему гасит, но вопрос второй раз не вызывает.
   */
  referenceUnknown: boolean;
}

/**
 * Объект разговора на ход оператора: объект, определённый сервером в этом ходе, иначе тот, о котором уже говорили,
 * иначе живая реклама. Неузнанный явный признак клиента отменяет и память, и рекламу: клиент показывает на другое.
 */
export async function resolveConversationProperty(input: { conversationId: string; turnPropertyId: string | null;
  rememberedPropertyId: string | null; turnEventKey?: string | null; now?: Date;
  /** Время сообщения клиента этого хода: срок рекламы меряется на него, а не на «сейчас» (задержка очереди, 06.12.2026). */
  adAt?: Date }): Promise<ConversationPropertyChoice> {
  const now = input.adAt ?? input.now ?? new Date();
  const basis = await readBasis(input.conversationId);
  const adTopic = basis?.adTopic ?? null;
  const ad = basis ? await usableAdProperty(basis, now) : null;
  // Объект, который держится только на просроченной рекламе (фокус по одной рекламе, память о нём, объект рекламы
  // разговора) — не объект разговора. Объект, на который клиент указал сам, остаётся.
  const focus = basis?.focus ?? null;
  const stale = new Set<string>();
  if (focus?.propertyId && await focusAdOnlyStale(focus, now)) stale.add(focus.propertyId);
  const explicitTo = focus?.status === "resolved" && focusHasExplicitSign(focus.evidence) ? focus.propertyId : null;
  if (basis?.adPropertyId && !ad && basis.adPropertyId !== explicitTo &&
    !await adExternalIdStillNamesProperty(basis.adExternalId, now)) stale.add(basis.adPropertyId);
  const turn = input.turnPropertyId && !stale.has(input.turnPropertyId) ? input.turnPropertyId : null;
  const remembered = input.rememberedPropertyId && !stale.has(input.rememberedPropertyId) ? input.rememberedPropertyId : null;
  const base = { adTopic, memoryVoid: false };
  if (turn) return { ...base, propertyId: turn, adProperty: ad, source: "turn", referenceUnknown: false };
  if (focusExplicitSignUnresolved(focus)) {
    const thisTurn = !!input.turnEventKey && focus?.eventKey === input.turnEventKey;
    return { ...base, memoryVoid: true, propertyId: null, adProperty: null, source: null, referenceUnknown: thisTurn };
  }
  if (remembered) return { ...base, propertyId: remembered, adProperty: ad, source: "memory", referenceUnknown: false };
  return { ...base, memoryVoid: !!input.rememberedPropertyId, propertyId: ad, adProperty: ad, source: ad ? "ad" : null, referenceUnknown: false };
}

/**
 * Объект рекламы для заявки этого разговора (приём ядра и старый путь): правило «покупатель и реклама объекта», срок
 * годности рекламы, и клиент не указал на объект, которого мы не узнали. Иначе null — заявка идёт обычной раздачей.
 */
export async function conversationAdPropertyForLead(conversationId: string | null | undefined, kind: string | null | undefined,
  now: Date = new Date(), options: AdFreshnessOptions = {}): Promise<string | null> {
  if (!conversationId) return null;
  const basis = await readBasis(conversationId);
  if (!basis) return null;
  const ad = await usableAdProperty(basis, now, options);
  return adPropertyForLead({ kind, adPropertyId: ad, adTopic: basis.adTopic });
}

/**
 * Объект рекламы из свежей переписки клиента — для его звонка (lib/telephony/callAdProperty.ts): самая свежая переписка
 * с объектом рекламы, писавшая не раньше `since`. Те же правила, что у переписки.
 */
/**
 * Объект, с рекламы которого пришла переписка (атрибуция, без срока годности): поправка заявки
 * (lib/leadPropertyCorrection.ts) двигает только заявку, заведённую по объекту рекламы, а не по объекту, который клиент
 * назвал сам. Срок годности здесь не применяется: важен не «называет ли реклама объект сейчас», а «откуда взялась заявка».
 */
export async function conversationAdOriginPropertyId(conversationId: string): Promise<string | null> {
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { adPropertyId: true } });
  return row?.adPropertyId ?? null;
}

export async function latestClientAdPropertyForLead(clientId: string, kind: string | null | undefined, since: Date): Promise<string | null> {
  const conversation = await prisma.botConversation.findFirst({
    where: { clientId, adPropertyId: { not: null },
      OR: [{ lastMessageAt: { gte: since } }, { lastMessageAt: null, createdAt: { gte: since } }] },
    select: { id: true, lastMessageAt: true, createdAt: true },
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
  });
  // Срок рекламы — на момент, когда клиент писал в переписке, а не на момент звонка (ревью 05.12.2026): клиент, написавший
  // по живой рекламе, звонит через неделю «по объявлению», и его объект не теряется из-за того, что рекламу остановили.
  // Снятая реклама (ARCHIVED/DELETED) судится по дате остановки относительно того же сообщения (06.12.2026): снятие ПОСЛЕ
  // переписки не отнимает у звонка объект, о котором клиент писал по живой рекламе.
  return conversation ? conversationAdPropertyForLead(conversation.id, kind, conversation.lastMessageAt ?? conversation.createdAt,
    { historical: true }) : null;
}
