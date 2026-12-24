/**
 * ПОДБОР ПОКУПАТЕЛЮ ИЗ ОБЪЯВЛЕНИЙ НА ПЛОЩАДКАХ (10.11.2026; узкий подбор — 17.11.2026).
 *
 * Рядом с нашими объектами агент видит, что на Somon/Paydo продаётся под запрос покупателя. Это ЧУЖИЕ
 * объявления, а не наши объекты — экран подписывает это явно, а здесь мы не даём им стать «нашими»:
 * объявление, которое lib/market/ownMatch.ts признал нашим объектом (CONFIRMED или CANDIDATE), в подбор не попадает.
 *
 * ОДНО ПРАВИЛО ОТБОРА — ЗДЕСЬ. Его зовут блок «С площадок» в карточке клиента (routes/clients/matching.ts),
 * пуш агенту (buyerAlerts.ts) и помощница (ai/assistant/tools/marketTools.ts). Своего отбора у них нет.
 *
 * УЗКИЙ ПОДБОР (владелец 17.11.2026: «лучшие 5–10 вместо сотен»; до этого медиана — ~198 объявлений на клиента):
 *  · район клиента. Объявления без района (площадка не назвала, мы не вывели) не выбрасываются, а идут НИЖЕ
 *    всех с районом и подписаны «район не указан» (districtUnknown). Района нет у клиента — не выдумываем:
 *    подбор по городу, экран пишет «район не указан в пожеланиях»;
 *  · комнаты как в запросе (допуск — настройка, по умолчанию 0);
 *  · цена в пределах ±N% бюджета (настройка, по умолчанию 10%): вилка «от–до» — [от−N%, до+N%], одна граница —
 *    ±N% от неё. Бюджета нет — по комнатам и району;
 *  · только объявления, которые сбор видел за последние N суток (настройка, по умолчанию 3): «активное» в каталоге,
 *    но давно не виденное — скорее всего уже продано;
 *  · только собственники (рубильник marketOwnersOnly, ownerFilter.ts);
 *  · порядок — близость к запросу и свежесть (marketBuyerScore); первые 10, остальные — «Показать ещё» (offset).
 * Пороги — Настройки → Подбор → «Подбор с площадок» (loadMarketBuyerRules), не константы. Площадь — общий допуск
 * подбора (matchAreaTolerancePct).
 *
 * ЛУЧШИЕ ВАРИАНТЫ (владелец 24.12.2026: «нет своей квартиры — под клиентом можно выбрать с рынка, пусть покажет лучшие»).
 * Замер прода 24.12: с жёстким «только собственники» варианты были у 40 из 123 покупателей с бюджетом (в пуле 800
 * объявлений собственников 34), без него — у 97. Поэтому агентства и риелторы больше не пропадают, а идут НИЖЕ
 * собственников с пометкой «агентство» (рубильник marketBuyerAgenciesBelow, по умолчанию ВКЛ; выключить — старое
 * поведение «агентства скрыты»). К порядку добавлены цена за м² против типичной по району и штраф агентству;
 * у каждого объявления короткая причина простыми словами (reason).
 *
 * Деньги: бюджет клиента (TJS/USD) приводится к сомони ОДНОЙ общей функцией (lib/money.ts toTjs), цена
 * объявления уже в сомони (MarketListing.priceTjs). Выбросы цены отсекает plausible.ts.
 * Один объект (на двух площадках или выложенный дважды) — одно объявление (dedupeListings).
 */

import {
  isMarketRealtorListing, marketSellerKey, MARKET_BUYER_PLACED_MAX_DAYS, MARKET_BUYER_RULE_DEFAULTS, propertyFieldShown, type MarketBuyerListing, type MarketOwnersOnlyInfo,
} from "@royal-home/shared";
import { prisma } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { areaMeetsMinimum, roomsWithinTolerance, type MatchingBuyerCriteria } from "../clientPropertyMatching.js";
import { DEFAULT_MATCH_POLICY, loadMatchPolicy, type MatchPolicy } from "../matchPolicy.js";
import { loadMoneyContext, toTjs, type MoneyContext } from "../money.js";
import { isPlausibleSale, plausibleSaleWhere } from "./plausible.js";
import { dedupeListings } from "./similarComps.js";
import { marketCatalogWhere } from "./somonRubrics.js";
import { loadRealtorSellerKeysCached } from "./ownerFilter.js";

/**
 * Предел выборки из базы. Все отборы (район, бюджет, комнаты, площадь, свежесть) уже в запросе, поэтому
 * в предел упирается только очень широкий запрос; тогда ответ честно помечается «не меньше N».
 */
export const BUYER_FETCH_LIMIT = 2000;
const DAY_MS = 24 * 3600_000;
const LISTING_TYPES = ["APARTMENT", "HOUSE", "COMMERCIAL", "LAND"] as const;
/** Порядок: объявление без района ниже любого с районом (дистанция по цене, площади и свежести меньше этого). */
const DISTRICT_UNKNOWN_PENALTY = 10;
/** Число комнат неизвестно — чуть ниже названных. */
const ROOMS_UNKNOWN_PENALTY = 0.3;
/** Свежесть: сутки с публикации весят как 0,5% отклонения цены; дальше 90 суток не штрафуем. */
const AGE_PENALTY_PER_DAY = 0.005;
const AGE_PENALTY_MAX_DAYS = 90;
/** Цена за м² ниже типичной по району поднимает объявление, выше — опускает; влияние ограничено ±10% очков. */
const PRICE_VS_MEDIAN_WEIGHT = 0.5;
const PRICE_VS_MEDIAN_CAP = 0.2;
/** Дешевле или дороже типичной цены района настолько — пишем это в причине. */
const PRICE_NOTE_MIN_PERCENT = 5;
/** Дальше этого от типичной цены за м² — скорее ошибка в объявлении, чем «выгодно»: не хвалим. */
const PRICE_SUSPECT_PERCENT = 40;

/** Пороги узкого подбора (Настройки) плюс общий допуск площади. */
export interface MarketBuyerRules {
  freshDays: number;
  budgetToleranceRatio: number;
  roomsTolerance: number;
  areaToleranceRatio: number;
  alertsPerDay: number;
}

type RulesSettings = {
  marketBuyerFreshDays?: number | null;
  marketBuyerBudgetTolerancePct?: number | null;
  marketBuyerRoomsTolerance?: number | null;
  marketBuyerAlertsPerDay?: number | null;
} | null;

/** Чистая часть: строка Настроек → пороги. Нет строки или поля — значения по умолчанию (MARKET_BUYER_RULE_DEFAULTS). */
export function marketBuyerRulesFrom(s: RulesSettings, policy: Pick<MatchPolicy, "areaToleranceRatio">): MarketBuyerRules {
  return {
    freshDays: s?.marketBuyerFreshDays ?? MARKET_BUYER_RULE_DEFAULTS.freshDays,
    budgetToleranceRatio: (s?.marketBuyerBudgetTolerancePct ?? MARKET_BUYER_RULE_DEFAULTS.budgetTolerancePct) / 100,
    roomsTolerance: s?.marketBuyerRoomsTolerance ?? MARKET_BUYER_RULE_DEFAULTS.roomsTolerance,
    areaToleranceRatio: policy.areaToleranceRatio,
    alertsPerDay: s?.marketBuyerAlertsPerDay ?? MARKET_BUYER_RULE_DEFAULTS.alertsPerDay,
  };
}

export const DEFAULT_MARKET_BUYER_RULES: MarketBuyerRules = marketBuyerRulesFrom(null, DEFAULT_MATCH_POLICY);

/** Пороги из Настроек одним запросом. Зовут все три потребителя (через buyerWantsFromCriteria или напрямую — пуш). */
export async function loadMarketBuyerRules(): Promise<MarketBuyerRules> {
  const [s, policy] = await Promise.all([
    prisma.settings.findUnique({
      where: { id: "singleton" },
      select: { marketBuyerFreshDays: true, marketBuyerBudgetTolerancePct: true, marketBuyerRoomsTolerance: true, marketBuyerAlertsPerDay: true },
    }),
    loadMatchPolicy(),
  ]);
  return marketBuyerRulesFrom(s, policy);
}

export interface BuyerWants {
  /** Район из карточки клиента (название как в справочнике и в каталоге объявлений). */
  districtName: string | null;
  city: string;
  rooms: number | null;
  /** null — «любой тип». */
  propertyType: (typeof LISTING_TYPES)[number] | null;
  areaMin: number | null;
  /** Бюджет клиента, уже в сомони, БЕЗ допуска (допуск добавляет marketBudgetWindowTjs). */
  budgetMinTjs: number | null;
  budgetMaxTjs: number | null;
  rules: MarketBuyerRules;
}

/** Есть ли за что зацепиться: без района и без бюджета выборка была бы случайной. */
export function hasBuyerCriteria(w: BuyerWants): boolean {
  return w.districtName != null || w.budgetMaxTjs != null || w.budgetMinTjs != null;
}

function fmt(n: number): string {
  return Math.round(n).toLocaleString("ru-RU").replace(/ /g, " ");
}

/** Слова о том, что реально применено к выборке (показывает экран). */
export function describeBuyerCriteria(w: BuyerWants): string[] {
  const out: string[] = [];
  out.push(w.districtName ? `район ${w.districtName}` : `${w.city}, район не указан`);
  if (w.rooms) out.push(`${w.rooms}-комнатные`);
  if (w.areaMin) out.push(`от ${w.areaMin} м²`);
  if (w.budgetMinTjs != null && w.budgetMaxTjs != null) out.push(`бюджет ${fmt(w.budgetMinTjs)}–${fmt(w.budgetMaxTjs)} сомони`);
  else if (w.budgetMaxTjs != null || w.budgetMinTjs != null) out.push(`бюджет около ${fmt((w.budgetMaxTjs ?? w.budgetMinTjs)!)} сомони`);
  return out;
}

/** Окно цены: вилка — [от−N%, до+N%]; одна граница — ±N% от неё; бюджета нет — без окна. */
export function marketBudgetWindowTjs(
  minTjs: number | null,
  maxTjs: number | null,
  rules: Pick<MarketBuyerRules, "budgetToleranceRatio">
): { min: number | null; max: number | null } {
  const t = rules.budgetToleranceRatio;
  const lo = minTjs ?? maxTjs;
  const hi = maxTjs ?? minTjs;
  return { min: lo != null ? lo * (1 - t) : null, max: hi != null ? hi * (1 + t) : null };
}

/** Размещено ли объявление не раньше N суток назад: по дате размещения, а без неё — по дате, когда нашли. */
export function placedRecently(row: Pick<BuyerRow, "publishedAt" | "firstSeenAt">, now = Date.now()): boolean {
  const placedAt = (row.publishedAt ?? row.firstSeenAt).getTime();
  return placedAt >= now - MARKET_BUYER_PLACED_MAX_DAYS * DAY_MS;
}

/** Видел ли сбор объявление за последние N суток. Одно правило для запроса в базу и для строки в памяти. */
export function seenRecently(lastSeenAt: Date, rules: Pick<MarketBuyerRules, "freshDays">, now = Date.now()): boolean {
  return lastSeenAt.getTime() >= now - rules.freshDays * DAY_MS;
}

export interface BuyerRow {
  id: string;
  source: string;
  sourceUrl: string;
  title: string;
  propertyType?: string;
  priceTjs: number;
  pricePerSqmTjs: number | null;
  areaSqm: number | null;
  rooms: number | null;
  floor: number | null;
  totalFloors: number | null;
  districtName: string | null;
  firstSeenAt: Date;
  publishedAt: Date | null;
  /** Когда сбор последний раз видел объявление. */
  lastSeenAt: Date;
  /** Продавец на площадке (для склейки повторов одной площадки); наружу не отдаётся. */
  sellerId?: string | null;
  /** Площадка пометила продавца агентством (для фильтра «только собственники»); наружу не отдаётся. */
  isAgency?: boolean | null;
}

export interface RankOptions {
  /** Ключи продавцов-риелторов (ownerFilter.ts); null — не различаем (все считаются собственниками, кроме помеченных площадкой). */
  realtors?: ReadonlySet<string> | null;
  /** Типичная цена за м² в районе и с комнатами клиента (buyerMarket.ts); null — нет данных (меньше порога). */
  medianPerSqmTjs?: number | null;
}

const NO_REALTORS: ReadonlySet<string> = new Set();

/** Агентство ли: ОДНО правило из shared (isMarketRealtorListing), здесь только подстановка пустого набора. */
function isAgencyRow(r: BuyerRow, o: RankOptions): boolean {
  return isMarketRealtorListing(r, o.realtors ?? NO_REALTORS);
}

export type BudgetFit = "in" | "above" | "below";

/**
 * Как цена соотносится с бюджетом клиента. Только «до N» — всё не дороже N «в бюджете» (дешевле не хуже);
 * только «от N» — всё не дешевле N; вилка — внутри неё. null — бюджета нет.
 */
export function budgetFit(priceTjs: number, w: Pick<BuyerWants, "budgetMinTjs" | "budgetMaxTjs">): BudgetFit | null {
  if (w.budgetMinTjs == null && w.budgetMaxTjs == null) return null;
  if (w.budgetMaxTjs != null && priceTjs > w.budgetMaxTjs) return "above";
  if (w.budgetMinTjs != null && priceTjs < w.budgetMinTjs) return "below";
  return "in";
}

/**
 * Цена за м² против типичной по району и комнатам клиента. Медиана посчитана только по КВАРТИРАМ района клиента с его числом
 * комнат, поэтому сравниваем только такое же: дом, участок, другое число комнат или другой район — без сравнения.
 */
export function vsMedianFor(row: BuyerRow, w: BuyerWants, opts: RankOptions): number | null {
  if (w.rooms == null || w.districtName == null) return null;
  if ((row.propertyType ?? w.propertyType ?? "APARTMENT") !== "APARTMENT") return null;
  if (row.rooms !== w.rooms || row.districtName !== w.districtName) return null;
  return priceVsMedianPercent(row, opts.medianPerSqmTjs);
}

/** Цена за м² к типичной по району, %: плюс — дороже. null — сравнивать не с чем или цифра похожа на ошибку объявления. */
export function priceVsMedianPercent(row: Pick<BuyerRow, "pricePerSqmTjs">, medianPerSqmTjs: number | null | undefined): number | null {
  if (!medianPerSqmTjs || medianPerSqmTjs <= 0 || row.pricePerSqmTjs == null) return null;
  const pct = Math.round(((row.pricePerSqmTjs - medianPerSqmTjs) * 100) / medianPerSqmTjs);
  return Math.abs(pct) > PRICE_SUSPECT_PERCENT ? null : pct;
}

/** Чем меньше, тем ближе к запросу: цена к бюджету, площадь к желаемой, комнаты к запросу. */
export function buyerDistance(row: BuyerRow, w: BuyerWants): number {
  let d = 0;
  if (w.budgetMinTjs != null && w.budgetMaxTjs != null) {
    // Вилка «от–до»: ближе к её середине — выше.
    d += Math.abs(row.priceTjs - (w.budgetMinTjs + w.budgetMaxTjs) / 2) / w.budgetMaxTjs;
  } else {
    // Одна граница («до N» или «от N»): внутри — без штрафа, дешевле «до N» не хуже; штраф только за выход за границу.
    const fit = budgetFit(row.priceTjs, w);
    if (fit === "above" && w.budgetMaxTjs) d += (row.priceTjs - w.budgetMaxTjs) / w.budgetMaxTjs;
    else if (fit === "below" && w.budgetMinTjs) d += (w.budgetMinTjs - row.priceTjs) / w.budgetMinTjs;
  }
  if (w.areaMin && row.areaSqm != null) d += Math.abs(row.areaSqm - w.areaMin) / w.areaMin / 2;
  if (w.rooms) d += row.rooms != null ? Math.abs(row.rooms - w.rooms) * 0.2 : ROOMS_UNKNOWN_PENALTY;
  return d;
}

/** Очки внутри группы (меньше — выше): близость к запросу, свежесть, цена к району; без района — ниже всех с районом. */
export function marketBuyerScore(row: BuyerRow, w: BuyerWants, now = Date.now(), opts: RankOptions = {}): number {
  const placedAt = (row.publishedAt ?? row.firstSeenAt).getTime();
  const ageDays = Math.min(Math.max(0, (now - placedAt) / DAY_MS), AGE_PENALTY_MAX_DAYS);
  const unknownDistrict = w.districtName != null && row.districtName == null;
  const vs = vsMedianFor(row, w, opts);
  const priceTerm = vs == null ? 0 : Math.max(-PRICE_VS_MEDIAN_CAP, Math.min(PRICE_VS_MEDIAN_CAP, vs / 100)) * PRICE_VS_MEDIAN_WEIGHT;
  return buyerDistance(row, w) + ageDays * AGE_PENALTY_PER_DAY + (unknownDistrict ? DISTRICT_UNKNOWN_PENALTY : 0) + priceTerm;
}

function daysWordRu(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? "день" : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? "дня" : "дней";
}

/** Причины короткими метками (карточка клиента): район, бюджет, цена к району. Без продавца и даты: они на карточке отдельно. */
export function buyerListingReasonChips(row: BuyerRow, w: BuyerWants, opts: RankOptions = {}): string[] {
  const chips: string[] = [];
  if (w.districtName) chips.push(row.districtName != null ? "Ваш район" : "Район не указан");
  const fit = budgetFit(row.priceTjs, w);
  if (fit) chips.push(fit === "in" ? "В бюджете" : fit === "above" ? "Чуть выше бюджета" : "Чуть ниже бюджета");
  const vs = vsMedianFor(row, w, opts);
  if (vs != null && Math.abs(vs) >= PRICE_NOTE_MIN_PERCENT) chips.push(vs < 0 ? `На ${-vs}% дешевле типичной` : `На ${vs}% дороже типичной`);
  return chips;
}

/** Короткая причина простыми словами одной строкой: продавец, метки, давность (помощница и подсказки). */
export function buyerListingReason(row: BuyerRow, w: BuyerWants, opts: RankOptions = {}, now = Date.now()): string {
  const parts: string[] = [isAgencyRow(row, opts) ? "агентство" : "собственник"];
  for (const c of buyerListingReasonChips(row, w, opts)) {
    parts.push(c.replace(/^На (\d+)% (дешевле|дороже) типичной$/, "на $1% $2 типичной по району").replace(/^./, (ch) => ch.toLowerCase()));
  }
  const placedAt = (row.publishedAt ?? row.firstSeenAt).getTime();
  const days = Math.max(0, Math.floor((now - placedAt) / DAY_MS));
  parts.push(days === 0 ? "размещено сегодня" : `размещено ${days} ${daysWordRu(days)} назад`);
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Точная проверка строки в памяти: свежесть, цена, комнаты, площадь — те же пороги, что в запросе. */
export function matchesBuyer(row: BuyerRow, w: BuyerWants, now = Date.now()): boolean {
  const type = row.propertyType ?? w.propertyType ?? "APARTMENT";
  if (!isPlausibleSale(row, type)) return false;
  if (!seenRecently(row.lastSeenAt, w.rules, now)) return false;
  if (!placedRecently(row, now)) return false;
  const window = marketBudgetWindowTjs(w.budgetMinTjs, w.budgetMaxTjs, w.rules);
  if ((window.min != null && row.priceTjs < window.min) || (window.max != null && row.priceTjs > window.max)) return false;
  if (w.rooms != null && propertyFieldShown(type, "rooms") && row.rooms != null && !roomsWithinTolerance(row.rooms, w.rooms, w.rules)) return false;
  if (w.areaMin != null && row.areaSqm != null && !areaMeetsMinimum(row.areaSqm, w.areaMin, w.rules)) return false;
  return true;
}

function toPublic(r: BuyerRow, w: BuyerWants, opts: RankOptions, now: number): MarketBuyerListing {
  const agency = isAgencyRow(r, opts);
  return {
    id: r.id,
    source: r.source,
    sourceUrl: r.sourceUrl,
    title: r.title,
    priceTjs: r.priceTjs,
    pricePerSqmTjs: r.pricePerSqmTjs,
    areaSqm: r.areaSqm,
    rooms: r.rooms,
    floor: r.floor,
    totalFloors: r.totalFloors,
    districtName: r.districtName,
    districtUnknown: r.districtName == null,
    seller: agency ? "agency" : "owner",
    vsMedianPercent: vsMedianFor(r, w, opts),
    reason: buyerListingReason(r, w, opts, now),
    reasons: buyerListingReasonChips(r, w, opts),
    // Фото, число фото и ориентир добавляет вызывающий (routes/clients/matching.ts, lib/market/listingMedia.ts): сырой ответ площадки в выборку не тянем.
    photos: [],
    photoCount: 0,
    landmark: null,
    publishedAt: (r.publishedAt ?? r.firstSeenAt).toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    // Отметку «уже связывались» добавляет вызывающий (routes/clients/matching.ts, lib/market/listingContacts.ts).
    contact: null,
  };
}

/** Чистая часть: отбор, порядок (близость + свежесть), склейка дублей между площадками, страница. Без БД. */
export function rankBuyerListings(
  rows: BuyerRow[],
  w: BuyerWants,
  limit: number,
  offset = 0,
  now = Date.now(),
  opts: RankOptions = {}
): { total: number; owners: number; listings: MarketBuyerListing[] } {
  const ordered = rows
    .filter((r) => matchesBuyer(r, w, now))
    .map((r) => ({ r, agency: isAgencyRow(r, opts) ? 1 : 0, d: marketBuyerScore(r, w, now, opts) }))
    // Строго: сначала все собственники, потом все агентства; внутри группы — очки; при равенстве — адрес (страницы не прыгают).
    .sort((a, b) => a.agency - b.agency || a.d - b.d || (a.r.sourceUrl < b.r.sourceUrl ? -1 : a.r.sourceUrl > b.r.sourceUrl ? 1 : 0))
    .map((x) => x.r);
  // Ближайшие первыми: из пары дублей остаётся более близкая к запросу.
  const unique = dedupeListings(ordered);
  return {
    total: unique.length,
    owners: unique.filter((r) => !isAgencyRow(r, opts)).length,
    listings: unique.slice(offset, offset + limit).map((r) => toPublic(r, w, opts, now)),
  };
}

export function buyerListingsWhere(w: BuyerWants, now = Date.now()): Prisma.MarketListingWhereInput {
  const freshSince = new Date(now - w.rules.freshDays * DAY_MS);
  const placedSince = new Date(now - MARKET_BUYER_PLACED_MAX_DAYS * DAY_MS);
  const window = marketBudgetWindowTjs(w.budgetMinTjs, w.budgetMaxTjs, w.rules);
  const price: Prisma.DecimalFilter = {};
  if (window.min != null) price.gte = window.min;
  if (window.max != null) price.lte = window.max;
  const and: Prisma.MarketListingWhereInput[] = [
    { OR: [{ publishedAt: { gte: placedSince } }, { publishedAt: null, firstSeenAt: { gte: placedSince } }] },
    ...plausibleSaleWhere(w.propertyType),
    marketCatalogWhere(),
  ];
  if (w.rooms != null) {
    // Комнаты имеют смысл не у каждого типа (участок): им допуск не применяется. Неизвестное число — подходит, но ниже.
    const noRooms = LISTING_TYPES.filter((t) => !propertyFieldShown(t, "rooms"));
    and.push({
      OR: [
        ...(noRooms.length ? [{ propertyType: { in: [...noRooms] } }] : []),
        { rooms: null },
        { rooms: { gte: w.rooms - w.rules.roomsTolerance, lte: w.rooms + w.rules.roomsTolerance } },
      ],
    });
  }
  if (w.areaMin != null) and.push({ OR: [{ areaSqm: null }, { areaSqm: { gte: w.areaMin * (1 - w.rules.areaToleranceRatio) } }] });
  // Район клиента — или район не указан (такие идут ниже и подписаны на экране).
  if (w.districtName) and.push({ OR: [{ districtName: w.districtName }, { districtName: null }] });
  return {
    dealType: "SALE",
    city: w.city,
    isActive: true,
    lastSeenAt: { gte: freshSince },
    ...(w.propertyType ? { propertyType: w.propertyType } : {}),
    ...(Object.keys(price).length ? { priceTjs: price } : {}),
    // Объявление, признанное нашим объектом (CONFIRMED/CANDIDATE), — не «с площадки», а наше: тот же
    // критерий, что у ownListingIds() в similarComps.ts, только по всем объектам сразу.
    ownMatches: { none: { status: { in: ["CONFIRMED", "CANDIDATE"] } } },
    AND: and,
  };
}

/** Правила показа продавцов в подборе: кто риелтор (ключи) и скрывать ли агентства совсем или показывать ниже собственников. */
export interface BuyerListingsPolicy {
  realtors: ReadonlySet<string>;
  /** true — старое «только собственники»: агентства не показываются. false — агентства идут ниже собственников с пометкой. */
  hideAgencies: boolean;
}

/** Правила показа из Настроек одним местом: карточка клиента и помощница зовут её, своих копий нет. */
export async function loadBuyerListingsPolicy(): Promise<BuyerListingsPolicy> {
  const [s, realtors] = await Promise.all([
    prisma.settings.findUnique({ where: { id: "singleton" }, select: { marketBuyerAgenciesBelow: true } }),
    loadRealtorSellerKeysCached(),
  ]);
  // Карточка клиента управляется ОДНИМ рубильником (marketBuyerAgenciesBelow); «только собственники» (marketOwnersOnly) теперь про пуши.
  return { realtors, hideAgencies: !(s?.marketBuyerAgenciesBelow ?? true) };
}

/**
 * Лучшие объявления под покупателя. `policy.hideAgencies` — агентства отсекаются ДО порядка и склейки дублей,
 * а в ответе честно сказано, сколько было до фильтра; иначе они идут ниже собственников (штраф в marketBuyerScore).
 * `medianPerSqmTjs` — типичная цена за м² по району и комнатам клиента (buyerMarket.ts), чтобы поднять выгодные.
 */
export async function findBuyerListings(
  w: BuyerWants,
  limit: number,
  policy: BuyerListingsPolicy,
  offset = 0,
  medianPerSqm: number | null | Promise<number | null> = null
): Promise<{ total: number; totalIsLowerBound: boolean; listings: MarketBuyerListing[]; ownersOnly: MarketOwnersOnlyInfo }> {
  const now = Date.now();
  const rows = await prisma.marketListing.findMany({
    where: buyerListingsWhere(w, now),
    select: {
      id: true, source: true, sourceUrl: true, title: true, propertyType: true, priceTjs: true, pricePerSqmTjs: true, areaSqm: true,
      rooms: true, floor: true, totalFloors: true, districtName: true, firstSeenAt: true, publishedAt: true, lastSeenAt: true,
      sellerId: true, isAgency: true,
    },
    // Свежие первыми: если запрос так широк, что упёрся в предел, теряются самые старые, а не самые дорогие.
    orderBy: { lastSeenAt: "desc" },
    take: BUYER_FETCH_LIMIT,
  });
  const mapped = rows.map((r) => ({
    ...r,
    priceTjs: Number(r.priceTjs),
    pricePerSqmTjs: r.pricePerSqmTjs != null ? Number(r.pricePerSqmTjs) : null,
    areaSqm: r.areaSqm != null ? Number(r.areaSqm) : null,
  }));
  // Типичная цена района считается параллельно с выборкой объявлений: ждём её только здесь, когда выборка уже готова.
  const medianPerSqmTjs = await medianPerSqm;
  const opts: RankOptions = { realtors: policy.realtors, medianPerSqmTjs };
  const all = rankBuyerListings(mapped, w, limit, offset, now, opts);
  const kept = policy.hideAgencies
    ? rankBuyerListings(mapped.filter((r) => !isMarketRealtorListing(r, policy.realtors)), w, limit, offset, now, opts)
    : all;
  return {
    total: kept.total,
    listings: kept.listings,
    totalIsLowerBound: rows.length >= BUYER_FETCH_LIMIT,
    ownersOnly: { enabled: policy.hideAgencies, kept: kept.total, total: all.total, owners: all.owners },
  };
}

/** Чистая часть: желания покупателя → условия выборки (район, общие деньги и пороги уже загружены). */
export function buildBuyerWants(
  criteria: MatchingBuyerCriteria,
  district: { name: string; city: string } | null,
  money: MoneyContext,
  rules: MarketBuyerRules
): BuyerWants {
  const toBudget = (value: unknown): number | null => {
    if (value == null) return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(toTjs(n, criteria.currency, money)) : null;
  };
  const type = criteria.desiredType;
  return {
    districtName: district?.name ?? null,
    city: district?.city ?? "Душанбе",
    rooms: criteria.desiredRooms && criteria.desiredRooms > 0 ? criteria.desiredRooms : null,
    propertyType: (LISTING_TYPES as readonly string[]).includes(type ?? "") ? (type as (typeof LISTING_TYPES)[number]) : null,
    areaMin: criteria.desiredAreaMin && criteria.desiredAreaMin > 0 ? criteria.desiredAreaMin : null,
    budgetMinTjs: toBudget(criteria.budgetMin),
    budgetMaxTjs: toBudget(criteria.budgetMax),
    rules,
  };
}

/** Желания покупателя → условия выборки: район по справочнику, бюджет в сомони общей функцией, пороги из Настроек. */
export async function buyerWantsFromCriteria(criteria: MatchingBuyerCriteria): Promise<BuyerWants> {
  const [district, money, rules] = await Promise.all([
    criteria.desiredDistrictId
      ? prisma.district.findUnique({ where: { id: criteria.desiredDistrictId }, select: { name: true, city: true } })
      : Promise.resolve(null),
    loadMoneyContext(),
    loadMarketBuyerRules(),
  ]);
  return buildBuyerWants(criteria, district, money, rules);
}

/**
 * Для пуша (lib/market/buyerAlerts.ts): объявления выбираются одним запросом для многих покупателей, поэтому
 * город, район и тип проверяются здесь, а свежесть, цена, комнаты и площадь — той же matchesBuyer.
 * Пуш строже карточки: объявление без района покупателю с районом не шлём (на экране оно подписано, в пуше — нет).
 */
export function listingFitsBuyer(row: BuyerRow & { city?: string | null }, w: BuyerWants, now = Date.now()): boolean {
  if (row.city != null && row.city !== w.city) return false;
  if (w.districtName != null && row.districtName !== w.districtName) return false;
  if (w.propertyType != null && row.propertyType != null && row.propertyType !== w.propertyType) return false;
  return matchesBuyer(row, w, now);
}
