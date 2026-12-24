/**
 * ФОТО И ОРИЕНТИР ОБЪЯВЛЕНИЙ ДЛЯ КАРТОЧКИ КЛИЕНТА (24.12.2026).
 *
 * Фото лежат в сохранённом ответе площадки (MarketListing.raw.images), тот же разбор, что у сверки фото
 * (photoHash.ts listingPhotoUrls). Здесь ничего не скачивается и к Somon/Paydo не обращается никто: отдаются
 * ТОЛЬКО адреса, а картинки браузер агента грузит сам, лениво и без Referer, с хранилищ площадок (как любой
 * посетитель их сайта). Через наш сервер фото не ходят: иначе весь трафик шёл бы с одного адреса, а владелец
 * опасается блокировки (HTTP 200 без Referer проверено 24.12 для обоих хранилищ). Адрес из сырого ответа
 * считается недоверенным: пропускаются только https и только два известных хоста, иначе в карточку клиента
 * попал бы произвольный адрес (слежка за открытием, чужие картинки).
 * Сырой ответ тянется только для объявлений текущей страницы (до десятка), а не для всей выборки.
 */
import { MARKET_LISTING_PHOTOS_MAX, type MarketBuyerListing } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { maskPhonesInText } from "../clientPhone.js";
import { listingPhotoUrls } from "./photoHash.js";

/** Хранилища фото площадок: единственные, откуда карточка клиента показывает картинки. */
export const MARKET_PHOTO_HOSTS: ReadonlySet<string> = new Set(["cdn.paydo.tj", "cdntj.somon.tj"]);

export function isAllowedMarketPhotoUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.username === "" && u.password === "" && MARKET_PHOTO_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** Безопасные адреса фото из сырого ответа площадки (до MARKET_LISTING_PHOTOS_MAX). */
export function safeListingPhotos(source: string, raw: unknown): string[] {
  return listingPhotoUrls(source, raw, MARKET_LISTING_PHOTOS_MAX * 2).filter(isAllowedMarketPhotoUrl).slice(0, MARKET_LISTING_PHOTOS_MAX);
}

export interface ListingMedia {
  photos: string[];
  photoCount: number;
  landmark: string | null;
}

/** Чистая часть: строка каталога → то, что видит карточка. Число фото — по самой большой из цифр (колонка, счётчик площадки, найденные адреса). */
export function listingMediaFrom(row: { source: string; raw: unknown; photoCount: number | null; landmark: string | null }): ListingMedia {
  const photos = safeListingPhotos(row.source, row.raw);
  const imgCount = Number((row.raw as { img_count?: unknown } | null)?.img_count);
  const photoCount = photos.length === 0 ? 0 : Math.max(photos.length, row.photoCount ?? 0, Number.isFinite(imgCount) ? imgCount : 0);
  // Ориентир — свободный текст площадки: номер в нём закрыт для всех (сторож audit:property-text-mask).
  return { photos, photoCount, landmark: row.landmark ? maskPhonesInText(row.landmark.trim()) || null : null };
}

/** Фото и ориентир для страницы объявлений: один запрос по адресам страницы. */
export async function loadListingMedia(sourceUrls: readonly string[]): Promise<Map<string, ListingMedia>> {
  if (sourceUrls.length === 0) return new Map();
  const rows = await prisma.marketListing.findMany({
    where: { sourceUrl: { in: [...sourceUrls] } },
    select: { sourceUrl: true, source: true, raw: true, photoCount: true, landmark: true },
  });
  return new Map(rows.map((r) => [r.sourceUrl, listingMediaFrom(r)]));
}

/** Дополняет объявления фото, числом фото и ориентиром (уже с закрытым номером). */
export function withListingMedia(listings: MarketBuyerListing[], media: ReadonlyMap<string, ListingMedia>): MarketBuyerListing[] {
  return listings.map((l) => {
    const m = media.get(l.sourceUrl);
    return m ? { ...l, photos: m.photos, photoCount: m.photoCount, landmark: m.landmark === null ? null : maskPhonesInText(m.landmark) } : l;
  });
}
