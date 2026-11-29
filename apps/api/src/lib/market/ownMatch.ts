/**
 * «НАШ ОБЪЕКТ ВИСИТ ЕЩЁ И НА SOMON/PAYDO» (владелец, 02.11.2026).
 *
 * Клиент продаёт квартиру через нас и параллельно выставляет её сам. Агент должен
 * узнать об этом первым: сравнить цены и условия, поговорить с владельцем. Здесь
 * две части:
 *
 *  1. scoreOwnMatch — ЧИСТАЯ оценка «это объявление — тот же объект?» (без базы).
 *  2. runOwnMatching — прогон по всем нашим активным объектам: находит кандидатов в
 *     каталоге MarketListing, пишет PropertyMarketMatch и шлёт агенту пуш.
 *
 * ЛОЖНАЯ ТРЕВОГА ХУЖЕ ПРОПУСКА. Лишний пуш «ваш объект найден на Somon» про чужую
 * квартиру приучает агента не открывать такие уведомления вовсе — и тогда
 * пропадает и настоящее. Поэтому:
 *
 *  · Совпадение параметров САМО ПО СЕБЕ кандидата не даёт. Панельные 3-комнатные на
 *    5-м этаже девятиэтажки с одной площадью стоят в десятках одинаковых домов
 *    района — район + комнаты + площадь + этаж + цена не отличают нашу квартиру от
 *    соседской. Параметры (максимум 80 баллов) лишь подтверждают, а «ТОТ ЖЕ
 *    ОБЪЕКТ» говорит один из двух опознавательных признаков: телефон владельца в
 *    объявлении (но только личный: номер, стоящий на трёх и более объявлениях или
 *    на объявлении агентства, склеивает всё подряд и признаком не считается) или
 *    координаты точки ближе 50 м при известном и совпавшем этаже (в 150 м стоят
 *    дома-близнецы, без этажа точка «тот же объект» не говорит).
 *  · Противоречие отбрасывает пару сразу: другое число комнат, площадь дальше
 *    чем на 3 м², другой этаж или этажность, цена дальше ±15%, точка дальше 2 км.
 *    «Неизвестно» противоречием не считается, но и баллов не даёт.
 *  · Порог: с телефоном ≥ 70, без него (по точке) ≥ 85.
 *
 * ТЕЛЕФОН ВЛАДЕЛЬЦА ПОПАДАЕТ ТОЛЬКО В СРАВНЕНИЕ. Ни в причины, ни в лог, ни в пуш
 * номер целиком не пишется (в логе — маска `+9929300••456`).
 *
 * Одна дверь на «объект ↔ площадка»: сравнивает только эта функция, остальные
 * места (cron, маршруты) её зовут, своих правил совпадения не заводят.
 */

import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../db.js";
import { sendPushToAgent } from "../../push.js";
import { phoneTail, PHONE_TAIL_LEN } from "../clientPhones.js";
import { maskClientPhone } from "../clientPhone.js";
import { distanceMeters } from "../geo.js";
import { loadMoneyContext, toTjs } from "../money.js";
import { logSystemError } from "../systemError.js";
import { marketCatalogWhere } from "./somonRubrics.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { createNotificationsStrict } from "../notifications.js";
import { publishNotificationNew } from "../livePublish.js";
import { notifyShabnamMarketMatch } from "../shabnamRoles/marketMatchNotice.js";
import { listingPhotoHashes, ownPhotoHashes, OWN_PHOTOS_TO_CHECK, photosMatch, type PhotoHashBudget } from "./photoHash.js";

// ───────────────────────────── Правила совпадения ─────────────────────────────

/** Насколько может разойтись площадь одного объекта в двух записях (как в listingDedupe). */
export const OWN_AREA_TOLERANCE_SQM = 3;
/** Допуск по цене: владелец мог выставить дороже/дешевле нас, но не вдвое. */
export const OWN_PRICE_TOLERANCE = 0.15;
/** Точка ближе этого И с известным совпавшим этажом — «тот же объект» (дома-близнецы стоят в 100–150 м). */
export const OWN_GEO_NEAR_M = 50;
/** Номер, стоящий на большем числе активных объявлений каталога, — номер посредника, а не владельца. */
export const OWN_PHONE_MAX_LISTINGS = 2;
/** Точки дальше этого — противоречие (координаты площадок приблизительны, 2 км — с запасом). */
export const OWN_GEO_FAR_M = 2000;
export const OWN_THRESHOLD_WITH_PHONE = 70;
export const OWN_THRESHOLD_WITHOUT_PHONE = 85;
/** Повторный пуш о цене — только если она на площадке сдвинулась хотя бы на столько. */
export const OWN_PRICE_RENOTIFY_SHARE = 0.03;

export interface OwnMatchProperty {
  type: string;
  rooms: number | null;
  areaSqm: number | null;
  floor: number | null;
  totalFloors: number | null;
  /** Цена в сомони (доллары приводятся снаружи по курсу). */
  priceTjs: number | null;
  districtName: string | null;
  lat: number | null;
  lng: number | null;
  /** Последние 9 цифр каждого номера владельца. */
  ownerPhoneTails: string[];
}

export interface OwnMatchListing {
  propertyType: string;
  districtName: string | null;
  rooms: number | null;
  areaSqm: number | null;
  floor: number | null;
  totalFloors: number | null;
  priceTjs: number | null;
  latitude: number | null;
  longitude: number | null;
  sellerPhone: string | null;
  /** Объявление агентства/застройщика: его номер склеивает чужие объекты. Не задано — не агентство. */
  isAgency?: boolean;
  /** Сколько активных объявлений каталога стоит на этом номере. Не задано — считаем, что одно. */
  sellerPhoneListings?: number;
  /** Хоть одно фото объявления совпало отпечатком с нашим (photoHash.ts). Не задано — фото не сравнивали. */
  photoMatched?: boolean;
}

export interface MatchReason {
  code: "phone" | "photo" | "photoAi" | "photoAiMaybe" | "geo" | "near" | "district" | "rooms" | "area" | "floor" | "totalFloors" | "price";
  label: string;
}

export interface OwnMatchVerdict {
  score: number;
  reasons: MatchReason[];
  /** Прошла порог — стоит записать совпадение. */
  candidate: boolean;
  phoneMatched: boolean;
  /**
   * Насколько уверены, что это тот же объект (28.11.2026, владелец: «точные совпадения»). «sure» — телефон
   * владельца или фото + ещё два признака: только такое уходит агенту. «maybe» — опознали по точке на карте:
   * видно в карточке объекта и сводке директору с пометкой «возможно», агенту не пишем.
   */
  confidence: "sure" | "maybe" | null;
  /** Если пара отброшена как противоречивая — почему (для тестов и отладки). */
  rejected: string | null;
}

function normDistrict(name: string | null): string | null {
  const s = (name ?? "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return s || null;
}

/**
 * Номера из свободной строки контакта: «+992 927 12 34 56, жена 900 11 22 33».
 *
 * Строка режется по буквам, запятым и «+»; внутри куска цифры склеиваются, а если их
 * больше 12 — это два номера через пробел («900 00 00 56 927 11 22 33»): отрезаем по
 * 12 цифр, когда начинается с кода 992, иначе по 9. Один номер из цифр в 9–12 берём целиком.
 */
export function extractPhoneTails(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const tails = new Set<string>();
  for (const chunk of raw.split(/(?=\+)|[^\d\s\-().+]+/u)) {
    let digits = chunk.replace(/\D/g, "");
    while (digits.length >= PHONE_TAIL_LEN) {
      const take = digits.length > 12 ? (digits.startsWith("992") ? 12 : PHONE_TAIL_LEN) : digits.length;
      tails.add(phoneTail(digits.slice(0, take)));
      digits = digits.slice(take);
    }
  }
  return [...tails];
}

/** Маска номера для лога: `+9929300••456`. */
export function maskTail(tail: string): string {
  return maskClientPhone(`+992${tail}`);
}

const REJECT = (why: string): OwnMatchVerdict => ({ score: 0, reasons: [], candidate: false, phoneMatched: false, confidence: null, rejected: why });

/**
 * Сколько НЕЗАВИСИМЫХ подтверждений нужно фото, чтобы стать «точно» (ревью 28.11.2026). Район, комнаты, площадь и
 * цена подтверждением НЕ считаются: по ним кандидаты и отобраны, у любого двойника в том же доме они те же.
 * Независимые — только этаж, этажность и точка на карте рядом (OWN_PHOTO_NEAR_M); телефон собственника «точно» сам.
 */
export const OWN_PHOTO_CONFIRMING_MIN = 2;
/** Точка объявления не дальше этого от нашей — подтверждение для фото (координаты площадок приблизительны). */
export const OWN_PHOTO_NEAR_M = 300;
const INDEPENDENT: ReadonlySet<MatchReason["code"]> = new Set(["floor", "totalFloors", "geo", "near"]);

/**
 * Уверенность по сохранённым причинам (PropertyMarketMatch.reasons) — одно правило для свежей оценки и для
 * уже записанных пар. Телефон — сильнейший признак; фото — «точно» только с двумя независимыми подтверждениями.
 */
export function matchConfidence(reasons: ReadonlyArray<Pick<MatchReason, "code">>): "sure" | "maybe" {
  const codes = new Set(reasons.map((r) => r.code));
  if (codes.has("phone")) return "sure";
  const independent = [...codes].filter((c) => INDEPENDENT.has(c)).length;
  // ИИ сверил фото «та же» уверенно (≥ 90, lib/market/photoAiCompare.ts) — хватает одного независимого признака.
  if (codes.has("photoAi") && independent >= 1) return "sure";
  return codes.has("photo") && independent >= OWN_PHOTO_CONFIRMING_MIN ? "sure" : "maybe";
}

/** Почему уверены — словами для сообщения агенту (без номера телефона). */
export function confidenceWhy(reasons: ReadonlyArray<Pick<MatchReason, "code">>): string {
  const codes = new Set(reasons.map((r) => r.code));
  const parts: string[] = [];
  if (codes.has("photo")) parts.push("совпали фото");
  if (codes.has("photoAi")) parts.push("ИИ сверил фото: та же квартира");
  if (codes.has("phone")) parts.push("телефон собственника");
  if (codes.has("geo")) parts.push("точка на карте");
  const extra = (["rooms", "area", "floor", "district"] as const).filter((c) => codes.has(c));
  const words: Record<string, string> = { rooms: "комнаты", area: "площадь", floor: "этаж", district: "район" };
  if (extra.length) parts.push(extra.map((c) => words[c]).join(", "));
  return parts.join(", ");
}

export function scoreOwnMatch(p: OwnMatchProperty, l: OwnMatchListing): OwnMatchVerdict {
  // ── Противоречия: любое из них закрывает пару. ──
  if (p.type !== l.propertyType) return REJECT("type");
  if (p.rooms != null && l.rooms != null && p.rooms !== l.rooms) return REJECT("rooms");
  if (p.areaSqm != null && l.areaSqm != null && Math.abs(p.areaSqm - l.areaSqm) > OWN_AREA_TOLERANCE_SQM) return REJECT("area");
  if (p.floor != null && l.floor != null && p.floor !== l.floor) return REJECT("floor");
  if (p.totalFloors != null && l.totalFloors != null && p.totalFloors !== l.totalFloors) return REJECT("totalFloors");
  let priceShare: number | null = null;
  if (p.priceTjs != null && l.priceTjs != null && p.priceTjs > 0 && l.priceTjs > 0) {
    priceShare = Math.abs(p.priceTjs - l.priceTjs) / Math.min(p.priceTjs, l.priceTjs);
    if (priceShare > OWN_PRICE_TOLERANCE) return REJECT("price");
  }
  let distance: number | null = null;
  if (p.lat != null && p.lng != null && l.latitude != null && l.longitude != null) {
    distance = distanceMeters(p.lat, p.lng, l.latitude, l.longitude);
    if (distance > OWN_GEO_FAR_M) return REJECT("geo");
  }

  const reasons: MatchReason[] = [];
  let score = 0;

  // ── Опознавательные признаки: «тот же объект», а не «похожий». ──
  const sellerTail = l.sellerPhone ? phoneTail(l.sellerPhone) : "";
  const personalPhone = !l.isAgency && (l.sellerPhoneListings ?? 1) <= OWN_PHONE_MAX_LISTINGS;
  const phoneMatched = personalPhone && sellerTail.length === PHONE_TAIL_LEN && p.ownerPhoneTails.includes(sellerTail);
  if (phoneMatched) {
    score += 40;
    reasons.push({ code: "phone", label: "Телефон владельца совпал с телефоном в объявлении" });
  }
  // Фото: те же перезалитые снимки (отпечаток dHash). Похожая квартира в том же доме с другими фото не совпадёт.
  const photoMatched = l.photoMatched === true;
  if (photoMatched) {
    score += 40;
    reasons.push({ code: "photo", label: "Фото в объявлении те же, что у нашего объекта" });
  }
  // Точка сама по себе дом-близнец не отличает: «тот же объект» только при известном с обеих
  // сторон этаже (совпадение этажа уже проверено выше — разные этажи отброшены).
  const geoNear = distance != null && distance <= OWN_GEO_NEAR_M && p.floor != null && l.floor != null;
  if (geoNear) {
    score += 25;
    reasons.push({ code: "geo", label: `Точка на карте в ${Math.max(10, Math.round((distance as number) / 10) * 10)} м от нашего объекта, этаж тот же` });
  }

  // Точка рядом (но не «тот же объект»): баллов не даёт, только подтверждает фото (matchConfidence).
  if (!geoNear && distance != null && distance <= OWN_PHOTO_NEAR_M) {
    reasons.push({ code: "near", label: `Точка на карте в ${Math.round(distance / 10) * 10} м` });
  }

  // ── Подтверждающие параметры (вместе максимум 80). ──
  const dp = normDistrict(p.districtName);
  const dl = normDistrict(l.districtName);
  if (dp && dl && dp === dl) {
    score += 15;
    reasons.push({ code: "district", label: "Тот же район" });
  }
  if (p.rooms != null && l.rooms != null) {
    score += 10;
    reasons.push({ code: "rooms", label: `${l.rooms} комн.` });
  }
  if (p.areaSqm != null && l.areaSqm != null) {
    const diff = Math.abs(p.areaSqm - l.areaSqm);
    score += diff <= 1 ? 20 : 12;
    reasons.push({ code: "area", label: diff < 0.05 ? "Площадь совпала" : `Площадь отличается на ${diff.toFixed(1)} м²` });
  }
  if (p.floor != null && l.floor != null) {
    score += 15;
    reasons.push({ code: "floor", label: `Тот же этаж (${l.floor})` });
  }
  if (p.totalFloors != null && l.totalFloors != null) {
    score += 5;
    reasons.push({ code: "totalFloors", label: `Та же этажность (${l.totalFloors})` });
  }
  if (priceShare != null) {
    score += priceShare <= 0.02 ? 15 : priceShare <= 0.05 ? 10 : 5;
    reasons.push({ code: "price", label: priceShare < 0.005 ? "Цена та же" : `Цена отличается на ${Math.round(priceShare * 100)}%` });
  }

  score = Math.min(100, score);
  const hasIdentity = phoneMatched || photoMatched || geoNear;
  const threshold = phoneMatched || photoMatched ? OWN_THRESHOLD_WITH_PHONE : OWN_THRESHOLD_WITHOUT_PHONE;
  const candidate = hasIdentity && score >= threshold;
  return { score, reasons, candidate, phoneMatched, confidence: candidate ? matchConfidence(reasons) : null, rejected: null };
}

// ───────────────────────────── Прогон по объектам ─────────────────────────────

/** Сколько объектов обрабатываем одним запросом в каталог (OR по объектам, а не запрос на каждый). */
const PROPERTY_CHUNK = 40;
/** Потолок объявлений на один запрос — защита от неограниченной выборки. */
const LISTING_TAKE = 4000;
/** Потолок объектов за прогон. */
const PROPERTY_LIMIT = 3000;
/** Окно по координатам для выборки: ~0,001° ≈ 110 м по широте — с запасом над точкой «тот же объект» (50 м). */
const GEO_BOX_DEG = 0.001;
/** Сколько строк рассылки читаем за один запрос (страницы идут по курсору, потолка на прогон нет). */
const NOTIFY_PAGE = 500;
/** Защита от бесконечного цикла по страницам: 500 x 200 = 100 000 пар. */
const NOTIFY_MAX_PAGES = 200;

export interface OwnMatchingStats {
  properties: number;
  created: number;
  updated: number;
  newNotified: number;
  priceNotified: number;
  goneNotified: number;
  /** Пар, опознанных по фото за прогон. */
  photoMatched: number;
  /** «Возможно» (без телефона и фото): агенту не пишем, видно в карточке и сводке директору. */
  maybeHeld: number;
  /** Сообщений Шабнам агенту «ваш объект висит на площадке». */
  shabnamNotified: number;
  /** Пар «возможно», сверенных моделью по фото, и сколько из них стали «точно». */
  aiChecked: number;
  aiUpgraded: number;
}

/** Площадка человеческим именем для текста пуша: "somon.tj" → "Somon". */
export function platformName(source: string): string {
  const s = source.toLowerCase();
  if (s.includes("somon")) return "Somon";
  if (s.includes("paydo")) return "Paydo";
  return source.replace(/\.tj$/i, "").replace(/^./, (c) => c.toUpperCase());
}

/** 1 120 000 — пробелы обычные, не NBSP: так число не переносится в середине и читается в шторке. */
function fmt(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function shortTitle(title: string): string {
  const t = title.replace(/\s+/g, " ").trim();
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

function num(v: { toString(): string } | null | undefined): number | null {
  if (v == null) return null;
  const n = Number(v.toString());
  return Number.isFinite(n) ? n : null;
}

type PropertyRow = Prisma.PropertyGetPayload<{
  select: {
    id: true; shortId: true; title: true; type: true; rooms: true; areaSqm: true; floor: true; totalFloors: true;
    price: true; currency: true; lat: true; lng: true; ownerContact: true; assignedAgentId: true;
    district: { select: { name: true } };
    photos: { select: { url: true }; orderBy: { order: "asc" }; take: number };
  };
}>;

const PROPERTY_SELECT = {
  id: true, shortId: true, title: true, type: true, rooms: true, areaSqm: true, floor: true, totalFloors: true,
  price: true, currency: true, lat: true, lng: true, ownerContact: true, assignedAgentId: true,
  district: { select: { name: true } },
  photos: { select: { url: true }, orderBy: { order: "asc" as const }, take: OWN_PHOTOS_TO_CHECK },
} as const;

function toMatchProperty(row: PropertyRow, priceTjs: number | null): OwnMatchProperty {
  return {
    type: row.type,
    rooms: row.rooms,
    areaSqm: num(row.areaSqm),
    floor: row.floor,
    totalFloors: row.totalFloors,
    priceTjs,
    districtName: row.district?.name ?? null,
    lat: num(row.lat),
    lng: num(row.lng),
    ownerPhoneTails: extractPhoneTails(row.ownerContact),
  };
}

/**
 * Условие выборки кандидатов одного объекта: тип, комнаты, площадь, и (телефон | точка).
 * Район в условие НЕ входит: одним районом пара кандидатом стать не может (нужен
 * опознавательный признак), а условие раздувало выборку и вытесняло давние объявления.
 * Для точки при известном этаже требуем тот же этаж — иначе дом-близнец не отсечь.
 */
function candidateWhere(row: PropertyRow, mp: OwnMatchProperty): Prisma.MarketListingWhereInput {
  const anyOf: Prisma.MarketListingWhereInput[] = [];
  if (mp.ownerPhoneTails.length) anyOf.push({ sellerPhone: { in: mp.ownerPhoneTails.map((t) => `+992${t}`) } });
  if (mp.lat != null && mp.lng != null && mp.floor != null) {
    anyOf.push({
      latitude: { gte: mp.lat - GEO_BOX_DEG, lte: mp.lat + GEO_BOX_DEG },
      longitude: { gte: mp.lng - GEO_BOX_DEG, lte: mp.lng + GEO_BOX_DEG },
      floor: mp.floor,
    });
  }
  return {
    propertyType: row.type,
    ...(mp.rooms != null ? { rooms: mp.rooms } : {}),
    ...(mp.areaSqm != null
      ? { areaSqm: { gte: mp.areaSqm - OWN_AREA_TOLERANCE_SQM, lte: mp.areaSqm + OWN_AREA_TOLERANCE_SQM } }
      : {}),
    OR: anyOf,
  };
}

/** Сколько активных объявлений каталога стоит на каждом из номеров (ключ — номер как в базе). */
async function countListingsByPhone(phones: string[]): Promise<Map<string, number>> {
  if (phones.length === 0) return new Map();
  const groups = await prisma.marketListing.groupBy({
    by: ["sellerPhone"],
    where: { isActive: true, sellerPhone: { in: phones }, AND: [marketCatalogWhere()] },
    _count: { _all: true },
  });
  return new Map(groups.filter((g) => g.sellerPhone).map((g) => [g.sellerPhone as string, g._count._all]));
}

/**
 * Прогон: найти наши объекты на площадках и уведомить агентов.
 *
 * Вызывать из cron после сбора каталога: `await runOwnMatching()`. Безопасно
 * запускать повторно и параллельно — пуш уходит один раз (метка notifiedAt
 * занимается атомарным updateMany ДО отправки, считаем count).
 */
export async function runOwnMatching(options: { photos?: boolean } = {}): Promise<OwnMatchingStats> {
  const stats: OwnMatchingStats = {
    properties: 0, created: 0, updated: 0, newNotified: 0, priceNotified: 0, goneNotified: 0, photoMatched: 0, maybeHeld: 0, shabnamNotified: 0, aiChecked: 0, aiUpgraded: 0,
  };

  const [properties, money] = await Promise.all([
    prisma.property.findMany({
      where: { status: "AVAILABLE", deletedAt: null, type: { in: ["APARTMENT", "HOUSE"] } },
      select: PROPERTY_SELECT,
      orderBy: { createdAt: "desc" },
      take: PROPERTY_LIMIT,
    }),
    loadMoneyContext(),
  ]);
  stats.properties = properties.length;
  if (properties.length === 0) return stats;

  const photoBudget: PhotoHashBudget = { downloadsLeft: PHOTO_DOWNLOADS_PER_RUN };
  const prepared = properties.map((row) => {
    const priceTjs = row.price != null ? Math.round(toTjs(row.price, row.currency, money)) : null;
    return { row, mp: toMatchProperty(row, priceTjs) };
  });

  for (let i = 0; i < prepared.length; i += PROPERTY_CHUNK) {
    // Объект без телефона и точки всё ещё может найтись по фото — поэтому в пачку идут и такие.
    const chunk = prepared.slice(i, i + PROPERTY_CHUNK).filter((x) => candidateWhere(x.row, x.mp).OR?.length || (options.photos && x.row.photos.length));
    if (chunk.length === 0) continue;

    const idWheres = chunk.map((x) => candidateWhere(x.row, x.mp)).filter((w) => (w.OR?.length ?? 0) > 0);
    const [listings, existing] = await Promise.all([
      idWheres.length === 0 ? Promise.resolve([]) : prisma.marketListing.findMany({
        where: {
          isActive: true,
          dealType: "SALE",
          OR: idWheres,
          AND: [marketCatalogWhere()],
        },
        select: {
          id: true, source: true, propertyType: true, districtName: true, rooms: true, areaSqm: true, floor: true, totalFloors: true,
          priceTjs: true, latitude: true, longitude: true, sellerPhone: true, isAgency: true,
        },
        orderBy: { lastSeenAt: "desc" },
        take: LISTING_TAKE,
      }),
      prisma.propertyMarketMatch.findMany({
        where: { propertyId: { in: chunk.map((x) => x.row.id) } },
        select: { id: true, propertyId: true, listingId: true, status: true, score: true },
      }),
    ]);
    if (listings.length >= LISTING_TAKE) {
      console.warn(`[own-match] выборка упёрлась в потолок ${LISTING_TAKE} объявлений — часть кандидатов могла не попасть в прогон`);
    }
    const existingByKey = new Map(existing.map((m) => [`${m.propertyId}:${m.listingId}`, m]));
    const phoneCounts = await countListingsByPhone([...new Set(listings.map((l) => l.sellerPhone).filter((x): x is string => !!x))]);

    const toCreate: Prisma.PropertyMarketMatchCreateManyInput[] = [];
    const found = new Set<string>();
    const recheck: RecheckPair[] = [];
    for (const { row, mp } of chunk) {
      for (const l of listings) {
        const verdict = scoreOwnMatch(mp, listingInput(l, phoneCounts));
        if (!verdict.candidate) continue;
        found.add(`${row.id}:${l.id}`);
        // «Возможно» без телефона — фото ещё может поднять до «точно» (photoPass), причины при этом сохраняются.
        if (verdict.confidence === "maybe") recheck.push({ row, mp, listingId: l.id, source: l.source, input: listingInput(l, phoneCounts) });
        const prev = existingByKey.get(`${row.id}:${l.id}`);
        if (!prev) {
          toCreate.push({
            propertyId: row.id, listingId: l.id, score: verdict.score, reasons: verdict.reasons as unknown as Prisma.InputJsonValue,
            // Цена на момент находки — точка отсчёта для «цена сдвинулась»: без неё пара с пустой
            // ценой на первом пуше навсегда лишалась бы повторных уведомлений о цене.
            lastPriceTjs: num(l.priceTjs),
          });
        } else if (prev.status !== "DISMISSED" && prev.score !== verdict.score) {
          await prisma.propertyMarketMatch.update({
            where: { id: prev.id },
            data: { score: verdict.score, reasons: verdict.reasons as unknown as Prisma.InputJsonValue },
          });
          stats.updated++;
        }
      }
    }
    if (options.photos) stats.photoMatched += await photoPass(chunk, found, existingByKey, toCreate, photoBudget, recheck);
    if (toCreate.length) {
      // skipDuplicates: параллельный прогон мог создать ту же пару между чтением и записью.
      const res = await prisma.propertyMarketMatch.createMany({ data: toCreate, skipDuplicates: true });
      stats.created += res.count;
    }
  }

  // Пары «возможно» — модель сравнивает фото «глазами» (только в прогоне с фото, раз в 6 ч, бюджет в сутки).
  if (options.photos) {
    const { runPhotoAiChecks } = await import("./photoAiCompare.js");
    const ai = await runPhotoAiChecks((r) => matchConfidence(Array.isArray(r) ? (r as MatchReason[]) : []) === "maybe")
      .catch((err) => {
        void logSystemError("ai", `Сверка фото моделью не прошла: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "market-photo-ai-run" });
        return { checked: 0, upgraded: 0 };
      });
    stats.aiChecked = ai.checked;
    stats.aiUpgraded = ai.upgraded;
  }
  await notifyPending(stats);
  return stats;
}

const NOTIFY_SELECT = {
  id: true, notifiedAt: true, lastPriceTjs: true, goneNotifiedAt: true, reasons: true,
  property: { select: { id: true, shortId: true, title: true, price: true, currency: true, assignedAgentId: true } },
  listing: { select: { source: true, priceTjs: true, isActive: true, sourceUrl: true } },
} satisfies Prisma.PropertyMarketMatchSelect;

type NotifyRow = Prisma.PropertyMarketMatchGetPayload<{ select: typeof NOTIFY_SELECT }>;

const LIVE_PROPERTY = { status: "AVAILABLE", deletedAt: null, assignedAgentId: { not: null } } as const;

/**
 * Читает строки рассылки страницами по курсору (id) и отдаёт каждую страницу обработчику.
 * Раньше был один запрос `take: 500` без порядка: 500 давно уведомлённых пар вытесняли
 * новые, и новые совпадения переставали доходить до агента. Теперь выборок три (новые,
 * снятые, цена), и каждая читается ДО КОНЦА — потолка на прогон нет.
 */
async function forEachPendingPage(
  where: Prisma.PropertyMarketMatchWhereInput,
  handle: (rows: NotifyRow[]) => Promise<void>,
): Promise<void> {
  let cursor: string | undefined;
  for (let page = 0; page < NOTIFY_MAX_PAGES; page++) {
    const rows = await prisma.propertyMarketMatch.findMany({
      where,
      select: NOTIFY_SELECT,
      orderBy: { id: "asc" },
      take: NOTIFY_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (rows.length === 0) return;
    await handle(rows);
    if (rows.length < NOTIFY_PAGE) return;
    cursor = rows[rows.length - 1].id;
  }
  console.warn(`[own-match] рассылка упёрлась в ${NOTIFY_MAX_PAGES} страниц — остаток уйдёт в следующем прогоне`);
}

/**
 * Рассылка. Метку занимаем updateMany с условием ДО отправки: два параллельных
 * прогона увидят одну и ту же строку, но count === 1 получит только один. Если
 * отправка упала (sendPushToAgent бросил) — метку СНИМАЕМ, и следующий прогон
 * повторит: иначе сбой оставлял бы агента без находки навсегда.
 *
 * ОГРАНИЧЕНИЕ (без миграции): кому ушёл пуш, не хранится. Если ответственного за
 * объект сменили после первого пуша, новый агент узнает о находке только из блока
 * «На площадках» в карточке и при изменении цены/снятии объявления; отдельного
 * «вам передали объект с находкой» нет. Нужна колонка notifiedAgentId.
 */
async function notifyPending(stats: OwnMatchingStats): Promise<void> {
  // Объявление снова появилось на площадке — пуш «сняли» должен суметь уйти снова.
  await prisma.propertyMarketMatch.updateMany({
    where: { goneNotifiedAt: { not: null }, listing: { isActive: true } },
    data: { goneNotifiedAt: null },
  });

  const status = { in: ["CANDIDATE", "CONFIRMED"] };
  const money = await loadMoneyContext();
  const handle = (rows: NotifyRow[]) => notifyRows(rows, money, stats);

  // 1) Новые находки.
  await forEachPendingPage({ status, property: LIVE_PROPERTY, notifiedAt: null, listing: { isActive: true } }, handle);
  // 2) Объявление сняли.
  await forEachPendingPage(
    { status, property: LIVE_PROPERTY, notifiedAt: { not: null }, listing: { isActive: false }, goneNotifiedAt: null },
    handle,
  );
  // 3) Цена на площадке (сравнение с прежней — в notifyRows).
  await forEachPendingPage({ status, property: LIVE_PROPERTY, notifiedAt: { not: null }, listing: { isActive: true } }, handle);
}

async function notifyRows(rows: NotifyRow[], money: Awaited<ReturnType<typeof loadMoneyContext>>, stats: OwnMatchingStats): Promise<void> {
  // Владелец 27.11.2026 («Все пять групп»): совпадения с площадками по умолчанию только в колокольчик, без звонка телефона.
  // Один раз на пачку; не прочитали Настройки — тоже тихо.
  const pushOn = rows.length > 0 && (await automationSwitchOn("notifyMarketMatchPushEnabled").catch(() => false));
  for (const m of rows) {
    const agentId = m.property.assignedAgentId;
    if (!agentId) continue;
    const site = platformName(m.listing.source);
    const listingPrice = num(m.listing.priceTjs);
    const ourPrice = m.property.price != null ? Math.round(toTjs(m.property.price, m.property.currency, money)) : null;
    const title = shortTitle(m.property.title);
    const base = {
      kind: "market" as const,
      url: `/properties/${m.property.shortId}`,
      tag: `own-market-match:${m.id}`,
    };
    const ours = ourPrice != null ? ` (у нас ${fmt(ourPrice)})` : "";

    if (!m.listing.isActive) {
      const at = new Date();
      const claim = await prisma.propertyMarketMatch.updateMany({
        where: { id: m.id, goneNotifiedAt: null },
        data: { goneNotifiedAt: at },
      });
      if (claim.count !== 1) continue;
      const sent = await safePush(pushOn, agentId, { ...base, title: "Объявление сняли с площадки", body: `Ваш объект «${title}» больше не виден на ${site}` });
      if (!sent) {
        await prisma.propertyMarketMatch.updateMany({ where: { id: m.id, goneNotifiedAt: at }, data: { goneNotifiedAt: null } });
        continue;
      }
      stats.goneNotified++;
      continue;
    }

    if (m.notifiedAt == null) {
      // Владелец 28.11.2026: агенту — только «точно» (телефон собственника или фото + два признака). «Возможно»
      // ждёт: notifiedAt не ставим, и если следующий прогон найдёт фото или телефон, сообщение уйдёт тогда.
      const reasons = Array.isArray(m.reasons) ? (m.reasons as unknown as MatchReason[]) : [];
      if (matchConfidence(reasons) !== "sure") {
        stats.maybeHeld++;
        continue;
      }
      const at = new Date();
      const claim = await prisma.propertyMarketMatch.updateMany({
        where: { id: m.id, notifiedAt: null },
        data: { notifiedAt: at, lastPriceTjs: listingPrice },
      });
      if (claim.count !== 1) continue;
      const price = listingPrice != null ? `: ${fmt(listingPrice)} с${ours}` : "";
      const sent = await safePush(pushOn, agentId, { ...base, title: "Ваш объект есть на площадке", body: `Ваш объект «${title}» найден на ${site}${price}` });
      if (!sent) {
        await prisma.propertyMarketMatch.updateMany({ where: { id: m.id, notifiedAt: at }, data: { notifiedAt: null } });
        continue;
      }
      stats.newNotified++;
      const told = await notifyShabnamMarketMatch({
        matchId: m.id, agentId, propertyShortId: m.property.shortId, propertyTitle: m.property.title, site,
        listingUrl: m.listing.sourceUrl, listingPriceTjs: listingPrice, ourPriceTjs: ourPrice, why: confidenceWhy(reasons),
      }).catch(() => false);
      if (told) stats.shabnamNotified++;
      continue;
    }

    if (listingPrice == null) continue;
    const last = num(m.lastPriceTjs);
    if (last == null || last <= 0) {
      // Цены на момент находки не было, теперь есть: запоминаем как точку отсчёта, без пуша.
      await prisma.propertyMarketMatch.updateMany({ where: { id: m.id, lastPriceTjs: null }, data: { lastPriceTjs: listingPrice } });
      continue;
    }
    if (Math.abs(listingPrice - last) / last < OWN_PRICE_RENOTIFY_SHARE) continue;
    // Оптимистичная блокировка по прежней цене: второй прогон увидит уже новую и промолчит.
    const claim = await prisma.propertyMarketMatch.updateMany({
      where: { id: m.id, lastPriceTjs: m.lastPriceTjs },
      data: { lastPriceTjs: listingPrice },
    });
    if (claim.count !== 1) continue;
    const sent = await safePush(pushOn, agentId, {
      ...base,
      title: "Цена на площадке изменилась",
      body: `«${title}» на ${site}: ${fmt(last)} → ${fmt(listingPrice)} с${ours}`,
    });
    if (!sent) {
      await prisma.propertyMarketMatch.updateMany({ where: { id: m.id, lastPriceTjs: listingPrice }, data: { lastPriceTjs: m.lastPriceTjs } });
      continue;
    }
    stats.priceNotified++;
  }
}

/** true — отправка не бросила. Ошибка пишется в журнал без номеров и текста пуша. */
async function safePush(pushOn: boolean, agentId: string, payload: Parameters<typeof sendPushToAgent>[1] & { kind: string }): Promise<boolean> {
  try {
    if (pushOn) await sendPushToAgent(agentId, payload);
    // Строгая запись: сбой ленты обязан бросить, иначе метка notifiedAt останется и событие пропадёт (ревью 27.11).
    else {
      await createNotificationsStrict([agentId], payload);
      publishNotificationNew([agentId]);
    }
    return true;
  } catch (err) {
    void logSystemError("api", `Пуш о совпадении с площадкой не ушёл: ${err instanceof Error ? err.name : "ошибка"}`, { url: payload.url });
    return false;
  }
}


// ───────────────────────────── Опознание по фото ─────────────────────────────

/** Сколько фото (наших и площадок) за прогон можно скачать или прочитать заново; остальное досчитает следующий. */
export const PHOTO_DOWNLOADS_PER_RUN = 100;
/** Потолок объявлений «похожих по параметрам» на пачку объектов. */
const PHOTO_LISTING_TAKE = 1500;

type ListingRow = {
  propertyType: string; districtName: string | null; rooms: number | null; areaSqm: unknown; floor: number | null;
  totalFloors: number | null; priceTjs: unknown; latitude: unknown; longitude: unknown; sellerPhone?: string | null; isAgency: boolean;
};

/** Объявление в вид для scoreOwnMatch — одно место для основного прохода и прохода по фото. */
function listingInput(l: ListingRow, phoneCounts?: Map<string, number>): OwnMatchListing {
  return {
    propertyType: l.propertyType, districtName: l.districtName, rooms: l.rooms, areaSqm: num(l.areaSqm as never), floor: l.floor,
    totalFloors: l.totalFloors, priceTjs: num(l.priceTjs as never), latitude: num(l.latitude as never), longitude: num(l.longitude as never),
    sellerPhone: l.sellerPhone ?? null, isAgency: l.isAgency,
    sellerPhoneListings: l.sellerPhone ? (phoneCounts?.get(l.sellerPhone) ?? 1) : undefined,
  };
}

/** Пара «наш объект ↔ объявление», которой фото может дать опознание (или поднять «возможно» до «точно»). */
interface RecheckPair {
  row: PropertyRow;
  mp: OwnMatchProperty;
  listingId: string;
  source: string;
  input: OwnMatchListing;
}

/**
 * Объявления, которые МОГУТ быть нашим объектом по параметрам (тип, комнаты, площадь ±3 м², цена ±15%, этаж),
 * с фото. Сами по себе параметры кандидата не дают (дома-близнецы): решает фото плюс независимые подтверждения.
 */
function photoCandidateWhere(row: PropertyRow, mp: OwnMatchProperty): Prisma.MarketListingWhereInput | null {
  if (!row.photos.length || mp.rooms == null || mp.areaSqm == null || mp.priceTjs == null) return null;
  return {
    propertyType: row.type,
    rooms: mp.rooms,
    areaSqm: { gte: mp.areaSqm - OWN_AREA_TOLERANCE_SQM, lte: mp.areaSqm + OWN_AREA_TOLERANCE_SQM },
    priceTjs: { gte: mp.priceTjs / (1 + OWN_PRICE_TOLERANCE), lte: mp.priceTjs * (1 + OWN_PRICE_TOLERANCE) },
    photoCount: { gt: 0 },
    ...(mp.floor != null ? { OR: [{ floor: mp.floor }, { floor: null }] } : {}),
  };
}

/**
 * «СТОКОВЫЕ» ФОТО (ревью 28.11.2026): рендеры и фасад застройщика стоят на всех квартирах дома, их совпадение ничего
 * не опознаёт. Отпечаток стоковый, если он есть у двух и больше НАШИХ объектов, или у двух и больше объявлений ОДНОЙ
 * площадки, или у трёх и больше объявлений вообще. Одно и то же фото на Somon и на Paydo (собственник выставил
 * квартиру на обеих площадках) стоковым не считается — это ровно тот случай, который мы ищем.
 */
export function stockHashes(rows: ReadonlyArray<{ key: string; hash: string }>): Set<string> {
  const byHash = new Map<string, { own: number; perHost: Map<string, number>; listings: number }>();
  for (const r of rows) {
    if (!r.hash) continue;
    const s = byHash.get(r.hash) ?? { own: 0, perHost: new Map<string, number>(), listings: 0 };
    if (r.key.startsWith("own:")) s.own++;
    else {
      s.listings++;
      let host = "";
      try { host = new URL(r.key).hostname.split(".").slice(-2).join("."); } catch { /* ключ не адрес */ }
      s.perHost.set(host, (s.perHost.get(host) ?? 0) + 1);
    }
    byHash.set(r.hash, s);
  }
  const stock = new Set<string>();
  for (const [hash, s] of byHash) {
    if (s.own >= 2 || s.listings >= 3 || [...s.perHost.values()].some((n) => n >= 2)) stock.add(hash);
  }
  return stock;
}

async function loadStockHashes(hashes: string[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const rows = await prisma.imageHashCache.findMany({ where: { hash: { in: [...new Set(hashes)] } }, select: { key: true, hash: true }, take: 20_000 });
  return stockHashes(rows);
}

async function photoPass(
  chunk: Array<{ row: PropertyRow; mp: OwnMatchProperty }>,
  found: Set<string>,
  existingByKey: Map<string, { id: string; status: string; score: number }>,
  toCreate: Prisma.PropertyMarketMatchCreateManyInput[],
  budget: PhotoHashBudget,
  recheck: RecheckPair[] = [],
): Promise<number> {
  const withWhere = chunk
    .map((x) => ({ ...x, where: photoCandidateWhere(x.row, x.mp) }))
    .filter((x): x is typeof x & { where: Prisma.MarketListingWhereInput } => x.where !== null);
  const listings = withWhere.length === 0 ? [] : await prisma.marketListing.findMany({
    where: { isActive: true, dealType: "SALE", OR: withWhere.map((x) => x.where), AND: [marketCatalogWhere()] },
    select: {
      id: true, source: true, propertyType: true, districtName: true, rooms: true, areaSqm: true, floor: true, totalFloors: true,
      priceTjs: true, latitude: true, longitude: true, isAgency: true,
    },
    orderBy: { lastSeenAt: "desc" },
    take: PHOTO_LISTING_TAKE,
  });
  // Пары без противоречий и в том же районе (район — дешёвый отсев, не признак) + «возможно» из основного прохода.
  const pairs: RecheckPair[] = recheck.filter((p) => p.row.photos.length > 0);
  for (const x of withWhere) {
    const dp = normDistrict(x.mp.districtName);
    if (!dp) continue;
    for (const l of listings) {
      if (found.has(`${x.row.id}:${l.id}`) || normDistrict(l.districtName) !== dp) continue;
      const input = listingInput({ ...l, sellerPhone: null });
      if (scoreOwnMatch(x.mp, input).rejected) continue;
      pairs.push({ row: x.row, mp: x.mp, listingId: l.id, source: l.source, input });
    }
  }
  if (pairs.length === 0) return 0;
  const raws = new Map(
    (await prisma.marketListing.findMany({ where: { id: { in: [...new Set(pairs.map((p) => p.listingId))] } }, select: { id: true, raw: true } }))
      .map((r) => [r.id, r.raw] as const),
  );
  const ownCache = new Map<string, string[]>();
  const listingCache = new Map<string, string[]>();
  for (const p of pairs) {
    if (!ownCache.has(p.row.id)) ownCache.set(p.row.id, await ownPhotoHashes(p.row.photos.map((ph) => ph.url), budget));
    if (!listingCache.has(p.listingId)) listingCache.set(p.listingId, await listingPhotoHashes(p.source, raws.get(p.listingId), budget));
  }
  const stock = await loadStockHashes([...ownCache.values(), ...listingCache.values()].flat());
  let matched = 0;
  for (const p of pairs) {
    const own = (ownCache.get(p.row.id) ?? []).filter((h) => !stock.has(h));
    const theirs = (listingCache.get(p.listingId) ?? []).filter((h) => !stock.has(h));
    if (own.length === 0 || theirs.length === 0 || !photosMatch(own, theirs)) continue;
    // Телефон и точка из основного прохода остаются во входе: причины не затираются, а дополняются фото.
    const verdict = scoreOwnMatch(p.mp, { ...p.input, photoMatched: true });
    if (!verdict.candidate) continue;
    matched++;
    const key = `${p.row.id}:${p.listingId}`;
    found.add(key);
    const reasons = verdict.reasons as unknown as Prisma.InputJsonValue;
    const pending = toCreate.findIndex((c) => c.propertyId === p.row.id && c.listingId === p.listingId);
    const prev = existingByKey.get(key);
    if (pending >= 0) toCreate[pending] = { ...toCreate[pending]!, score: verdict.score, reasons };
    else if (!prev) toCreate.push({ propertyId: p.row.id, listingId: p.listingId, score: verdict.score, reasons, lastPriceTjs: p.input.priceTjs });
    else if (prev.status !== "DISMISSED") {
      await prisma.propertyMarketMatch.update({ where: { id: prev.id }, data: { score: verdict.score, reasons } });
    }
  }
  return matched;
}
