import type { GeminiGroundedResult } from "../geminiClient.js";

/**
 * ЗАЩИТА ПОИСКА В ИНТЕРНЕТЕ ОТ ЗАЦИКЛИВАНИЯ (29.11.2026). Деньги ограничивает кошелёк (дневной предел и конверт
 * хода), а это — две дешёвые стенки поверх: кэш одинаковых вопросов и потолок поисков в час. Память процесса:
 * потеря при перезапуске безвредна (кэш просто пустой, счётчик с нуля), дневной предел в базе остаётся.
 * Один ответ помощницы = не больше ОДНОГО поиска (ветка web_reference выходит сразу после поиска).
 */
export const GROUNDED_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const GROUNDED_MAX_PER_HOUR = 12;
const GROUNDED_CACHE_MAX = 200;
const HOUR_MS = 60 * 60 * 1000;

const cache = new Map<string, { at: number; value: GeminiGroundedResult }>();
let searchTimes: number[] = [];

/** Для тестов. */
export function resetGroundedGuard(): void { cache.clear(); searchTimes = []; }

/** Один и тот же вопрос с другим регистром, пробелами и знаками — один ключ. */
export function groundedCacheKey(query: string): string {
  return query.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 300);
}

export function groundedCacheGet(query: string, now = Date.now()): GeminiGroundedResult | null {
  const key = groundedCacheKey(query);
  const hit = cache.get(key);
  if (!hit) return null;
  if (now - hit.at >= GROUNDED_CACHE_TTL_MS) { cache.delete(key); return null; }
  return hit.value;
}

/** Кэшируем только ответы с источниками: ответ «без обращения к поиску» повторять незачем. */
export function groundedCachePut(query: string, value: GeminiGroundedResult, now = Date.now()): void {
  if (value.sources.length === 0) return;
  const key = groundedCacheKey(query);
  if (!key) return;
  if (cache.size >= GROUNDED_CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at: now, value });
}

/** true — поиск разрешён и засчитан; false — потолок часа. */
export function groundedTakeHourlySlot(now = Date.now(), limit = GROUNDED_MAX_PER_HOUR): boolean {
  searchTimes = searchTimes.filter((t) => now - t < HOUR_MS);
  if (searchTimes.length >= limit) return false;
  searchTimes.push(now);
  return true;
}

export const GROUNDED_HOURLY_LIMIT_REPLY =
  "Поиск в интернете на этот час исчерпан (защита от лишних расходов). Попробуйте через час или спросите руководителя.";
