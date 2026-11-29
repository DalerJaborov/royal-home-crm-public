import type { GeminiGroundedResult } from "../geminiClient.js";

/**
 * ЗАЩИТА ПОИСКА В ИНТЕРНЕТЕ ОТ ЗАЦИКЛИВАНИЯ (29.11.2026). Деньги ограничивает кошелёк (дневной предел и конверт
 * хода), а это — дешёвые стенки поверх: кэш одинаковых вопросов, потолок поисков в час (общий и на сотрудника),
 * стоп-список посторонних тем. Память процесса: потеря при перезапуске безвредна (кэш пуст, счётчик с нуля),
 * дневной предел в базе остаётся. Один ответ помощницы = не больше ОДНОГО поиска (ветка web_reference выходит сразу).
 */
export const GROUNDED_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const GROUNDED_MAX_PER_HOUR = 40;
/** Предел на одного сотрудника поверх общего: один человек не гасит поиск всей компании. */
export const GROUNDED_MAX_PER_HOUR_PER_ACTOR = 10;
const GROUNDED_CACHE_MAX = 200;
const HOUR_MS = 60 * 60 * 1000;

const cache = new Map<string, { at: number; value: GeminiGroundedResult }>();
let searchTimes: number[] = [];
const actorTimes = new Map<string, number[]>();

/** Для тестов. */
export function resetGroundedGuard(): void { cache.clear(); searchTimes = []; actorTimes.clear(); }

/** Один и тот же вопрос с другим регистром, пробелами и знаками — один ключ. */
export function groundedCacheKey(query: string): string {
  return query.toLowerCase().replace(/[^\p{L}\p{N}|]+/gu, " ").trim();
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

/**
 * Слот часа: общий и на сотрудника. null — потолок. release() возвращает слот, если Google не ответил:
 * сбой не должен съедать час поиска у всей компании.
 */
export function groundedTakeHourlySlot(
  actorId = "-", now = Date.now(), limit = GROUNDED_MAX_PER_HOUR, perActor = GROUNDED_MAX_PER_HOUR_PER_ACTOR,
): { release: () => void } | null {
  searchTimes = searchTimes.filter((t) => now - t < HOUR_MS);
  const mine = (actorTimes.get(actorId) ?? []).filter((t) => now - t < HOUR_MS);
  if (searchTimes.length >= limit || mine.length >= perActor) { actorTimes.set(actorId, mine); return null; }
  searchTimes.push(now);
  mine.push(now);
  actorTimes.set(actorId, mine);
  return {
    release: () => {
      const i = searchTimes.indexOf(now);
      if (i >= 0) searchTimes.splice(i, 1);
      const m = actorTimes.get(actorId);
      const j = m ? m.indexOf(now) : -1;
      if (m && j >= 0) m.splice(j, 1);
    },
  };
}

/** Темы, которые поиск не берёт никогда (погода, политика, спорт, товары, крипта): отказ до платного вызова. */
const OFF_LIMITS_RE = /(погод|выбор[ыао]|политик|президент|футбол|матч|чемпионат|биткоин|bitcoin|крипт|iphone|samsung|айфон|ҳаво|сиёсат|интихоб|варзиш)/iu;
export function groundedQueryOffLimits(query: string): boolean { return OFF_LIMITS_RE.test(query); }

export const GROUNDED_HOURLY_LIMIT_REPLY =
  "Поиск в интернете на этот час исчерпан (защита от лишних расходов). Попробуйте через час или спросите руководителя.";
export const GROUNDED_HOURLY_LIMIT_REPLY_TG =
  "Ҷустуҷӯ дар интернет барои ин соат тамом шуд (ҳимоя аз хароҷоти нолозим). Баъд аз як соат кӯшиш кунед.";
export const GROUNDED_DAILY_LIMIT_REPLY =
  "Поиск в интернете на сегодня исчерпан (дневной потолок Google). Попробуйте завтра или спросите руководителя.";
export const GROUNDED_DAILY_LIMIT_REPLY_TG =
  "Ҷустуҷӯ дар интернет барои имрӯз тамом шуд (ҳадди рӯзонаи Google). Фардо кӯшиш кунед.";
