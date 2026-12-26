/**
 * ОТВЕТ БОТА ПО ЖИВОМУ КАТАЛОГУ (24.12.2026, живые случаи Instagram: «Можете что-нибудь порекомендовать за 400 000», «можно
 * сначала узнать, есть ли у вас за 400 000» — бот просил номер и говорил «Понял, спасибо»).
 *
 * Своего поиска здесь нет: ЧТО найти — общий подбор ботов (lib/propertyMatch.ts::findMatchingProperties: только в продаже,
 * опубликованное, правило BOTS_OFFER_MODE, пересчёт долларов по курсу из Настроек, допуски политики подбора). Здесь — только
 * какой ОДИН объект можно назвать вслух и как честно сказать о нём:
 *  - есть точно под запрос — «да, есть: №…»;
 *  - точно нет, но рядом (чуть дороже, комнат на одну больше, без ремонта) — «ровно такого нет, ближе всего: №…»;
 *  - под бюджет нет ничего — самый дешёвый подходящий по остальному (комнаты, район), тоже «ближе всего»;
 *  - нет ничего — «нет»; каталог упал — `unavailable`, бот ничего не выдумывает.
 *
 * ЦЕНА ДОЛЖНА БЫТЬ ПРАВДОПОДОБНОЙ (поправка руководства 24.12.2026): в каталоге лежат карточки с ценой за метр вместо цены
 * (№236: 6 500 сомони за 59 м²) и, похоже, с долларами в поле сомони (№244: 126 000 за 100 м², ремонт «отличный»). Бот такие
 * не называет никогда: проверка правдоподобия рынка (lib/market/plausible.ts — порог цены и цены за м²), плюс цена за м² не
 * ниже BOT_MIN_PRICE_PER_SQM_TJS и не меньше половины медианы своего сегмента рынка (район × комнаты, lib/market/segments.ts).
 */
import type { OperatorCatalogFacts, OperatorCatalogQuery } from "../ai/operator/types.js";
import { operatorPriceText } from "../ai/operator/phrases.js";
import { findMatchingProperties, PROPERTY_MATCH_POOL, type MatchedProperty } from "./propertyMatch.js";
import { loadMoneyContext, loadUsdRateInfo, toTjs, type MoneyContext } from "./money.js";
import { canonicalDistrict, type CanonicalDistrict } from "./market/districtName.js";
import { isPlausibleSale } from "./market/plausible.js";
import { lookupMarketSegment, marketIndexForBot, type MarketIndex } from "./market/segments.js";
import { CONDITION_TO_REPAIR } from "./market/propertyMarket.js";

/** Цена квартиры за м² ниже этого — опечатка (цена за метр, доллары в поле сомони) или подозрительно дёшево, вслух не называем.
 *  Замер по живому каталогу 25.12.2026 (только чтение; AVAILABLE, не удалённые, квартиры в сомони): самые низкие цены за м²
 *  №236 110, №244 1 260, №216 6 188, дальше №258 7 316, №265 7 500, №127 8 818. Порог 7 000 отсекает первые три без опоры на
 *  медиану сегмента (у №216 запас был 2%) и оставляет остальные; долларовые квартиры начинаются от 840 $ за м² — по курсу
 *  выше порога. Рынок Душанбе 90 дней: медиана ≈ 12 800, нижние 10% ≈ 8 300. Дома и участки порог не задевает. */
export const BOT_MIN_PRICE_PER_SQM_TJS = 7_000;
/** Дешевле половины медианы своего сегмента рынка — подозрительно: такую цену вслух не называем. */
export const BOT_MARKET_FLOOR_SHARE = 0.5;
const CITY = "Душанбе";
/** «Ближе всего» — не дороже названной суммы больше чем на 20% (ревью #653, п.5); дороже — «под эту сумму нет», без объекта. */
export const OPERATOR_NEAREST_OVER_BUDGET = 0.2;
/** Сколько кандидатов смотреть: подозрительные пропускаются, назвать нужно один. */
const CANDIDATES = 12;

type Candidate = Pick<MatchedProperty, "shortId" | "type" | "rooms" | "areaSqm" | "price" | "currency" | "condition" | "district" | "match">;

/** Можно ли назвать цену этого объекта клиенту: не опечатка и не «в 10 раз дешевле рынка». */
export function botCatalogPricePlausible(p: Pick<Candidate, "type" | "rooms" | "areaSqm" | "condition" | "district">, priceTjs: number,
  index: MarketIndex | null): boolean {
  const area = p.areaSqm != null ? Number(p.areaSqm) : NaN;
  const known = Number.isFinite(area) && area > 0;
  const perSqm = known ? priceTjs / area : null;
  if (!isPlausibleSale({ priceTjs, areaSqm: known ? area : null, pricePerSqmTjs: perSqm }, p.type)) return false;
  if (p.type !== "APARTMENT" || perSqm === null) return true;
  if (perSqm < BOT_MIN_PRICE_PER_SQM_TJS) return false;
  if (!index || !p.district?.name || !p.rooms) return true;
  const hit = lookupMarketSegment(index, p.district.name, p.rooms, CONDITION_TO_REPAIR[p.condition ?? ""] ?? null);
  const median = hit?.stat.medianPerSqmTjs;
  return !median || perSqm >= median * BOT_MARKET_FLOOR_SHARE;
}

const RENOVATED = new Set(["GOOD", "EXCELLENT"]);

/** «2-комнатная квартира, Сино» / «хонаи 2-ҳуҷрагӣ, Сино». Район «Рудаки» вслух не называем (SPEC «Тон»). */
export function catalogWhat(p: Pick<Candidate, "type" | "rooms" | "district">): { ru: string; tg: string } {
  const district = p.district?.name && !/р[уӯ]дак/iu.test(p.district.name) ? p.district.name : null;
  const place = (text: string) => district ? `${text}, ${district}` : text;
  const rooms = p.rooms && p.rooms > 0 ? p.rooms : null;
  if (p.type === "HOUSE") {
    return { ru: place(rooms ? `дом, ${rooms} комн.` : "дом"), tg: place(rooms ? `ҳавлӣ, ${rooms} ҳуҷра` : "ҳавлӣ") };
  }
  if (p.type === "APARTMENT" || rooms) {
    return { ru: place(rooms ? `${rooms}-комнатная квартира` : "квартира"), tg: place(rooms ? `хонаи ${rooms}-ҳуҷрагӣ` : "хона") };
  }
  if (p.type === "LAND") return { ru: place("участок"), tg: place("замин") };
  return { ru: place("объект"), tg: place("объект") };
}

function factsOf(status: "match" | "nearest", p: Candidate): OperatorCatalogFacts {
  return { status, id: p.shortId, what: catalogWhat(p), price: operatorPriceText(String(Number(p.price)), p.currency) };
}

/** Точно под запрос: в бюджете, комнат ровно столько, в названном районе, ремонт — как просили. */
function exactFit(p: Candidate, q: OperatorCatalogQuery): boolean {
  if (p.match.overBudget || p.match.outsideDistrict) return false;
  if (q.rooms && p.match.roomsDelta !== 0) return false;
  if (q.renovation === "with" && !RENOVATED.has(p.condition ?? "")) return false;
  if (q.renovation === "without" && RENOVATED.has(p.condition ?? "")) return false;
  return true;
}

/** Сколько районов называть вслух. */
export const OPERATOR_DISTRICTS_MAX = 4;
const DISTRICT_TG: Record<CanonicalDistrict, string> = { "Сино": "Сино", "Исмоили Сомони": "Исмоили Сомонӣ", "Шохмансур": "Шоҳмансур", "Фирдавси": "Фирдавсӣ" };

/**
 * Районы, где есть что показать (25.12.2026): только районы города из справочника. Район Рудаки и посёлки вслух не называем
 * (lib/serviceArea.ts), загородный дом с городским районом в карточке району не засчитываем. Порядок — где вариантов больше.
 */
function districtsOf(list: Candidate[]): OperatorCatalogFacts {
  const count = new Map<CanonicalDistrict, number>();
  for (const p of list) {
    const name = p.match.suburban ? null : canonicalDistrict(p.district?.name);
    if (name) count.set(name, (count.get(name) ?? 0) + 1);
  }
  const names = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ru")).slice(0, OPERATOR_DISTRICTS_MAX).map(([name]) => name);
  return names.length ? { status: "districts", districts: { ru: names, tg: names.map(name => DISTRICT_TG[name]) } } : { status: "none" };
}

/** Меньше стольких объектов — «от и до» звучало бы как разброс рынка: называем только «от». */
export const OPERATOR_PRICES_RANGE_FROM = 3;
const PRICES_WHAT: Record<string, { ru: string; tg: string }> = { APARTMENT: { ru: "квартиры", tg: "хонаҳо" }, HOUSE: { ru: "дома", tg: "ҳавлиҳо" },
  LAND: { ru: "участки", tg: "заминҳо" }, COMMERCIAL: { ru: "коммерческие помещения", tg: "объектҳои тиҷоратӣ" }, HOUSING: { ru: "жильё", tg: "хонаҳо" } };

/**
 * Цены района или города (26.12.2026): самая низкая и самая высокая цена карточек — ровно тех, чью цену бот вправе назвать
 * (в продаже, опубликовано, правдоподобная). Только цены в сомони, как в карточке: пересчёт долларов был бы чужой цифрой. Вид
 * назван — только он; не назван («хонаҳо», «цены в Сино») — жильё, без участков и коммерции. Загородное району не засчитываем.
 */
function pricesOf(list: Candidate[], q: OperatorCatalogQuery): OperatorCatalogFacts {
  const asked = q.districtName ? canonicalDistrict(q.districtName) : null;
  const fit = list.filter(p => {
    const district = p.match.suburban ? null : canonicalDistrict(p.district?.name);
    return p.currency === "TJS" && !!district && (!q.districtName || district === asked) &&
      (q.type ? p.type === q.type : p.type === "APARTMENT" || p.type === "HOUSE") && exactFit(p, q);
  });
  if (!fit.length) return { status: "none" };
  const amounts = fit.map(p => Number(p.price));
  const min = Math.min(...amounts), max = Math.max(...amounts);
  const what = PRICES_WHAT[q.type ?? (fit.every(p => p.type === "APARTMENT") ? "APARTMENT" : "HOUSING")]!;
  const rooms = q.rooms && fit.every(p => p.type === "APARTMENT") ? q.rooms : null;
  const kind = rooms ? { ru: `${rooms}-комнатные квартиры`, tg: `хонаҳои ${rooms}-ҳуҷрагӣ` } : what;
  return { status: "prices", what: asked ? { ru: `${kind.ru} в районе ${asked}`, tg: `дар ноҳияи ${DISTRICT_TG[asked]} ${kind.tg}` }
    : { ru: `${kind.ru} в Душанбе`, tg: `дар Душанбе ${kind.tg}` }, from: operatorPriceText(min, "TJS"),
    to: fit.length >= OPERATOR_PRICES_RANGE_FROM && max > min ? operatorPriceText(max, "TJS") : null };
}

export async function operatorCatalogFacts(q: OperatorCatalogQuery): Promise<OperatorCatalogFacts> {
  const [rate, fallbackMoney, index] = await Promise.all([loadUsdRateInfo().then(info => info.rate), loadMoneyContext(),
    marketIndexForBot(CITY).catch(() => null)]);
  // Доллары клиента — по курсу из Настроек CRM; курса нет — не гадаем: «точно скажет специалист» (ревью #653, п.6).
  // Индекс рынка не успел (холодный старт, сбой): без медианы сегмента подозрительно дешёвую цену не отличить (№216:
  // 6 188 сомони за м² проходит абсолютный порог) — честное «точно скажет специалист», а не риск (ревью #653, пп. 7–8).
  if (!index) return { status: "unavailable" };
  const usd = !!(q.budgetMinUsd || q.budgetMaxUsd);
  if (usd && !rate) return { status: "unavailable" };
  const budgetMinTjs = usd ? (q.budgetMinUsd ? Math.round(q.budgetMinUsd * rate!) : null) : q.budgetMinTjs ?? null;
  const budgetMaxTjs = usd ? (q.budgetMaxUsd ? Math.round(q.budgetMaxUsd * rate!) : null) : q.budgetMaxTjs ?? null;
  const money: MoneyContext = rate ? { usdToTjs: rate, verified: true } : fallbackMoney;
  const priceTjs = (p: Candidate) => toTjs(p.price as never, p.currency, money);
  const plausible = (list: Candidate[]) => list.filter(p => p.price != null && botCatalogPricePlausible(p, priceTjs(p), index));
  const base = { type: q.type ?? null, rooms: q.rooms ?? null, districtName: q.districtName ?? null, placeText: q.placeText ?? null,
    renovation: q.renovation ?? null };
  const named = !!(q.type || q.rooms || q.districtName || q.placeText || budgetMaxTjs || budgetMinTjs || q.renovation);
  const found = plausible(await findMatchingProperties({ ...base, budgetMin: budgetMinTjs, budgetMax: budgetMaxTjs },
    { limit: q.districts || q.prices ? PROPERTY_MATCH_POOL : CANDIDATES }));
  if (q.districts) return districtsOf(found.filter(p => exactFit(p, q) && !p.match.belowBudget));
  if (q.prices) return pricesOf(found, q);
  // Ничего не названо («какая квартира есть?»): есть ли вообще что предложить — без выбора за клиента.
  if (!named) return found.length ? { status: "any" } : { status: "none" };
  const exact = found.find(p => exactFit(p, q));
  if (exact) return factsOf("match", exact);
  const withinCap = (p: Candidate) => !budgetMaxTjs || priceTjs(p) <= budgetMaxTjs * (1 + OPERATOR_NEAREST_OVER_BUDGET);
  // Рядом по допускам политики подбора (чуть дороже, комната ±1): ближайший — первый по баллам подбора, не дороже потолка.
  const near = found.find(p => !p.match.belowBudget && withinCap(p));
  if (near) return factsOf("nearest", near);
  // В бюджет нет ничего: самый дешёвый из подходящих по остальному — «ближе всего» по цене, если он не дороже потолка.
  if (budgetMaxTjs) {
    const cheapest = plausible(await findMatchingProperties({ ...base, sort: "cheap" }, { limit: CANDIDATES }))
      .sort((a, b) => priceTjs(a) - priceTjs(b))[0];
    if (cheapest && withinCap(cheapest)) return factsOf("nearest", cheapest);
    // Есть, но намного дороже названной суммы: честно «под эту сумму нет», объект не называем.
    if (cheapest || found.length) return { status: "none_budget" };
  }
  return { status: "none" };
}
