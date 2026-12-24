/**
 * ФИЛЬТР «ТОЛЬКО СОБСТВЕННИКИ» ДЛЯ ПОДБОРА ПОКУПАТЕЛЮ (14.11.2026).
 *
 * Правило живёт в packages/shared (isMarketRealtorListing, MARKET_REALTOR_MIN_LISTINGS), здесь только данные:
 * ключи продавцов, у которых MARKET_REALTOR_MIN_LISTINGS и больше активных объявлений продажи. Это ОДИН запрос
 * с group by по (площадка, продавец) и having, без N+1; в памяти остаются только такие продавцы (на замере 14.11
 * около тысячи ключей на весь каталог). Подбор в карточке клиента (buyerMatch.ts), пуш агенту (buyerAlerts.ts) и
 * инструмент помощницы зовут эту одну функцию. Рубильник: Настройки, Подбор, «Только собственники в подборе»,
 * по умолчанию ВКЛЮЧЁН (решение владельца).
 */
import { MARKET_REALTOR_MIN_LISTINGS, marketSellerKey } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { marketCatalogWhere } from "./somonRubrics.js";

export async function loadRealtorSellerKeys(): Promise<Set<string>> {
  const groups = await prisma.marketListing.groupBy({
    by: ["source", "sellerId"],
    where: { isActive: true, dealType: "SALE", sellerId: { not: null }, AND: [marketCatalogWhere()] },
    _count: { _all: true },
    having: { id: { _count: { gte: MARKET_REALTOR_MIN_LISTINGS } } },
  });
  return new Set(groups.flatMap((g) => (g.sellerId ? [marketSellerKey(g.source, g.sellerId)] : [])));
}

/** Набор риелторов меняется медленно (число объявлений продавца), а запрос группирует весь каталог: на карточке клиента держим минуту. */
const REALTOR_KEYS_TTL_MS = 60_000;
let realtorKeysCache: { at: number; keys: Set<string> } | null = null;

export async function loadRealtorSellerKeysCached(now = Date.now()): Promise<ReadonlySet<string>> {
  // В тестах кэша нет: файлы создают объявления и сразу спрашивают.
  if (process.env.NODE_ENV === "test") return loadRealtorSellerKeys();
  if (realtorKeysCache && now - realtorKeysCache.at < REALTOR_KEYS_TTL_MS) return realtorKeysCache.keys;
  const keys = await loadRealtorSellerKeys();
  realtorKeysCache = { at: now, keys };
  return keys;
}

/** Включён ли фильтр. Нет строки настроек или поля: по умолчанию ВКЛЮЧЁН. */
export async function ownersOnlyEnabled(): Promise<boolean> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { marketOwnersOnly: true } });
  return s?.marketOwnersOnly ?? true;
}

/** Фильтр для подбора: null — выключен (показываются все). */
export async function loadOwnersFilter(): Promise<ReadonlySet<string> | null> {
  return (await ownersOnlyEnabled()) ? loadRealtorSellerKeys() : null;
}
