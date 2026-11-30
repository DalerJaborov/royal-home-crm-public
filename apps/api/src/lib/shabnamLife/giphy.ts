import { prisma } from "../../db.js";
import { decryptSecretSafe } from "../../crypto.js";

/**
 * ГИФКИ GIPHY ДЛЯ ШАБНАМ (29.11.2026, решение владельца): запрос по смыслу формулирует она сама, берём первые 5
 * результатов с мягким рейтингом (pg), выбрасываем политику и взрослое по словам запроса и названию гифки.
 * Ключ — только Настройки → giphyApiKey (зашифрован, SECRET_SETTINGS_FIELDS; одна дверь, без запасного чтения
 * окружения: такую переменную пришлось бы вписывать в docker-compose прода, сторож env-reaches-container). Нет ключа —
 * формы «гифка» в её выборе нет вовсе (wake.ts), а не «запрещено» в промпте.
 */

export interface GifCandidate { url: string; title: string }

const SEARCH_URL = "https://api.giphy.com/v1/gifs/search";
const TIMEOUT_MS = 5_000;
/** Политика, вера, война, взрослое, насилие, алкоголь — не ищем и не берём (рус./англ.). */
const GIF_STOP = /polit|president|trump|putin|war\b|army|gun|weapon|blood|kill|sex|nsfw|nude|bikini|drunk|beer|wine|vodka|alcohol|smok|drug|relig|islam|church|pray|политик|президент|войн|оруж|кров|секс|голая|голый|пьян|пиво|водк|вино|курит|наркот|религи|намаз|молитв/iu;

export function gifQueryAllowed(query: string): boolean {
  return query.trim().length >= 2 && query.length <= 60 && !GIF_STOP.test(query);
}

export async function giphyKey(): Promise<string | null> {
  const row = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { giphyApiKey: true } });
  return decryptSecretSafe(row?.giphyApiKey ?? null) || null;
}

/** Разбор ответа GIPHY отдельно от сети — для тестов. */
export function parseGiphy(json: unknown): GifCandidate[] {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return data.slice(0, 5).flatMap((g) => {
    const item = g as { title?: unknown; rating?: unknown; images?: { original?: { mp4?: unknown; url?: unknown } } };
    const url = typeof item.images?.original?.mp4 === "string" ? item.images.original.mp4 : typeof item.images?.original?.url === "string" ? item.images.original.url : "";
    const title = typeof item.title === "string" ? item.title : "";
    const rating = typeof item.rating === "string" ? item.rating : "";
    if (!url.startsWith("https://") || GIF_STOP.test(title) || !["g", "pg", "", "r"].includes(rating)) return [];
    return [{ url, title }];
  });
}

export async function searchGifs(query: string, key: string): Promise<GifCandidate[]> {
  return (await searchGifsOutcome(query, key)).gifs;
}

/**
 * То же, но с причиной пустого ответа: «unavailable» — GIPHY не ответил (лимит 429, сбой, таймаут), а не «ничего не
 * нашлось» (ревью 30.11.2026: человек слышал «не нашлось», когда упёрлись в лимит).
 */
export async function searchGifsOutcome(query: string, key: string): Promise<{ gifs: GifCandidate[]; unavailable: boolean }> {
  if (!gifQueryAllowed(query)) return { gifs: [], unavailable: false };
  const params = new URLSearchParams({ api_key: key, q: query, limit: "5", rating: "pg", lang: "ru" });
  const res = await fetch(`${SEARCH_URL}?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  if (!res?.ok) return { gifs: [], unavailable: true };
  return { gifs: parseGiphy(await res.json().catch(() => null)), unavailable: false };
}
