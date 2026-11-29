import { distanceMeters, isInstagramLink } from "@royal-home/shared";
import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { placesMentioned, sameWord, type IndexedPlace } from "../ai/geoMentions.js";
import { geoMatchKey } from "./geoNormalize.js";
import { budgetWindowTjs, loadMatchPolicy } from "./matchPolicy.js";
import { loadMoneyContext, priceCeilingFilter, toTjs } from "./money.js";
import { propertyOwnerAgentId } from "./propertyOwner.js";
import { comparePrice, foldOA, fuzzyPlaceWord, isFreshProperty, placeTypeHits, placeTypeWords } from "./propertyClueScoring.js";
import { isRudakiProperty, isSuburbanProperty, propertyOutsideServiceArea, queryOutsideServiceArea } from "./suburbanProperty.js";
import { RUDAKI_DISTRICT_NAME } from "./serviceArea.js";
import { siteListingUrl } from "./siteListingUrl.js";
import { resolveCallPropertyHint } from "./telephony/resolveCallProperty.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { semanticPropertySearch } from "./embeddingSearch.js";
import { stripPhones } from "../ai/embeddings.js";

/**
 * ПОДБОР ОБЪЕКТОВ ПОД ЗАПРОС ПОКУПАТЕЛЯ — ОДИН НА ВСЕ КАНАЛЫ (вынесено 24.09.2026).
 *
 * Жил внутри чат-бота (ai/leadQualifier.ts::searchMatchingProperties). Консультант
 * на телефоне ищет квартиры тем же запросом (lib/telephony/liveVoiceConsultant.ts):
 * две копии разошлись бы в первом же исправлении — скажем, в пересчёте бюджета по
 * курсу, — и клиенту в WhatsApp и по телефону называли бы разные квартиры под одну
 * и ту же просьбу. Здесь — ЧТО найти и в каком порядке; как это сказать, решает
 * канал.
 *
 * Показываем только то, что можно предложить: правило BOTS_OFFER_MODE ниже.
 */

/**
 * ЧТО БОТАМ МОЖНО ПРЕДЛАГАТЬ — ОДНО ПРАВИЛО (10.10.2026, аудит поиска P0-5).
 *
 * Решение владельца 10.10.2026: «показывай, если в продаже и есть публикация». До
 * него боты (чат и голос) видели только опубликованное на сайте: 9 объектов в
 * продаже не на сайте (у 8 — ролик в Instagram, цена там публичная) подбор не
 * находил никогда, а робот по объявлению из рилса отвечал «только лично, без цены».
 *
 * Режимы — чтобы правило менялось одной строкой, а не правкой четырёх каналов:
 *  - "site_only" — только опубликованное на сайте (как было до 10.10.2026);
 *  - "site_or_publication" — на сайте ИЛИ есть публичная публикация (по умолчанию):
 *    ссылка на Instagram в `instagramUrl` (именно instagram.com — телеграм-ссылка на
 *    закрытый канал публикацией не считается, правило владельца 13.08.2026, см.
 *    packages/shared/src/instagramLink.ts) либо непустой `publishedChannels` —
 *    каналы, куда CRM реально выложила ролик (FB, YouTube, Telegram-канал, TikTok,
 *    Threads; фантомы оттуда вычёркивает ночная сверка lib/publishedChannelsAudit.ts);
 *  - "all" — всё в продаже, кроме закрытых.
 *
 * В любом режиме: только в продаже или в брони (AVAILABLE/RESERVED; подбор сверху
 * сужает до AVAILABLE), не в Корзине и НИКОГДА не закрытое «только для своих»
 * (offSite — его цену знают только свои, решение владельца 14.09.2026).
 *
 * Два вида одного правила: условие выборки (`botOfferableWhere`) и проверка уже
 * прочитанной карточки (`botMayOffer`). Расходиться им нельзя — сверяет тест
 * bots-offer-rule.test.ts на одних и тех же карточках в базе.
 */
export type BotOfferMode = "site_only" | "site_or_publication" | "all";
export const BOTS_OFFER_MODE: BotOfferMode = "site_or_publication";

/** Статусы «в продаже» для ботов: бронь — тоже, честно с пометкой «в брони». */
const BOT_OFFER_STATUSES = ["AVAILABLE", "RESERVED"] as const;

/**
 * Ссылка на Instagram — та же граница, что `isInstagramLink` (начало адреса, без
 * учёта регистра), но в виде, который база проверяет ровно так же: префиксы ниже
 * и `startsWith` без учёта регистра. Отличие от `isInstagramLink` одно — пробел в
 * начале строки здесь не прощается (базе его не обрезать), — и это сознательно:
 * так выборка и проверка карточки дают один результат на любой строке.
 */
const INSTAGRAM_PREFIXES = ["https://instagram.com/", "http://instagram.com/", "https://www.instagram.com/", "http://www.instagram.com/"];

function hasInstagramPublication(url: string | null | undefined): boolean {
  if (!url) return false;
  const low = url.toLowerCase();
  return INSTAGRAM_PREFIXES.some((prefix) => low.startsWith(prefix));
}

/** Поля карточки, по которым решается «можно предлагать». Все обязательны:
 *  забытое в select поле иначе молча превратилось бы в «нельзя». */
export interface BotOfferFields {
  status: string;
  deletedAt: Date | null;
  offSite: boolean;
  publishedOnSite: boolean;
  instagramUrl: string | null;
  publishedChannels: string[];
}

/** Условие выборки «можно предлагать ботом» — для всех запросов каналов. Кладётся
 *  в `AND`, а не разворачивается в where: внутри есть свой `OR`. */
export function botOfferableWhere(mode: BotOfferMode = BOTS_OFFER_MODE): Prisma.PropertyWhereInput {
  const base: Prisma.PropertyWhereInput = { status: { in: [...BOT_OFFER_STATUSES] }, deletedAt: null, offSite: false };
  if (mode === "all") return base;
  if (mode === "site_only") return { ...base, publishedOnSite: true };
  return {
    ...base,
    OR: [
      { publishedOnSite: true },
      { OR: INSTAGRAM_PREFIXES.map((prefix) => ({ instagramUrl: { startsWith: prefix, mode: "insensitive" as const } })) },
      { publishedChannels: { isEmpty: false } },
    ],
  };
}

/** То же для уже прочитанной карточки: можно ли называть цену и адрес. */
export function botMayOffer(p: BotOfferFields, mode: BotOfferMode = BOTS_OFFER_MODE): boolean {
  return (BOT_OFFER_STATUSES as readonly string[]).includes(p.status) && botPublicVisibility(p, mode);
}

/** Publication/privacy only. This is deliberately NOT permission to offer,
 * book or contact an owner; those still require botMayOffer and current state. */
export function botPublicVisibility(p: BotOfferFields, mode: BotOfferMode = BOTS_OFFER_MODE): boolean {
  if (p.deletedAt || p.offSite) return false;
  if (mode === "all") return true;
  if (mode === "site_only") return p.publishedOnSite;
  return p.publishedOnSite || hasInstagramPublication(p.instagramUrl) || p.publishedChannels.length > 0;
}

/** Что выбрать из базы, чтобы решить botMayOffer и собрать botOfferLink. */
export const BOT_OFFER_SELECT = {
  status: true,
  deletedAt: true,
  offSite: true,
  publishedOnSite: true,
  instagramUrl: true,
  publishedChannels: true,
  siteListingId: true,
} as const;

/**
 * ССЫЛКА НА ОБЪЕКТ ДЛЯ КЛИЕНТА — ОДНА НА ВСЕ КАНАЛЫ БОТОВ (10.10.2026).
 *
 * Страница на сайте есть только у опубликованного там объекта; у остального
 * предлагаемого ссылка — публикация в Instagram. Нет ни того ни другого (объект
 * виден ботам по ролику в другом канале, адрес которого не хранится) — `null`:
 * ссылку не отправляем и не придумываем (раньше сюда подставлялся by-crm адрес
 * сайта, который для неопубликованного объекта ведёт на пустую страницу).
 *
 * Порядок: в чате сайта — сайт первым (посетитель уже там, см. propertyLink в
 * ai/leadQualifier.ts); в мессенджерах — пост Instagram первым (открывается внутри
 * приложения); в СМС и остальном — сайт первым (там фото, видео и карта).
 */
export function botOfferLink(
  p: { id: string; publishedOnSite: boolean; siteListingId?: number | null; instagramUrl?: string | null },
  prefer: "site" | "instagram" = "site"
): string | null {
  const site = siteListingUrl({ id: p.id, publishedOnSite: p.publishedOnSite, siteListingId: p.siteListingId ?? null });
  const instagram = isInstagramLink(p.instagramUrl) ? p.instagramUrl.trim() : null;
  return prefer === "instagram" ? instagram ?? site : site ?? instagram;
}

/** Место, названное клиентом, с точкой на карте (ai/geoMentions.ts). */
export interface MatchPlace {
  name: string;
  lat: number;
  lng: number;
  /** Насколько далеко от места объект ещё «рядом». */
  radiusM: number;
}

export interface PropertyMatchQuery {
  /** Официальный район (District.name) — как его пишет чат-бот в districtName. */
  districtName?: string | null;
  type?: string | null;
  /**
   * Сколько комнат просили. Точное число — первым; ±допуск политики
   * (`roomsTolerance`, по умолчанию 1) — следом, с пометкой; дальше — не предлагаем
   * (P0-1: «двушка» не превращается в семикомнатную).
   */
  rooms?: number | null;
  /** Бюджет в СОМОНИ: цены в базе бывают и в долларах, пересчёт по курсу здесь. */
  budgetMin?: number | null;
  budgetMax?: number | null;
  /** Место с точкой: район ИЛИ радиус, ближе — выше (P1-1). */
  place?: MatchPlace | null;
  /** Слова ориентира — сверяются с «Ориентиром», адресом и заголовком карточки. */
  placeText?: string | null;
  /** Ищет за городом (Вахдат, Варзоб, дача) — true; иначе загородное не подсовываем (P0-4). */
  suburban?: boolean | null;
  /** «Подешевле» — по цене, а не по близости к запросу (P1-7). */
  sort?: "best" | "cheap" | null;
  /** С ремонтом / без ремонта (коробка). */
  renovation?: "with" | "without" | null;
  /** Новостройка / вторичка. */
  market?: "NEW_BUILD" | "SECONDARY" | null;
  /** Признаки из «Характеристик» (Property.details). */
  furniture?: boolean | null;
  parking?: boolean | null;
  material?: string | null;
}

/** Насколько объект подходит — каналу, чтобы сказать честно («на комнату больше»). */
export interface MatchFit {
  score: number;
  /** Комнат больше (+) или меньше (−) просимого; 0 — ровно; null — не сравнивали. */
  roomsDelta: number | null;
  /** Дороже названного потолка, но в допуске политики. */
  overBudget: boolean;
  /** Дешевле названного минимума больше допуска. */
  belowBudget: boolean;
  /** Метры до названного места; null — места нет или у объекта нет точки. */
  distanceM: number | null;
  /** Не в названном районе — попал по близости к месту. */
  outsideDistrict: boolean;
  suburban: boolean;
}

/** Предел выборки: каталог — десятки объектов, но запрос идёт в живом ходе разговора. */
export const PROPERTY_MATCH_POOL = 500;

const ROOMS_EXACT = 3;
const ROOMS_NEAR = 1;
const BUDGET_INSIDE = 2;
const BUDGET_NEAR_MIN = 1;
const PLACE_NEAR = 3;
const PLACE_CLOSE_BONUS = 1;
const PLACE_WORDS = 2;
const WISH_MATCH = 2;
const WISH_MISMATCH = -2;
const SUBURB_UNASKED = -3;

/** Слова районов не выделяют объект: «Сино» есть в адресе у каждого третьего. */
const DISTRICT_WORDS = ["сино", "фирдавси", "шохмансур", "исмоили", "сомони"];

function placeWords(text: string | null | undefined): string[] {
  return words(text).filter((w) => !DISTRICT_WORDS.some((d) => sameWord(d, w)));
}

function detailValue(details: unknown, key: string): string | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const v = (details as Record<string, unknown>)[key];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Совпадение пожелания с признаком карточки: +, −, 0 (признак не заполнен). */
function wish(wanted: boolean | null | undefined, has: boolean | null): number {
  if (wanted == null || has == null) return 0;
  return wanted === has ? WISH_MATCH : WISH_MISMATCH;
}

export async function findMatchingProperties(
  query: PropertyMatchQuery,
  options: {
    alreadyShownShortIds?: number[];
    limit?: number;
    /** Сужение выборки (тест-каталог, отдельная витрина). */
    scope?: Prisma.PropertyWhereInput;
    /**
     * Слова клиента для поиска по смыслу (29.11.2026, журнал 2026-11-29-embeddings-stage2): «тихо», «рядом школа».
     * Только переставляет внутри уже подходящих по жёстким условиям, рубильник botSemanticPropertiesEnabled.
     */
    semanticText?: string;
  } = {}
) {
  let districtId: string | undefined;
  if (query.districtName) {
    const d = await prisma.district.findFirst({ where: { name: query.districtName } });
    districtId = d?.id;
  }
  // Бюджет клиента — в сомони, цены в базе бывают и в долларах: курс нужен обеим
  // границам, берём его один раз и только когда бюджет вообще назван.
  const budgetNamed = !!(query.budgetMin || query.budgetMax);
  const [usdToTjs, policy] = await Promise.all([
    // «Подешевле» сравнивает цены в разных валютах — курс нужен и ему.
    budgetNamed || query.sort === "cheap" ? loadMoneyContext().then((m) => m.usdToTjs) : Promise.resolve(1),
    loadMatchPolicy(),
  ]);
  // Допуск бюджета и комнат — те же, что у подбора агентам (lib/matchPolicy.ts, P1-2).
  const window = budgetWindowTjs(query.budgetMin || null, query.budgetMax || null, policy);
  const roomsAsked = query.rooms && query.type !== "LAND" ? query.rooms : null;
  const and: Prisma.PropertyWhereInput[] = [];
  if (window.max !== null) and.push(priceCeilingFilter(window.max, "TJS", usdToTjs));
  if (roomsAsked) {
    and.push({
      OR: [{ rooms: null }, { rooms: { gte: roomsAsked - policy.roomsTolerance, lte: roomsAsked + policy.roomsTolerance } }],
    });
  }
  if (options.scope) and.push(options.scope);
  // Что ботам можно предлагать — одно правило (botOfferableWhere выше, P0-5).
  and.push(botOfferableWhere());
  const place = query.place ?? null;
  // Район Рудаки — зона с 15.11.2026, но для поиска он за городом (lib/serviceArea.ts): «дом в районе Рудаки» —
  // загородные объекты ИМЕННО этого района, а не весь пригород (Вахдат, Варзоб) по близости к проспекту Рудаки.
  const rudakiAsked = query.districtName === RUDAKI_DISTRICT_NAME;
  // Пригород (Вахдат, Варзоб, Гиссар) — не зона (владелец 16.11.2026): такой запрос не ищем вовсе.
  if (queryOutsideServiceArea({ suburban: query.suburban, districtName: query.districtName })) return [];
  const suburbanAsked = !!query.suburban || rudakiAsked;
  const pool = await prisma.property.findMany({
    where: {
      status: "AVAILABLE",
      deletedAt: null,
      // Есть место с точкой или ищут за городом — район проверяем ниже (район ИЛИ радиус).
      ...(districtId && !place && !suburbanAsked ? { districtId } : {}),
      ...(query.type ? { type: query.type as never } : {}),
      AND: and,
    },
    include: { district: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
    take: PROPERTY_MATCH_POOL,
  });

  const priceTjs = (p: { price: unknown; currency: string }): number =>
    p.currency === "USD" ? Number(p.price) * usdToTjs : Number(p.price);
  const askedWords = placeWords([query.placeText, place?.name].filter(Boolean).join(" "));

  /**
   * РАНЖИРОВАНИЕ ВМЕСТО «СВЕЖЕСТИ» (10.10.2026, аудит поиска P0-1, P1-1, P1-3, P1-7).
   *
   * Раньше пул из 24 самых свежих резался до трёх только по нижней границе бюджета:
   * на «двушку в Исмоили Сомони» первыми шли две семикомнатные, а все три настоящие
   * двушки района в выдачу не попадали. Теперь каждый объект получает баллы за
   * близость к запросу: точные комнаты, бюджет, место (по карте и словами), признаки
   * из «Характеристик»; свежесть — только последний ключ (сортировка стабильная).
   */
  const ranked: { p: (typeof pool)[number]; fit: MatchFit }[] = [];
  for (const p of pool) {
    const suburban = isSuburbanProperty(p);
    if (suburbanAsked && !suburban) continue;
    // Объект за городом не в районе Рудаки не предлагаем никогда (владелец 16.11.2026: «Загород не берём»).
    if (propertyOutsideServiceArea(p)) continue;
    if (rudakiAsked && !isRudakiProperty(p)) continue;
    // Район или место названы — загородный дом «в Шохмансуре» не предлагаем (P0-4).
    if (!suburbanAsked && suburban && (districtId || place)) continue;

    const lat = p.lat != null ? Number(p.lat) : NaN;
    const lng = p.lng != null ? Number(p.lng) : NaN;
    const distanceM =
      place && Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 ? Math.round(distanceMeters(place.lat, place.lng, lat, lng)) : null;
    const near = distanceM !== null && place !== null && distanceM <= place.radiusM;
    const inDistrict = !!districtId && p.districtId === districtId;
    // Район ИЛИ радиус — как у подбора агентам (routes/matching.ts::districtOrRadiusMatch).
    if (place && districtId && !suburbanAsked && !inDistrict && !near) continue;

    let score = 0;
    let roomsDelta: number | null = null;
    if (roomsAsked && p.rooms != null) {
      roomsDelta = p.rooms - roomsAsked;
      score += roomsDelta === 0 ? ROOMS_EXACT : ROOMS_NEAR;
    }

    const price = priceTjs(p);
    let overBudget = false;
    let belowBudget = false;
    if (budgetNamed) {
      const min = query.budgetMin || null;
      const max = query.budgetMax || null;
      if ((min === null || price >= min) && (max === null || price <= max)) score += BUDGET_INSIDE;
      else if (max !== null && price > max) overBudget = true;
      else if (min !== null && window.min !== null && price >= window.min) score += BUDGET_NEAR_MIN;
      else if (min !== null) {
        // Чем дальше ниже названного минимума, тем ниже: «от 600 тысяч» за 150 — в хвост.
        belowBudget = true;
        score -= 2 + Math.round(((min - price) / min) * 10);
      }
    }

    if (near) score += PLACE_NEAR + (distanceM! <= place!.radiusM / 2 ? PLACE_CLOSE_BONUS : 0);
    if (askedWords.length > 0 && anySameWord(askedWords, words([p.landmark, p.address, p.title].filter(Boolean).join(" "))) > 0) {
      score += PLACE_WORDS;
    }

    if (query.renovation) {
      const renovated = p.condition === "GOOD" || p.condition === "EXCELLENT" ? true : p.condition === "NEEDS_REPAIR" ? false : null;
      score += wish(query.renovation === "with", renovated);
    }
    if (query.market && p.marketType) score += p.marketType === query.market ? WISH_MATCH : WISH_MISMATCH;
    const furniture = detailValue(p.details, "furniture");
    score += wish(query.furniture, furniture ? furniture !== "Без мебели" : null);
    const parking = detailValue(p.details, "parking");
    score += wish(query.parking, parking ? parking !== "Нет" : null);
    const material = detailValue(p.details, "material");
    if (query.material && material) score += material === query.material ? WISH_MATCH : WISH_MISMATCH;

    // Тип назван, района нет — загородное в хвост и с пометкой.
    if (suburban && !suburbanAsked) score += SUBURB_UNASKED;

    ranked.push({
      p,
      fit: { score, roomsDelta, overBudget, belowBudget, distanceM, outsideDistrict: !!districtId && !inDistrict, suburban },
    });
  }

  // Смысл слов клиента — бонус к баллам, а не фильтр: район, цена и комнаты остаются жёсткими условиями выше.
  const semanticBonus = await semanticBonusFor(options.semanticText, ranked.map((r) => r.p.id));
  for (const r of ranked) r.fit.score += semanticBonus.get(r.p.id) ?? 0;

  const byFit =
    query.sort === "cheap"
      ? (a: (typeof ranked)[number], b: (typeof ranked)[number]) => priceTjs(a.p) - priceTjs(b.p) || b.fit.score - a.fit.score
      : (a: (typeof ranked)[number], b: (typeof ranked)[number]) => b.fit.score - a.fit.score;
  // Уже показанные — в хвост (20.09.2026: «у вас всего три квартиры»), но не вон:
  // если другого под запрос нет, список не пустеет.
  const shown = new Set(options.alreadyShownShortIds ?? []);
  return [
    ...ranked.filter((r) => !shown.has(r.p.shortId)).sort(byFit),
    ...ranked.filter((r) => shown.has(r.p.shortId)).sort(byFit),
  ]
    .slice(0, options.limit ?? 3)
    .map((r) => ({ ...r.p, match: r.fit }));
}

export type MatchedProperty = Awaited<ReturnType<typeof findMatchingProperties>>[number];

/** Бонус «ближе по смыслу» первым трём из пула: +2 (как совпавшее пожелание), следующим трём +1. */
export const SEMANTIC_TOP_BONUS = 2;
/** Живой ход разговора: вектор запроса ждём не дольше этого, иначе подбор как раньше. */
export const SEMANTIC_MATCH_TIMEOUT_MS = 2_500;

export async function semanticBonusFor(text: string | undefined, poolIds: string[]): Promise<Map<string, number>> {
  const bonus = new Map<string, number>();
  const trimmed = text?.trim();
  if (!trimmed || poolIds.length < 2) return bonus;
  try {
    if (!(await automationSwitchOn("botSemanticPropertiesEnabled"))) return bonus;
    const ranked = await semanticPropertySearch(stripPhones(trimmed).slice(0, 1500), {
      limit: poolIds.length,
      prefilter: { ids: poolIds },
      embedding: { maxAttempts: 1, signal: AbortSignal.timeout(SEMANTIC_MATCH_TIMEOUT_MS) },
    });
    ranked.slice(0, 3).forEach((r) => bonus.set(r.propertyId, SEMANTIC_TOP_BONUS));
    ranked.slice(3, 6).forEach((r) => bonus.set(r.propertyId, 1));
  } catch {
    // Таймаут или сбой — подбор без смысла, как до 29.11; причину отказа модели уже записал embedText.
  }
  return bonus;
}

/**
 * Пометка подбора словами — одна на оба канала: чат-бот печатает её в строке объекта,
 * голос получает в ответе функции. Пусто — объект подходит ровно.
 */
export function matchFitNote(fit: MatchFit): string | null {
  const notes: string[] = [];
  if (fit.roomsDelta && fit.roomsDelta > 0) notes.push(`комнат на ${fit.roomsDelta} больше, чем просили`);
  if (fit.roomsDelta && fit.roomsDelta < 0) notes.push(`комнат на ${-fit.roomsDelta} меньше, чем просили`);
  if (fit.overBudget) notes.push("чуть дороже названного бюджета");
  if (fit.belowBudget) notes.push("заметно дешевле названного минимума");
  if (fit.outsideDistrict) notes.push("в соседнем районе, но рядом с названным местом");
  if (fit.suburban) notes.push("за городом");
  return notes.length ? notes.join("; ") : null;
}

/**
 * КАКОЙ ИМЕННО НАШ ОБЪЕКТ ИМЕЕТ В ВИДУ ЗВОНЯЩИЙ (24.09.2026).
 *
 * Владелец 24.09, после ПК-000475: «если клиент сразу сказал, что видел
 * объявление, и явно интересуется нашим объектом, который уже в публикации, —
 * и робозвонок, и звонок оператору должны определить его точно, по всем
 * параметрам… все объекты на ладони… и ориентиры, и по карте».
 *
 * Одна функция на оба пути, чтобы по одному и тому же описанию оператор и
 * робозвонок находили один и тот же объект:
 *  - разбор звонка оператора (lib/telephony/qualifyIncoming.ts) — найденный
 *    объект уводит лид его агенту (own_property_explicit);
 *  - робозвонок (get_property в lib/telephony/liveVoicePropertyTools.ts) —
 *    рассказывает про объект или переспрашивает, если подходят несколько.
 *
 * Живёт рядом с подбором (findMatchingProperties выше): там — несколько
 * вариантов под запрос («двушка в Сино до 50 тысяч»), здесь — ОДИН объект,
 * который человек уже видел. Один модуль на все каналы, чтобы правило «что мы
 * показываем и как понимаем приметы» было в одном месте.
 *
 * КАК. Сначала прежний прямой поиск по номеру, ЖК, адресу (resolveCallPropertyHint):
 * нашёл ровно один — это он. Иначе каждый опубликованный объект в продаже
 * объект в продаже (и в брони) получает баллы за совпавшие приметы:
 *  - цена (с учётом валюты — сравнение в сомони по курсу справочника);
 *  - ориентир словами — в поле «Ориентир», адресе или заголовке карточки;
 *  - ориентир по карте — место из справочника города (ориентиры, улицы, мкр,
 *    народные точки — ai/geoMentions.ts) и расстояние от него до точки объекта;
 *  - район, комнаты, этаж, этажность, площадь.
 * Проданный за последние 90 дней объект тоже узнаётся — со статусом, чтобы
 * канал честно сказал «этот уже продан» и предложил похожие, а не молчал.
 * Противоречие снимает баллы, а не вычёркивает (24.09.2026, ОБ-000118): тип и
 * комнаты в карточке заводит человек, а в звонке их называет человек и
 * пересказывает модель, — ошибиться может любая сторона. С 26.11.2026 НЕ
 * ВЫЧЁРКИВАЕТ И ЦЕНА (ПК-001086: расшифровка потеряла первую цифру, «165 ҳазор»
 * вместо 965 000, и прежнее вето по цене отбросило ровно тот объект, о котором
 * шла речь). Расхождение цены теперь снимает баллы, типичные ошибки — другая
 * валюта, потерянные тысячи, одна неверная цифра — дают маленький плюс
 * (lib/propertyClueScoring.ts). Бюджет клиента (`budgetTjs`) — не цена объекта,
 * по нему только мягко. Ориентиры сравниваются с допуском на написание
 * («Казакон» = «Қазоқон»), вид места — по-таджикски и по-русски одно слово
 * («масҷид» = «мечеть»), свежий объект (ролик только что вышел) получает +1.
 *
 * ЧТОБЫ НЕ ПРОМАХНУТЬСЯ. Объект считается найденным, только если среди примет
 * есть МЕСТО (ориентир словами, по карте или слово из адреса — район один не в
 * счёт: он слишком широк) либо точное описание: цена + площадь + район или, по
 * решению владельца 24.09.2026, цена + площадь + комнаты + этаж; баллов хватает и отрыв от второго кандидата не меньше
 * двух баллов. Иначе ответ «не знаю» и список лучших кандидатов: оператору лид
 * уходит обычной раздачей, робозвонок переспрашивает. Ошибиться здесь дороже,
 * чем промолчать: чужой агент получит клиента чужого объекта.
 */

export interface PropertyClues {
  /** Номер объекта, ЖК, адрес, ссылка — как сказал человек. */
  text?: string | null;
  /** Место, возле которого объект: «у фабрики Гулдаст», «82 мкр», «напротив Ашана». */
  place?: string | null;
  /** Район по имени (робозвонок) или по id (разбор звонка) — что есть. */
  districtName?: string | null;
  districtId?: string | null;
  type?: string | null;
  rooms?: number | null;
  floor?: number | null;
  totalFloors?: number | null;
  areaSqm?: number | null;
  /** Цена ИЗ ОБЪЯВЛЕНИЯ, которую человек назвал, уже в сомони. Дальше 20 % — не тот объект. */
  priceTjs?: number | null;
  /**
   * Бюджет клиента в сомони (24.09.2026). Не цена объекта: «ищу до 400, видел
   * вашу за 300» — нормальный разговор. Близкая сумма даёт баллы как цена, далёкая
   * только снимает их, но объект не вычёркивает.
   */
  budgetTjs?: number | null;
  /** Площадь участка в сотках — у участков и домов её называют так, а не в метрах. */
  landSotka?: number | null;
}

export interface IdentifiedCandidate {
  id: string;
  /** Код объекта — тот же номер, что в карточке и в ссылке сайта. */
  shortId: number;
  status: string;
  /** Агент объекта (lib/propertyOwner.ts) — кому уходит лид и кого назвать. */
  agentId: string | null;
  agentName: string | null;
  score: number;
  /** Какие приметы совпали — для журнала и для переспроса. */
  signals: string[];
}

export interface PropertyIdentification {
  /** Найденный объект; null — не нашли или подходят несколько. */
  propertyId: string | null;
  /** hint — по номеру/ЖК/адресу, description — по приметам. */
  via: "hint" | "description" | null;
  /** Лучшие кандидаты по убыванию баллов (до трёх), для переспроса. */
  candidates: IdentifiedCandidate[];
  /**
   * СИЛЬНОЕ совпадение по приметам (26.11.2026): объект узнан уверенно И у него,
   * кроме места, сошлись не меньше двух числовых примет (цена, комнаты, этаж,
   * площадь, этажность). Только такое совпадение по описанию вправе перебить
   * агента, который сам снял трубку (lib/telephony/qualifyIncoming.ts); для
   * обычной раздачи хватает `propertyId`.
   */
  strong: boolean;
  /** Отрыв лучшего кандидата от второго в баллах; null — кандидат один или их нет. */
  lead: number | null;
}

/** Сколько баллов нужно, чтобы назвать объект уверенно. */
const MIN_SCORE = 5;
/** Отрыв от второго кандидата. */
const MIN_LEAD = 2;
/** Сколько числовых примет, кроме места, делает совпадение СИЛЬНЫМ. */
const STRONG_NUMERIC_SIGNALS = 2;
/** Баллы для сильного совпадения — выше обычного порога. */
const STRONG_SCORE = MIN_SCORE + 2;
/** Предел выборки: опубликованных объектов в продаже сотни, не десятки тысяч. */
const POOL_LIMIT = 5000;
/** Сколько дней проданный объект ещё узнаём по объявлению. */
const SOLD_RECENT_DAYS = 90;

/** Как далеко от названного места может стоять объект. Ориентир и улица —
 *  точка; микрорайон и жилой массив — область, их точка — середина. */
export function radiusFor(place: Pick<IndexedPlace, "rank">): number {
  if (place.rank === 2) return 1000;
  if (place.rank === 1) return 1500;
  return 800;
}

/** Слова, которые есть в описании половины мест города и объект не выделяют:
 *  «у фабрики Гулдаст» узнаётся по «Гулдаст», а не по «фабрике». */
const GENERIC_PLACE_WORDS = [
  "улица", "кучаи", "проспект", "шоҳроҳ", "рынок", "базар", "бозор", "бозорчаи", "фабрика", "завод",
  "школа", "мактаб", "магазин", "торговый", "центр", "маркази", "остановка", "напротив", "возле",
  "рядом", "около", "наздики", "микрорайон", "мкрн", "район", "ноҳия", "квартира", "хонаи", "дома",
  "здание", "новостройка", "элитка", "объявление", "продаётся", "продается",
].map((w) => geoMatchKey(w));

function words(text: string | null | undefined): string[] {
  return text
    ? geoMatchKey(text)
        .split(" ")
        .filter((w) => w.length >= 4 && !GENERIC_PLACE_WORDS.some((g) => sameWord(g, w)))
    : [];
}

/** Название места — одни общие слова («Школа», «Рынок»): по нему одному место не найти. */
export function isGenericPlaceName(name: string): boolean {
  return words(name).length === 0;
}

function anySameWord(said: string[], card: string[]): number {
  return said.filter((w) => card.some((c) => sameWord(w, c))).length;
}

/** То же с допуском на написание «о/а» («казакон» = «казокон») для всех каналов; `loose` —
 *  ещё и одна замена буквы, только у разбора звонка с допуском на расшифровку. */
function anyFuzzyWord(said: string[], card: string[], loose: boolean): number {
  // Дешёвое прежнее правило первым; «о/а» и замена буквы — только для слов от шести букв
  // (горячий путь: пул объектов × слова карточки, без лишних выделений строк).
  const longCard = card.filter((c) => c.length >= 6).map((c) => ({ c, fc: foldOA(c) }));
  return said.filter((w) => {
    if (card.some((c) => sameWord(w, c))) return true;
    if (w.length < 6) return false;
    const fw = foldOA(w);
    return longCard.some(({ c, fc }) => fuzzyPlaceWord(w, c, { loose, fa: fw, fb: fc }));
  }).length;
}

export interface IdentifyOptions {
  /**
   * ДОПУСК НА ОШИБКУ РАСШИФРОВКИ (26.11.2026, ПК-001086) — только разбор звонка
   * оператора при включённом рубильнике callObjectToOwnerEnabled. Включает: цену без
   * вычёркивания (другая валюта, потерянные тысячи, старший разряд — плюс; совсем
   * другая — минус три), ориентиры с одной заменой буквы, вид места TJ↔RU («масҷид» =
   * «мечеть»). Без флага (чат, голосовой консультант, рубильник выключен) — правила
   * 24.09.2026 без изменений: цена дальше 20 % вычёркивает объект.
   */
  tolerateAsr?: boolean;
}

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const CARD_SELECT = {
  id: true,
  shortId: true,
  status: true,
  title: true,
  address: true,
  landmark: true,
  type: true,
  rooms: true,
  floor: true,
  totalFloors: true,
  areaSqm: true,
  landAreaSotka: true,
  price: true,
  currency: true,
  lat: true,
  lng: true,
  districtId: true,
  district: { select: { name: true } },
  intakeAgentId: true,
  assignedAgentId: true,
  createdById: true,
  createdAt: true,
} as const;

/** Имена агентов лучших кандидатов — одним запросом, не по одному. */
async function withAgents(list: Omit<IdentifiedCandidate, "agentName">[]): Promise<IdentifiedCandidate[]> {
  const ids = [...new Set(list.map((c) => c.agentId).filter((id): id is string => !!id))];
  const agents = ids.length
    ? await prisma.agent.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true, isActive: true } })
    : [];
  return list.map((c) => {
    const a = agents.find((x) => x.id === c.agentId);
    return { ...c, agentName: a?.isActive && a.fullName.trim() ? a.fullName.trim() : null };
  });
}

export async function identifyProperty(clues: PropertyClues, options: IdentifyOptions = {}): Promise<PropertyIdentification> {
  const tolerateAsr = options.tolerateAsr === true;
  const text = clues.text?.trim() || null;
  if (text) {
    const byHint = await resolveCallPropertyHint(text, { spelledNumbers: tolerateAsr });
    if (byHint) {
      const p = await prisma.property.findUnique({ where: { id: byHint }, select: CARD_SELECT });
      if (p) {
        const [c] = await withAgents([
          { id: p.id, shortId: p.shortId, status: p.status, agentId: propertyOwnerAgentId(p), score: 99, signals: ["номер/адрес"] },
        ]);
        return { propertyId: p.id, via: "hint", candidates: [c], strong: true, lead: null };
      }
    }
  }

  const placeText = clues.place?.trim() || null;
  const placeWords = words(placeText);
  const textWords = words(text);
  // Вид места («мечеть», «рынок») — отдельно от названий: он слабая примета (только с допуском).
  const saidPlaceTypes = tolerateAsr ? placeTypeWords([placeText, text].filter(Boolean).join(" ")) : new Set<string>();
  const [places, pool, money] = await Promise.all([
    placeText || text ? placesMentioned([placeText, text].filter(Boolean).join(" "), { loose: true }) : Promise.resolve([]),
    prisma.property.findMany({
      where: {
        deletedAt: null,
        OR: [
          // Не только опубликованные на сайте: объявление крутится и в Instagram,
          // и в группах, а флаг сайта у части объектов в продаже снят. Что из
          // найденного можно говорить вслух, решает канал (закрытый объект —
          // «подробности даст агент»), а узнать объект нужно в любом случае.
          { status: { in: ["AVAILABLE", "RESERVED"] } },
          { status: "SOLD", soldAt: { gte: new Date(Date.now() - SOLD_RECENT_DAYS * 86_400_000) } },
        ],
      },
      select: CARD_SELECT,
      orderBy: { shortId: "desc" },
      take: POOL_LIMIT,
    }),
    loadMoneyContext(),
  ]);

  const scored: (Omit<IdentifiedCandidate, "agentName"> & { located: boolean; numeric: number; fresh: boolean })[] = [];
  const now = Date.now();
  for (const p of pool) {
    const signals: string[] = [];
    let score = 0;
    let located = false;
    let priceExact = false;
    let roomsMatch = false;
    let floorMatch = false;
    /** Сколько числовых примет сошлось (цена, комнаты, этаж, площадь, этажность). */
    let numeric = 0;

    /**
     * ТИП — НЕ ПРИГОВОР, А ПРИМЕТА (24.09.2026, живой звонок про ОБ-000118).
     * Клиент говорил о квартире 34 м² за 300 000 сомони у Бодомзора, а в
     * карточке объект заведён «Участком»: вычеркнув по типу, узнавание
     * отбросило ровно тот объект, о котором шла речь, и лид ушёл раздачей.
     * Тип ошибается с обеих сторон — агент выбрал не то в карточке, модель
     * или человек назвали жильё по-своему («дом» про квартиру в доме), —
     * поэтому несовпадение только снимает балл.
     */
    const typeMismatch = !!clues.type && p.type !== clues.type;
    if (typeMismatch) score -= 1;
    /**
     * КОМНАТЫ — ТОЖЕ ПРИМЕТА (24.09.2026, проход по классам после ОБ-000118).
     * Раньше чужое число комнат вычёркивало объект, как и тип. Но в разборе
     * звонка это может быть и «сколько нужно», и «сколько в объявлении», а агент
     * может посчитать «3 хона» иначе, чем клиент. Противоречие снимает три балла:
     * при цене и ориентире объект уже не «узнан уверенно», но остаётся в похожих.
     */
    if (clues.rooms && p.rooms && p.rooms !== clues.rooms) score -= 3;

    if (clues.priceTjs && clues.priceTjs > 0) {
      /**
       * ЦЕНА ОБЪЯВЛЕНИЯ. Без допуска (чат, голос, рубильник выключен) — правило
       * 24.09.2026: дальше 20 % объект вычёркивается. С допуском на ошибку
       * расшифровки (разбор звонка оператора, 26.11.2026, ПК-001086): другая валюта,
       * потерянные тысячи, старший разряд — маленький плюс; совсем другая — минус
       * три, но объект остаётся: решают место и остальные приметы (propertyClueScoring.ts).
       */
      const verdict = comparePrice(clues.priceTjs, toTjs(p.price, p.currency, money), money.usdToTjs, { tolerateAsr });
      if (verdict.veto) continue;
      score += verdict.score;
      if (verdict.signal) signals.push(verdict.signal);
      if (verdict.exact) priceExact = true;
      if (verdict.kind === "exact" || verdict.kind === "close" || verdict.kind === "other_currency") numeric++;
    } else if (clues.budgetTjs && clues.budgetTjs > 0) {
      // Бюджет: близко к цене — та же примета, намного дороже — улика против, но не приговор.
      const tjs = toTjs(p.price, p.currency, money);
      const verdict = comparePrice(clues.budgetTjs, tjs, money.usdToTjs);
      if (verdict.kind === "exact" || verdict.kind === "close") {
        score += verdict.score;
        priceExact = verdict.exact;
        numeric++;
        signals.push("цена");
      } else if (tjs > clues.budgetTjs * 1.2) {
        // Дороже бюджета — улика против. Дешевле — нет: «ищу до 400, видел за 300».
        score -= 2;
      }
    }

    const cardText = [p.landmark, p.address, p.title].filter(Boolean).join(" ");
    const cardWords = words(cardText);
    if (anyFuzzyWord(placeWords, cardWords, tolerateAsr) > 0) {
      score += 3;
      located = true;
      signals.push("ориентир");
    }
    // Вид места совпал («масҷид» ↔ «мечеть») — слабая примета, местом не считается.
    if (saidPlaceTypes.size > 0 && placeTypeHits(saidPlaceTypes, placeTypeWords(cardText)) > 0) {
      score += 1;
      signals.push("вид места");
    }

    const lat = num(p.lat);
    const lng = num(p.lng);
    if (lat !== null && lng !== null) {
      const near = places.find((pl) => distanceMeters(pl.lat, pl.lng, lat, lng) <= radiusFor(pl));
      if (near) {
        score += near.rank === 1 || near.rank === 2 ? 2 : 3;
        located = true;
        signals.push(`рядом «${near.name}»`);
      }
    }

    if (textWords.length > 0) {
      const hits = anyFuzzyWord(textWords, cardWords, tolerateAsr);
      if (hits > 0) {
        score += Math.min(3, hits);
        located = true;
        signals.push("адрес/ЖК");
      }
    }

    const sameDistrict = clues.districtId
      ? p.districtId
        ? p.districtId === clues.districtId
        : null
      : clues.districtName && p.district?.name
        ? geoMatchKey(p.district.name) === geoMatchKey(clues.districtName)
        : null;
    if (sameDistrict === true) {
      score += 1;
      signals.push("район");
    } else if (sameDistrict === false) {
      score -= 2;
    }
    if (clues.rooms && p.rooms === clues.rooms) {
      score += 2;
      roomsMatch = true;
      numeric++;
      signals.push("комнаты");
    }
    if (clues.floor && p.floor) {
      if (p.floor === clues.floor) {
        score += 2;
        floorMatch = true;
        numeric++;
        signals.push("этаж");
      } else {
        score -= 2;
      }
    }
    if (clues.totalFloors && p.totalFloors === clues.totalFloors) {
      score += 1;
      numeric++;
      signals.push("этажность");
    }
    const area = num(p.areaSqm);
    let areaMatch = false;
    if (clues.areaSqm && area) {
      const d = Math.abs(area - clues.areaSqm) / clues.areaSqm;
      if (d <= 0.03) {
        score += 2;
        areaMatch = true;
        numeric++;
        signals.push("площадь");
      } else if (d <= 0.07) {
        score += 1;
        areaMatch = true;
        numeric++;
        signals.push("площадь");
      } else if (d > 0.15) {
        // Названная площадь не та — такая же улика против, как чужой этаж.
        score -= 2;
      }
    }

    /**
     * ЦЕНА, ПЛОЩАДЬ И РАЙОН ВМЕСТЕ — ТОЖЕ МЕСТО (24.09.2026). Ориентир клиент
     * называет своими словами («Бодомзор»), а в карточке его может не быть вовсе.
     * Три независимые приметы разом — цена почти точная, площадь та же, район тот
     * же — описывают один объект не хуже ориентира; отрыв от второго кандидата
     * по-прежнему обязателен.
     */
    const sotka = num(p.landAreaSotka);
    if (clues.landSotka && sotka) {
      const d = Math.abs(sotka - clues.landSotka) / clues.landSotka;
      if (d <= 0.05) {
        score += 2;
        areaMatch = true;
        numeric++;
        signals.push("сотки");
      } else if (d > 0.2) {
        score -= 2;
      }
    }

    /**
     * СВЕЖИЙ ОБЪЕКТ (26.11.2026): ролик вышел вчера — звонят чаще всего по нему.
     * Не баллы и не порог (ревью architect 26.11): только порядок между объектами с
     * РАВНЫМИ баллами, уже совпавшими по приметам. В кандидаты сам по себе не ведёт.
     */
    const fresh = isFreshProperty(p.createdAt, now);

    if (priceExact && areaMatch && sameDistrict === true) located = true;
    /**
     * БЕЗ РАЙОНА И ОРИЕНТИРА — ЧЕТЫРЕ ТОЧНЫЕ ПРИМЕТЫ (владелец 24.09.2026,
     * «Узнавать»): «2 комнаты, 5 этаж, 64 метра, 520 000» описывает один объект.
     * Второй такой же — и отрыв от него не наберётся, узнавание честно не угадает.
     */
    if (priceExact && areaMatch && roomsMatch && floorMatch) located = true;

    if (score > 0) {
      scored.push({ id: p.id, shortId: p.shortId, status: p.status, agentId: propertyOwnerAgentId(p), score, signals, located, numeric, fresh });
    }
  }

  // Баллы → свежесть (тай-брейк при равных баллах) → номер карточки.
  scored.sort((a, b) => b.score - a.score || (tolerateAsr ? Number(b.fresh) - Number(a.fresh) : 0) || b.shortId - a.shortId);
  const candidates = await withAgents(scored.slice(0, 3).map(({ located: _located, numeric: _numeric, fresh: _fresh, ...c }) => c));
  const [top, second] = scored;
  const lead = top && second ? top.score - second.score : null;
  const sure = !!top && top.located && top.score >= MIN_SCORE && (lead === null || lead >= MIN_LEAD);
  const strong = sure && top.numeric >= STRONG_NUMERIC_SIGNALS && top.score >= STRONG_SCORE;
  return { propertyId: sure ? top.id : null, via: sure ? "description" : null, candidates, strong, lead };
}
