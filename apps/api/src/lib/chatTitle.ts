import { hidePhonesCompletely } from "./phoneTextMask.js";
import { Prisma } from "../generated/prisma/client.js";
import type { ContactFacts } from "@royal-home/shared";
import { prisma } from "../db.js";
import { buildChatInterest, type ChatInterest, type ChatInterestProperty } from "./chatInterest.js";
import { clientNamePhoneSafe, clientPhoneFor } from "./clientPhone.js";
import { HIDDEN_ORIGIN_NAME, clientNameFor } from "./clientOrigin.js";
import { findConversationDossiers } from "./contactProfiles.js";
import { foreignDossiers } from "./chatScope.js";

/**
 * НАЗВАНИЕ ЧАТА — ОДНА ДВЕРЬ (владелец 24.12.2026: «почему чаты приходят без имени… чтобы было легче их находить»).
 *
 * Список ПК и телефона, архив, блоки «Сегодня» на главной, шапка открытой переписки и плашки «ждёт человека»
 * называли один и тот же чат каждый по-своему: где-то «Ищет 2к · Сино», где-то «Без имени». Теперь название
 * считает только `chatDisplayName`, а данные для него одним набором запросов на страницу — `loadChatRowFacts`
 * (сторож — apps/api/tests/chat-title-one-door.test.ts).
 *
 * Старшинство: настоящее имя (карточка клиента, профиль канала) → интерес из того, что собрал бот (lib/chatInterest.ts)
 * → номер WhatsApp по праву на телефон → «Instagram, 24 дек» (канал и день первого сообщения), чтобы безымянные
 * чаты хотя бы различались. Без права видеть источник канал не называется («Клиент, 24 дек»).
 */
export interface ChatRowFacts {
  interest: ChatInterest | null;
  avatarKey: string | null;
  profileId: string | null;
}

const TG_PREFIX = "tg_";
const DIRECT_PREFIX = "td_";

const CHANNEL_WORD: Record<string, string> = {
  WHATSAPP: "WhatsApp", INSTAGRAM: "Instagram", FACEBOOK: "Messenger", MESSENGER: "Messenger",
  TELEGRAM: "Telegram", TELEGRAM_DIRECT: "Telegram", WEBSITE: "Чат сайта",
};

const DAY_MONTH = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "Asia/Dushanbe" });

/** «24 дек» (без точки сокращения), по Душанбе. */
export function chatDay(at: Date): string {
  return DAY_MONTH.format(at).replace(/\.$/u, "").replace(/\s+/gu, " ");
}

/** Номер WhatsApp из `subscriberId` (это wa_id — цифры номера); не цифры (новые ID Meta) — не номер. */
function whatsappPhone(subscriberId: string | null | undefined): string | null {
  const digits = (subscriberId ?? "").trim();
  return /^\d{9,15}$/.test(digits) ? `+${digits}` : null;
}

export interface ChatTitleInput {
  /** Настоящее имя, уже закрытое по праву на телефон и источник (карточка клиента или имя из канала). null — имени нет. */
  name: string | null;
  interest: ChatInterest | null;
  /** Канал как в базе (не скрытый): решает, номер это или «Instagram, …». */
  channel: string | null;
  subscriberId: string | null;
  /** Первое сообщение: день в запасном названии не меняется со временем. */
  createdAt: Date;
  canSeeOrigin: boolean;
  phonesAllowed: boolean;
}

/** Название чата для показа и признак «настоящего имени нет» (кружок тогда несёт метку интереса). */
export function chatDisplayName(input: ChatTitleInput): { name: string; unnamed: boolean } {
  // Ник канала («@nick») без права на источник скрыт: это не имя, а след канала — дальше подпись интереса или «Клиент, день»
  // (ревью 24.12.2026: раньше вместо подписи «Ищет 2к · Сино» стояло голое «Клиент»).
  const name = input.name && (input.canSeeOrigin || clientNameFor(input.name, false) === input.name) ? input.name : null;
  if (name) return { name, unnamed: false };
  if (input.interest?.title) return { name: clientNamePhoneSafe(input.interest.title, input.phonesAllowed), unnamed: true };
  const phone = input.canSeeOrigin && input.channel === "WHATSAPP" ? whatsappPhone(input.subscriberId) : null;
  if (phone) return { name: clientPhoneFor(phone, input.phonesAllowed), unnamed: true };
  const where = input.canSeeOrigin ? CHANNEL_WORD[(input.channel ?? "").toUpperCase()] ?? "Чат" : HIDDEN_ORIGIN_NAME;
  return { name: `${where}, ${chatDay(input.createdAt)}`, unnamed: true };
}

type SourceRow = {
  id: string; draft: unknown; operator: unknown; focusPropertyId: string | null; adProperty: string | null;
  channel: string; subscriberId: string; ownProfileId: string | null;
};
type FactsRow = SourceRow & { profileId: string | null; category: string | null; facts: unknown; avatarKey: string | null };

/** Объект, о котором разговор: память оператора (объект покупателя), иначе узнанный фокус, иначе объект рекламы. */
function propertyIdOf(row: FactsRow): string | null {
  const op = row.operator && typeof row.operator === "object" ? row.operator : null;
  const remembered = op ? Reflect.get(op, "propertyId") : null;
  return (typeof remembered === "string" && remembered) || row.focusPropertyId || row.adProperty || null;
}

/**
 * Интерес и миниатюра для строк ОДНОЙ страницы списка: три запроса по первичному ключу (до сорока id) и один —
 * по объектам страницы, а не по строке (без N+1). Ключ результата: id источника в том виде, как он в списке
 * (`tg_…`, `td_…` или обычный id диалога бота).
 *
 * Объект рекламы здесь — только подпись (о каком объекте человек написал), решений по нему не принимается: решения
 * идут через lib/conversationProperty.ts. Объект из Корзины в подпись не попадает (его не видно в каталоге).
 */
export async function loadChatRowFacts(sourceIds: readonly string[], ownAgentId: string | null): Promise<Map<string, ChatRowFacts>> {
  const out = new Map<string, ChatRowFacts>();
  if (sourceIds.length === 0) return out;
  const bot = sourceIds.filter((id) => !id.startsWith(TG_PREFIX) && !id.startsWith(DIRECT_PREFIX));
  const telegram = sourceIds.filter((id) => id.startsWith(TG_PREFIX)).map((id) => id.slice(TG_PREFIX.length));
  const direct = sourceIds.filter((id) => id.startsWith(DIRECT_PREFIX)).map((id) => id.slice(DIRECT_PREFIX.length));
  const botSql = Prisma.sql`
    SELECT c.id AS id, c."leadDraft" AS draft, c."leadOnlyPending" AS operator,
      CASE WHEN c."customerPropertyFocus"->>'status' = 'resolved' THEN c."customerPropertyFocus"->>'propertyId' END AS "focusPropertyId",
      CASE WHEN COALESCE(c."adTopic", 'property') = 'property' THEN c."adPropertyId" END AS "adProperty",
      c.channel::text AS channel, c."subscriberId" AS "subscriberId", c."contactProfileId" AS "ownProfileId"
    FROM "BotConversation" c
    WHERE c.id = ANY(${bot}::text[])`;
  const tgSql = (table: string, prefix: string, ids: string[]) => Prisma.sql`
    SELECT ${prefix}::text || c.id AS id, c."leadDraft" AS draft, NULL::jsonb AS operator, NULL::text AS "focusPropertyId",
      NULL::text AS "adProperty", 'TELEGRAM'::text AS channel, c."chatId"::text AS "subscriberId", c."contactProfileId" AS "ownProfileId"
    FROM ${Prisma.raw(`"${table}"`)} c
    WHERE c.id = ANY(${ids}::text[])`;
  const [a, b, c] = await Promise.all([
    bot.length ? prisma.$queryRaw<SourceRow[]>(botSql) : Promise.resolve([] as SourceRow[]),
    telegram.length ? prisma.$queryRaw<SourceRow[]>(tgSql("TelegramConversation", TG_PREFIX, telegram)) : Promise.resolve([] as SourceRow[]),
    direct.length ? prisma.$queryRaw<SourceRow[]>(tgSql("TelegramDirectConversation", DIRECT_PREFIX, direct)) : Promise.resolve([] as SourceRow[]),
  ]);
  // Досье строки — одной функцией читателей (своя ссылка чата → цепочка слияний; нет ссылки — признак канала), пакетом.
  const dossierOf = await findConversationDossiers(new Map([...a, ...b, ...c].map((row) => [row.id,
    { channel: row.channel, subscriberId: row.subscriberId, contactProfileId: row.ownProfileId }] as const)));
  // Досье клиента другого агента не подписывает строку и не даёт фото: право на чат не даёт права на чужую карточку.
  const foreign = await foreignDossiers([...dossierOf.values()], ownAgentId);
  const profileRows = dossierOf.size ? await prisma.contactProfile.findMany({ where: { id: { in: [...new Set(dossierOf.values())] } },
    select: { id: true, category: true, facts: true, avatarKey: true } }) : [];
  const profileById = new Map(profileRows.map((p) => [p.id, p]));
  const rows: FactsRow[] = [...a, ...b, ...c].map((row) => {
    const dossierId = dossierOf.get(row.id);
    const dossier = dossierId && !foreign.has(dossierId) ? profileById.get(dossierId) : undefined;
    return { id: row.id, draft: row.draft, operator: row.operator, focusPropertyId: row.focusPropertyId, adProperty: row.adProperty,
      channel: row.channel, subscriberId: row.subscriberId, ownProfileId: row.ownProfileId, profileId: dossier?.id ?? null, category: dossier?.category ?? null, facts: dossier?.facts ?? null, avatarKey: dossier?.avatarKey ?? null };
  });
  const propertyIds = [...new Set(rows.map(propertyIdOf).filter((id): id is string => !!id))];
  const properties = new Map<string, ChatInterestProperty>();
  if (propertyIds.length) {
    const found = await prisma.property.findMany({
      where: { id: { in: propertyIds }, deletedAt: null },
      select: { id: true, shortId: true, rooms: true, landmark: true, type: true, district: { select: { name: true } } },
    });
    for (const p of found) {
      properties.set(p.id, { shortId: p.shortId, rooms: p.rooms, landmark: p.landmark ? hidePhonesCompletely(p.landmark) : null, districtName: p.district?.name ?? null, type: p.type });
    }
  }
  for (const row of rows) {
    const propertyId = propertyIdOf(row);
    out.set(row.id, {
      interest: buildChatInterest({
        draft: row.draft as Record<string, unknown> | null,
        category: row.category,
        facts: row.facts as ContactFacts | null,
        operator: row.operator,
        property: propertyId ? properties.get(propertyId) ?? null : null,
      }),
      avatarKey: row.avatarKey,
      profileId: row.profileId,
    });
  }
  return out;
}
