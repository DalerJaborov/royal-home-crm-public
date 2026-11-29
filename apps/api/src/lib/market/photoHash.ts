import path from "node:path";
import { promises as fs } from "node:fs";
import sharp from "sharp";
import { prisma } from "../../db.js";
import { uploadsDir } from "../../upload.js";

/**
 * ОТПЕЧАТОК ФОТО ДЛЯ «НАШ ОБЪЕКТ ВИСИТ НА SOMON/PAYDO» (владелец 28.11.2026: «чтобы много было точных
 * совпадений, а не куча ненужных»).
 *
 * Собственник, выставляя квартиру сам, почти всегда берёт те же фото, что дал нам: площадка их пережимает и
 * обрезает, но разностный отпечаток (dHash: картинка 9×8 в серых тонах, бит = «соседний пиксель правее
 * светлее») от этого почти не меняется. Похожая квартира в том же доме с другими фото отпечатком не совпадёт —
 * это и есть опознавательный признак, которого не дают район, комнаты и площадь.
 *
 * Фото не храним: только адрес и 16 hex-символов (ImageHashCache). Скачивание — с тайм-аутом и пределом размера;
 * неудача тоже кэшируется (hash = ""), чтобы битая ссылка не скачивалась на каждом прогоне.
 */

/** Сколько бит из 64 могут разойтись у одного и того же снимка после пережатия площадкой. */
export const PHOTO_HASH_MAX_DISTANCE = 6;
/** Сколько фото объявления сравниваем (первые обычно и есть те, что дал собственник). */
export const LISTING_PHOTOS_TO_CHECK = 3;
/** Сколько наших фото объекта берём в сравнение. */
export const OWN_PHOTOS_TO_CHECK = 6;
const FETCH_TIMEOUT_MS = 8_000;
/** Пауза между скачиваниями фото площадок: не нагружать чужой сайт пачкой запросов. */
export const PHOTO_FETCH_PAUSE_MS = 1_500;
/** Отдельная подпись запросов сверки фото — не та, что у краулера каталога (lib/market/paydoClient.ts). */
const PHOTO_USER_AGENT = "Mozilla/5.0 (compatible; RoyalHomePhotoCheck/1.0; +https://royalhome.tj)";
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
/** Неудачу пробуем снова через неделю (площадка могла починить ссылку). */
const FAILED_RETRY_MS = 7 * 86_400_000;

/** dHash 64 бита → 16 hex. Почти однотонная картинка (заглушка «нет фото») отпечатка не даёт: null. */
export async function dHashOf(image: Buffer): Promise<string | null> {
  const { data } = await sharp(image).rotate().greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  let min = 255;
  let max = 0;
  for (const v of data) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (max - min < 12) return null;
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits = (bits << 1n) | (data[y * 9 + x]! > data[y * 9 + x + 1]! ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export function hammingHex(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** Есть ли среди отпечатков объявления хоть один, совпавший с нашим. */
export function photosMatch(own: readonly string[], listing: readonly string[]): boolean {
  return listing.some((l) => own.some((o) => hammingHex(o, l) <= PHOTO_HASH_MAX_DISTANCE));
}

const SOURCE_HOSTS: Record<string, string> = { somon: "https://somon.tj", paydo: "https://paydo.tj" };

/** Адреса фото объявления из сохранённого ответа площадки (raw.images), первые N, абсолютными. */
export function listingPhotoUrls(source: string, raw: unknown, limit = LISTING_PHOTOS_TO_CHECK): string[] {
  const images = (raw as { images?: unknown } | null)?.images;
  if (!Array.isArray(images)) return [];
  const host = SOURCE_HOSTS[source.toLowerCase()] ?? "";
  const out: string[] = [];
  for (const item of images) {
    const u = typeof item === "string" ? item : typeof (item as { url?: unknown })?.url === "string" ? (item as { url: string }).url : null;
    if (!u) continue;
    const abs = u.startsWith("//") ? `https:${u}` : u.startsWith("/") && host ? `${host}${u}` : u;
    if (/^https:\/\//.test(abs)) out.push(abs);
    if (out.length >= limit) break;
  }
  return out;
}

export async function fetchImage(url: string): Promise<Buffer | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": PHOTO_USER_AGENT } });
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > MAX_IMAGE_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > MAX_IMAGE_BYTES ? null : buf;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface PhotoHashBudget {
  /** Сколько ещё можно скачать за этот прогон (защита сети и площадки, а не лимит людям). */
  downloadsLeft: number;
  /** Пауза перед скачиванием, мс (тесты ставят 0). */
  pauseMs?: number;
}

/**
 * Отпечаток по ключу (адрес площадки или «own:<имя файла>») через кэш. Нет в кэше — скачать/прочитать,
 * посчитать, записать. Бюджет кончился — null, следующий прогон досчитает.
 */
async function cachedHash(key: string, load: () => Promise<Buffer | null>, budget: PhotoHashBudget, now: Date): Promise<string | null> {
  const hit = await prisma.imageHashCache.findUnique({ where: { key } });
  if (hit && (hit.hash || now.getTime() - hit.createdAt.getTime() < FAILED_RETRY_MS)) return hit.hash || null;
  if (budget.downloadsLeft <= 0) return null;
  budget.downloadsLeft--;
  const buf = await load();
  const hash = buf ? await dHashOf(buf).catch(() => null) : null;
  await prisma.imageHashCache.upsert({
    where: { key },
    create: { key, hash: hash ?? "" },
    update: { hash: hash ?? "", createdAt: now },
  });
  return hash;
}

export async function listingPhotoHashes(source: string, raw: unknown, budget: PhotoHashBudget, now = new Date()): Promise<string[]> {
  const out: string[] = [];
  for (const url of listingPhotoUrls(source, raw)) {
    const h = await cachedHash(url, async () => {
      if (budget.pauseMs !== 0) await new Promise((r) => setTimeout(r, budget.pauseMs ?? PHOTO_FETCH_PAUSE_MS));
      return fetchImage(url);
    }, budget, now);
    if (h) out.push(h);
  }
  return out;
}

/** Наши фото лежат на диске (uploadsDir/<имя файла из url>) — читаем оттуда, сеть не нужна. */
export async function ownPhotoHashes(urls: readonly string[], budget: PhotoHashBudget, now = new Date()): Promise<string[]> {
  const out: string[] = [];
  for (const url of urls.slice(0, OWN_PHOTOS_TO_CHECK)) {
    const file = path.basename(url);
    const h = await cachedHash(`own:${file}`, () => fs.readFile(path.join(uploadsDir, file)).catch(() => null), budget, now);
    if (h) out.push(h);
  }
  return out;
}
