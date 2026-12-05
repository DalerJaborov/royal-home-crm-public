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
 * Признаки, которыми клиент САМ указывает на объект: набранная ссылка, номер объекта, ссылка чужого сайта, пересланный
 * пост или ролик. Реклама — не его указание (метка Meta), цитата сообщения бота — не указание на объект: неопознанная
 * цитата нейтральна (lib/customerPropertyResolver.ts).
 */
const EXPLICIT_EVIDENCE_KINDS: ReadonlySet<string> = new Set(["url", "public_selector", "untrusted_reference", "media"]);

/** Чистое правило: объект рекламы — только покупателю и только с рекламы объекта (второе ревью 13.11.2026, находка №3). */
export function adPropertyForLead(input: { kind: string | null | undefined; adPropertyId: string | null | undefined;
  adTopic: string | null | undefined }): string | null {
  if (!input.adPropertyId) return null;
  // Тема рекламы не записана — реклама объекта (старые диалоги до 13.11 писали только объект).
  if ((input.adTopic ?? "property") !== "property") return null;
  return input.kind === "BUYER" ? input.adPropertyId : null;
}

/** Чистое правило срока годности: объявление ещё говорит, о каком объекте пишет клиент. Нет строки — судить не по чему. */
export function adStillNamesProperty(ad: { status?: string | null; stopTime?: Date | null } | null | undefined,
  maxAgeDays: number, now: Date = new Date()): boolean {
  if (!ad) return true;
  if (ad.status && DEAD_AD_STATUSES.has(ad.status.trim().toUpperCase())) return false;
  if (maxAgeDays > 0 && ad.stopTime && ad.stopTime.getTime() < now.getTime() - maxAgeDays * DAY_MS) return false;
  return true;
}

/** Среди признаков фокуса есть указание самого клиента (ссылка, номер, пост), а не только метка рекламы или цитата. */
export function focusHasExplicitSign(evidence: readonly { kind: string }[]): boolean {
  return evidence.some(item => EXPLICIT_EVIDENCE_KINDS.has(item.kind));
}

/** Явный признак клиента в фокусе есть, а объект по нему не определён (не найден, несколько, чужой сайт). */
export function focusExplicitSignUnresolved(focus: Pick<CustomerPropertyFocus, "status" | "evidence"> | null | undefined): boolean {
  if (!focus || focus.status === "resolved" || focus.status === "pending") return false;
  return focusHasExplicitSign(focus.evidence);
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
export async function adExternalIdStillNamesProperty(externalId: string | null | undefined, now: Date = new Date()): Promise<boolean> {
  if (!externalId) return true;
  try {
    const [ad, days] = await Promise.all([
      prisma.ad.findUnique({ where: { platform_externalId: { platform: "META", externalId } }, select: { status: true, stopTime: true } }),
      staleAdPropertyDays(),
    ]);
    return adStillNamesProperty(ad, days, now);
  } catch (err) {
    void logSystemError("api", `Срок рекламы для объекта разговора не прочитан, объект рекламы не подставлен: ${describeError(err)}`,
      { dedupKey: "conversation-property-ad-fresh" });
    return false;
  }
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

async function usableAdProperty(basis: ConversationAdBasis, now: Date): Promise<string | null> {
  if (!basis.adPropertyId || focusExplicitSignUnresolved(basis.focus)) return null;
  return await adExternalIdStillNamesProperty(basis.adExternalId, now) ? basis.adPropertyId : null;
}

export interface ConversationPropertyChoice {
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
  rememberedPropertyId: string | null; turnEventKey?: string | null; now?: Date }): Promise<ConversationPropertyChoice> {
  const now = input.now ?? new Date();
  const basis = await readBasis(input.conversationId);
  const adTopic = basis?.adTopic ?? null;
  const ad = basis ? await usableAdProperty(basis, now) : null;
  if (input.turnPropertyId) return { propertyId: input.turnPropertyId, adProperty: ad, adTopic, source: "turn", referenceUnknown: false };
  if (focusExplicitSignUnresolved(basis?.focus)) {
    const thisTurn = !!input.turnEventKey && basis?.focus?.eventKey === input.turnEventKey;
    return { propertyId: null, adProperty: null, adTopic, source: null, referenceUnknown: thisTurn };
  }
  if (input.rememberedPropertyId) return { propertyId: input.rememberedPropertyId, adProperty: ad, adTopic, source: "memory", referenceUnknown: false };
  return { propertyId: ad, adProperty: ad, adTopic, source: ad ? "ad" : null, referenceUnknown: false };
}

/**
 * Объект рекламы для заявки этого разговора (приём ядра и старый путь): правило «покупатель и реклама объекта», срок
 * годности рекламы, и клиент не указал на объект, которого мы не узнали. Иначе null — заявка идёт обычной раздачей.
 */
export async function conversationAdPropertyForLead(conversationId: string | null | undefined, kind: string | null | undefined,
  now: Date = new Date()): Promise<string | null> {
  if (!conversationId) return null;
  const basis = await readBasis(conversationId);
  if (!basis) return null;
  const ad = await usableAdProperty(basis, now);
  return adPropertyForLead({ kind, adPropertyId: ad, adTopic: basis.adTopic });
}

/**
 * Объект рекламы из свежей переписки клиента — для его звонка (lib/telephony/callAdProperty.ts): самая свежая переписка
 * с объектом рекламы, писавшая не раньше `since`. Те же правила, что у переписки.
 */
export async function latestClientAdPropertyForLead(clientId: string, kind: string | null | undefined, since: Date,
  now: Date = new Date()): Promise<string | null> {
  const conversation = await prisma.botConversation.findFirst({
    where: { clientId, adPropertyId: { not: null },
      OR: [{ lastMessageAt: { gte: since } }, { lastMessageAt: null, createdAt: { gte: since } }] },
    select: { id: true },
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
  });
  return conversation ? conversationAdPropertyForLead(conversation.id, kind, now) : null;
}

/** Объект рекламы разговора для подсказки модели старого пути: те же правила, без проверки роли. */
export async function conversationAdPropertyHintId(conversationId: string, now: Date = new Date()): Promise<string | null> {
  const basis = await readBasis(conversationId);
  return basis ? usableAdProperty(basis, now) : null;
}
