import { prisma } from "../../db.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { median, REALTOR_LISTINGS_THRESHOLD, sellerKey } from "../market/dynamics.js";
import { isOwnerSeller, OWNER_MAX_ACTIVE_LISTINGS } from "../market/medianHistory.js";
import { marketCatalogWhere } from "../market/somonRubrics.js";

/**
 * АНАЛИТИК РЫНКА: «СРАВНИТЬ РЫНОК» (28.11.2026, ANALYSIS этап 5 + бриф E). Медианы цены и цены за м² по району,
 * комнатам, новостройке/вторичке и ремонту — с n и датами. Цифры считает база (здесь), модель только пересказывает.
 *
 * «Собственник» считается ТРЕМЯ способами, и способ называется в ответе (ФАКТ, SQL владельца 28.11: на Paydo флаг
 * агентства стоит лишь у половины объявлений крупных продавцов, поэтому одного способа мало):
 *  - flag   — флаг площадки «агентство» (Somon user.is_bussiness, Paydo publisher_info.marketplace);
 *  - crm    — правило CRM: не флаг и меньше OWNER_MAX_ACTIVE_LISTINGS активных объявлений (medianHistory.isOwnerSeller);
 *  - strict — ровно одно активное объявление и без флага.
 * Оговорка: один человек на двух площадках пока считается двумя продавцами (ключ — площадка+продавец, иначе телефон).
 */

export const PRICE_MIN_TJS = 80_000;
export const PRICE_MAX_TJS = 20_000_000;
export const AREA_MIN_SQM = 15;
export const AREA_MAX_SQM = 400;
export const PER_SQM_MIN_TJS = 2_000;
export const PER_SQM_MAX_TJS = 80_000;
/** Меньше — чисел не даём, честно говорим «мало данных». */
export const COMPARE_MIN_N = 8;
const FETCH_LIMIT = 20_000;

export type OwnerMethod = "flag" | "crm" | "strict";
export const OWNER_METHOD_LABEL: Record<OwnerMethod, string> = {
  flag: "по отметке площадки «агентство»",
  crm: `по правилу CRM: без отметки и меньше ${OWNER_MAX_ACTIVE_LISTINGS} объявлений у продавца`,
  strict: "строго: у продавца одно объявление и без отметки",
};

export interface CompareQuery {
  city?: string;
  district?: string;
  rooms?: number;
  building?: "new" | "secondary";
  repair?: string;
}

export interface CompareRow {
  source: string;
  sellerId: string | null;
  sellerPhone: string | null;
  isAgency: boolean;
  priceTjs: number;
  areaSqm: number;
  pricePerSqmTjs: number;
  lastSeenAt: Date;
}

export interface GroupStat {
  n: number;
  medianPriceTjs: number | null;
  medianPerSqmTjs: number | null;
}

function stat(rows: CompareRow[]): GroupStat {
  if (rows.length < COMPARE_MIN_N) return { n: rows.length, medianPriceTjs: null, medianPerSqmTjs: null };
  return {
    n: rows.length,
    medianPriceTjs: Math.round(median(rows.map((r) => r.priceTjs)) ?? 0),
    medianPerSqmTjs: Math.round(median(rows.map((r) => r.pricePerSqmTjs)) ?? 0),
  };
}

export function isOwnerBy(method: OwnerMethod, r: Pick<CompareRow, "isAgency">, activeCount: number | null): boolean {
  if (method === "flag") return !r.isAgency;
  if (method === "crm") return isOwnerSeller(r.isAgency, activeCount);
  return !r.isAgency && activeCount === 1;
}

/** Выбросы — вон: цена, площадь и цена за м² вне разумных пределов. */
export function plausible(r: Pick<CompareRow, "priceTjs" | "areaSqm" | "pricePerSqmTjs">): boolean {
  return r.priceTjs >= PRICE_MIN_TJS && r.priceTjs <= PRICE_MAX_TJS && r.areaSqm >= AREA_MIN_SQM && r.areaSqm <= AREA_MAX_SQM
    && r.pricePerSqmTjs >= PER_SQM_MIN_TJS && r.pricePerSqmTjs <= PER_SQM_MAX_TJS;
}

/** Чистая часть: строки + число активных объявлений на продавца → сводка всеми тремя способами. */
export function compareFromRows(rows: CompareRow[], activeBySeller: ReadonlyMap<string, number>) {
  const clean = rows.filter(plausible);
  const countOf = (r: CompareRow) => {
    const k = sellerKey(r);
    return k ? (activeBySeller.get(k) ?? 1) : null;
  };
  const methods = (["flag", "crm", "strict"] as const).map((method) => {
    const owners = clean.filter((r) => isOwnerBy(method, r, countOf(r)));
    const others = clean.filter((r) => !isOwnerBy(method, r, countOf(r)));
    const o = stat(owners);
    const a = stat(others);
    const gap = o.medianPerSqmTjs && a.medianPerSqmTjs ? Math.round(((a.medianPerSqmTjs - o.medianPerSqmTjs) / o.medianPerSqmTjs) * 1000) / 10 : null;
    return { method, label: OWNER_METHOD_LABEL[method], owners: o, realtors: a, realtorsAbovePercent: gap };
  });
  const big = clean.filter((r) => (countOf(r) ?? 0) >= REALTOR_LISTINGS_THRESHOLD).length;
  return {
    all: stat(clean),
    dropped: rows.length - clean.length,
    methods,
    sellersWith5Plus: clean.length ? Math.round((big / clean.length) * 100) : null,
    from: clean.length ? dushanbeDateString(new Date(Math.min(...clean.map((r) => r.lastSeenAt.getTime())))) : null,
    to: clean.length ? dushanbeDateString(new Date(Math.max(...clean.map((r) => r.lastSeenAt.getTime())))) : null,
    caveat: "Один человек на двух площадках пока считается двумя продавцами. Это цены объявлений, не сделок.",
  };
}

/** Активные объявления каталога на каждого продавца (по ключу sellerKey) — одним проходом. */
async function activeCountsBySeller(): Promise<Map<string, number>> {
  const [byId, byPhone] = await Promise.all([
    prisma.marketListing.groupBy({ by: ["source", "sellerId"], where: { isActive: true, sellerId: { not: null }, AND: [marketCatalogWhere()] }, _count: { _all: true } }),
    prisma.marketListing.groupBy({ by: ["sellerPhone"], where: { isActive: true, sellerId: null, sellerPhone: { not: null }, AND: [marketCatalogWhere()] }, _count: { _all: true } }),
  ]);
  const map = new Map<string, number>();
  for (const g of byId) map.set(`${g.source}:${g.sellerId}`, g._count._all);
  for (const g of byPhone) map.set(`ph:${g.sellerPhone}`, g._count._all);
  return map;
}

export async function compareMarket(q: CompareQuery) {
  const listings = await prisma.marketListing.findMany({
    where: {
      isActive: true, dealType: "SALE", propertyType: "APARTMENT", city: q.city ?? "Душанбе",
      ...(q.district ? { districtName: { contains: q.district, mode: "insensitive" as const } } : {}),
      ...(q.rooms ? { rooms: q.rooms } : {}),
      ...(q.building ? { isNewBuilding: q.building === "new" } : {}),
      ...(q.repair ? { repair: q.repair } : {}),
      priceTjs: { not: null }, areaSqm: { not: null },
      AND: [marketCatalogWhere()],
    },
    select: { source: true, sellerId: true, sellerPhone: true, isAgency: true, priceTjs: true, areaSqm: true, pricePerSqmTjs: true, lastSeenAt: true },
    take: FETCH_LIMIT,
  });
  const rows: CompareRow[] = listings.map((l) => {
    const price = Number(l.priceTjs);
    const area = Number(l.areaSqm);
    return {
      source: l.source, sellerId: l.sellerId, sellerPhone: l.sellerPhone, isAgency: l.isAgency, priceTjs: price, areaSqm: area,
      pricePerSqmTjs: l.pricePerSqmTjs != null ? Number(l.pricePerSqmTjs) : area > 0 ? price / area : 0, lastSeenAt: l.lastSeenAt,
    };
  });
  return { query: q, truncated: listings.length >= FETCH_LIMIT, ...compareFromRows(rows, await activeCountsBySeller()) };
}
