import { z } from "zod";
import type { ChatMessage } from "../ai/client.js";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { CRM_PUBLISHED_POST_KEYS, crmMediaKeys } from "./ads/crmMediaRegistryKeys.js";
import { customerPropertyScopeKey } from "./customerPropertyScope.js";
import { customerPropertyUrl } from "./customerPropertyUrls.js";
import { expandCustomerShareLink } from "./customerShareLinkExpansion.js";
import { resolvePropertyFromPageUrl } from "./resolvePropertyFromPageUrl.js";
import type { CustomerPropertyRegistry } from "./customerPropertyResolver.js";
import { botMayOffer, botPublicVisibility, BOT_OFFER_SELECT } from "./propertyMatch.js";
import { customerOwnSiteListingId, reconcileCustomerOwnSiteIdentity, type CustomerOwnSiteIdentity } from "./customerOwnSiteIdentity.js";
import { adStillNamesProperty, staleAdPropertyDays } from "./conversationProperty.js";

/**
 * НАША РЕКЛАМА — ТОЖЕ ПУБЛИКАЦИЯ (26.12.2026, чаты Instagram, где пересланная реклама осталась «missing»). Рекламный креатив живёт
 * отдельной публикацией: его номера нет ни в карточке, ни в журналах постов, только в `Ad` (mediaId, код поста, материалы креатива).
 * Старый путь (messengers/sharedMedia.ts::propertyByOtherPublication) его смотрел, ядро — нет. Спрашиваем только когда свои
 * публикации промолчали: у гибкого объявления объектов несколько, и точный ответ карточки оно портить не должно.
 * Материал, доказанно привязанный к объекту, сильнее списка объявления; несколько объектов — все (решит resolver: неоднозначно).
 * Срок рекламы здесь не спрашиваем: клиент сам прислал этот пост, а не пришёл по старой метке.
 */
async function adCandidates(match: { mediaIds: string[] } | { shortcode: string }): Promise<string[]> {
  const found = "shortcode" in match
    ? Prisma.sql`a."postShortcode" = ${match.shortcode}`
    : Prisma.sql`(a."mediaId" IN (${Prisma.join(match.mediaIds)}) OR asset."hit")`;
  const ids = "shortcode" in match ? [match.shortcode] : match.mediaIds;
  const rows = await prisma.$queryRaw<{ propertyId: string }[]>(Prisma.sql`
    SELECT DISTINCT p."id" AS "propertyId" FROM "Ad" a
    LEFT JOIN LATERAL (
      SELECT true AS "hit", item->>'propertyId' AS "propertyId"
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a."creativeAssets") = 'array' THEN a."creativeAssets" ELSE '[]'::jsonb END) item
      WHERE item->>'id' IN (${Prisma.join(ids)}) OR item->>'videoId' IN (${Prisma.join(ids)})
    ) asset ON true
    LEFT JOIN "AdProperty" link ON link."adId" = a."id" AND asset."propertyId" IS NULL
    JOIN "Property" p ON p."id" = COALESCE(asset."propertyId", link."propertyId", a."propertyId")
    WHERE a."platform" = 'META' AND a."excluded" = false AND ${found} LIMIT 9`);
  return rows.map((row) => row.propertyId);
}

async function mediaCandidates(reference: string): Promise<string[]> {
  const own = await ownPublicationCandidates(reference);
  if (own.length || !/^[A-Za-z0-9_-]{1,200}$/.test(reference)) return own;
  return adCandidates({ mediaIds: crmMediaKeys(reference) });
}

/** Same CRM_MEDIA full/tail convention. DISTINCT+LIMIT9 preserves ambiguity. */
async function ownPublicationCandidates(reference: string): Promise<string[]> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(reference)) return [];
  const keys = crmMediaKeys(reference);
  const query = async (tail: boolean) => {
    const key = tail ? keys[keys.length - 1] : reference;
    const rows = await prisma.$queryRaw<{ propertyId: string }[]>(Prisma.sql`
      SELECT DISTINCT matches."propertyId" FROM (
        SELECT p."id" AS "propertyId" FROM "Property" p
        CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(p."publishedPostIds") = 'object'
          THEN p."publishedPostIds" ELSE '{}'::jsonb END) entry
        WHERE entry.key IN (${Prisma.join(CRM_PUBLISHED_POST_KEYS)}) AND jsonb_typeof(entry.value) = 'string'
          AND (CASE WHEN ${tail} THEN regexp_replace(entry.value #>> '{}', '^.*_', '')
            ELSE entry.value #>> '{}' END) = ${key}
        UNION ALL
        SELECT "propertyId" FROM "PropertyPhotoPost" WHERE "status" = 'PUBLISHED'
          AND ((CASE WHEN ${tail} THEN regexp_replace("mediaId", '^.*_', '') ELSE "mediaId" END) = ${key}
            OR (CASE WHEN ${tail} THEN regexp_replace("secondaryId", '^.*_', '') ELSE "secondaryId" END) = ${key})
        UNION ALL
        SELECT "propertyId" FROM "PropertyStoryPost"
          WHERE (CASE WHEN ${tail} THEN regexp_replace("mediaId", '^.*_', '') ELSE "mediaId" END) = ${key}
        UNION ALL
        SELECT "propertyId" FROM "PropertySocialRepost" WHERE "status" = 'PUBLISHED'
          AND ((CASE WHEN ${tail} THEN regexp_replace("mediaId", '^.*_', '') ELSE "mediaId" END) = ${key}
            OR (CASE WHEN ${tail} THEN regexp_replace("secondaryId", '^.*_', '') ELSE "secondaryId" END) = ${key})
        UNION ALL
        SELECT unnest("propertyIds") FROM "SocialDigestPost" WHERE "status" = 'PUBLISHED'
          AND ((CASE WHEN ${tail} THEN regexp_replace("mediaId", '^.*_', '') ELSE "mediaId" END) = ${key}
            OR (CASE WHEN ${tail} THEN regexp_replace("secondaryId", '^.*_', '') ELSE "secondaryId" END) = ${key})
      ) matches LIMIT 9`);
    return rows.map((row) => row.propertyId);
  };
  const exact = await query(false);
  // A bare tail can name both a composite ID and an exact bare ID. Only a
  // qualified ID may prefer an exact match over unrelated tail collisions.
  if (reference.includes("_") && exact.length) return exact;
  return [...new Set([...exact, ...await query(true)])].slice(0, 9);
}

function sameInstagramPost(link: string | null, shortcode: string): boolean {
  const parsed = link ? customerPropertyUrl(link) : null;
  return parsed?.kind === "instagram" && parsed.shortcode === shortcode;
}

/** Объекты по коду поста в журналах публикаций; код сверяется целиком, подборка из нескольких объектов отдаёт все. */
async function publicationsByShortcode(shortcode: string): Promise<string[]> {
  const where = { status: "PUBLISHED", permalink: { contains: `/${shortcode}` } };
  const [photos, reposts, digests] = await Promise.all([
    prisma.propertyPhotoPost.findMany({ where, select: { permalink: true, propertyId: true }, take: 9 }),
    prisma.propertySocialRepost.findMany({ where, select: { permalink: true, propertyId: true }, take: 9 }),
    prisma.socialDigestPost.findMany({ where, select: { permalink: true, propertyIds: true }, take: 9 }),
  ]);
  const rows = [...photos, ...reposts].map((row) => ({ permalink: row.permalink, ids: [row.propertyId] }))
    .concat(digests.map((row) => ({ permalink: row.permalink, ids: row.propertyIds })));
  return [...new Set(rows.filter((row) => sameInstagramPost(row.permalink, shortcode)).flatMap((row) => row.ids))].slice(0, 9);
}

export const customerPropertyRegistry: CustomerPropertyRegistry = {
  async ad(id) {
    const ad = await prisma.ad.findUnique({
      where: { platform_externalId: { platform: "META", externalId: id } },
      select: { propertyId: true, status: true, stopTime: true, properties: { select: { propertyId: true }, take: 9 } },
    });
    if (!ad) return null;
    // Срок годности рекламы — одна дверь (lib/conversationProperty.ts, 05.12.2026): снятое или давно остановленное
    // объявление объект разговора не называет (метка остаётся статистике), признак становится нейтральным.
    if (!adStillNamesProperty(ad, await staleAdPropertyDays())) return { ids: [] };
    return { ids: [...new Set([ad.propertyId, ...ad.properties.map((item) => item.propertyId)].filter((item): item is string => !!item))] };
  },
  media: mediaCandidates,
  expandShare: (share) => expandCustomerShareLink(share),
  async url(url) {
    if (url.kind === "site") {
      // The pure origin/format gate above precedes this existing read-only helper.
      const id = await resolvePropertyFromPageUrl(url.url);
      return id ? [id] : [];
    }
    if (url.kind === "media") return mediaCandidates(url.mediaId);
    const rows = await prisma.property.findMany({
      where: { OR: ["p", "reel", "reels"].map((kind) => ({ instagramUrl: { contains: `/${kind}/${url.shortcode}` } })) },
      select: { id: true, instagramUrl: true }, take: 9,
    });
    // A capped partial prefix scan cannot prove that the sole exact match is unique.
    if (rows.length === 9) return rows.map((row) => row.id);
    const cards = rows.filter((row) => sameInstagramPost(row.instagramUrl, url.shortcode)).map((row) => row.id);
    if (cards.length) return cards;
    // В карточке — одна ссылка, а публикаций у объекта больше: повтор ролика, фото-пост, подборка, реклама (26.12.2026).
    const posts = await publicationsByShortcode(url.shortcode);
    return posts.length ? posts : adCandidates({ shortcode: url.shortcode });
  },
  async selector(reference) {
    const uuid = /^uuid:(.+)$/.exec(reference)?.[1];
    if (uuid && z.string().uuid().safeParse(uuid).success) {
      const row = await prisma.property.findUnique({ where: { id: uuid }, select: { id: true } });
      return row ? [row.id] : [];
    }
    const short = /^short:([1-9]\d{0,8})$/.exec(reference)?.[1];
    if (!short) return [];
    const row = await prisma.property.findUnique({ where: { shortId: Number(short) }, select: { id: true } });
    return row ? [row.id] : [];
  },
  async reply(mid, scope) {
    const row = await prisma.botConversation.findUnique({
      where: { id: scope.conversationId }, select: { messages: true, accountId: true, channel: true, subscriberId: true, endpointScopeId: true },
    });
    if (!row || row.accountId !== scope.accountId || row.channel !== scope.channel ||
        (scope.accountId === null && scope.channel !== "WEBSITE" && !scope.endpointScopeId) ||
        (scope.endpointScopeId && row.endpointScopeId !== scope.endpointScopeId) ||
        customerPropertyScopeKey(row.channel, row.subscriberId, row.accountId, scope.endpointScopeId) !== scope.scopeKey) return [];
    const messages = Array.isArray(row.messages) ? row.messages as unknown as ChatMessage[] : [];
    const ids: string[] = [];
    for (const message of messages) {
      if (message.role !== "assistant" || message.by?.kind !== "bot") continue;
      if (message.customerPropertyDelivery && message.customerPropertyDelivery.status !== "accepted") continue;
      if (message.mid !== mid && message.mid2 !== mid && !message.attachments?.some((attachment) => attachment.mid === mid)) continue;
      const ref = message.customerPropertyReference;
      if (ref?.scopeKey === scope.scopeKey && z.string().uuid().safeParse(ref.propertyId).success) ids.push(ref.propertyId);
      // Legacy website cards contain server-built public short IDs, never model fields.
      else if (scope.channel === "WEBSITE" && message.propertyCard?.shortId) {
        const property = await prisma.property.findUnique({ where: { shortId: message.propertyCard.shortId }, select: { id: true } });
        if (property) ids.push(property.id);
      } else {
        // Legacy showcase link messages are server-built public links. Match
        // a complete link only, never an arbitrary number in model prose.
        const parsed = customerPropertyUrl(message.content.trim());
        if ("url" in parsed) ids.push(...await customerPropertyRegistry.url(parsed));
      }
    }
    return [...new Set(ids)].slice(0, 9);
  },
};

/** An elected original CORE turn supplies the bounded anonymous reader. The
 * ordinary registry remains business reads only; no hidden network on intake. */
export function customerPropertyRegistryWithOwnSiteRead(read: (siteId: number) => Promise<CustomerOwnSiteIdentity | null>): CustomerPropertyRegistry {
  return { ...customerPropertyRegistry, async url(url) {
    const siteId = url.kind === "site" ? customerOwnSiteListingId(url.url) : null;
    if (siteId === null) return customerPropertyRegistry.url(url);
    const identity = await read(siteId);
    if (!identity) return [];
    const rows = await prisma.property.findMany({ where: { OR: [ { siteListingId: siteId },
      ...(identity.crmShortId === null ? [] : [{ shortId: identity.crmShortId }]) ] },
      select: { ...BOT_OFFER_SELECT, id: true, shortId: true }, take: 9 });
    return reconcileCustomerOwnSiteIdentity(identity, rows.map(row => ({ ...row,
      publicStatusReadable: botMayOffer(row) || row.status === "SOLD" && botPublicVisibility(row) })));
  } };
}
