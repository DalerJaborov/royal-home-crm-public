import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../db.js";
import { dushanbeDayKey } from "@royal-home/shared";
import { logSystemError } from "../../lib/systemError.js";

/**
 * СКВОЗНОЙ СЧЁТЧИК ПОИСКОВЫХ ЗАПРОСОВ GOOGLE (29.11.2026). Первоисточник цен — ai.google.dev/gemini-api/docs/pricing:
 * 5 000 запросов в месяц на проект бесплатно (общие для всех моделей Gemini 3+), дальше 14 $ за 1 000; потолок Google —
 * 1 500 запросов в сутки на проект. Считаем уникальные запросы, которые вернул Google (groundingMetadata.webSearchQueries),
 * в AgentAiActionCounter (без миграции): день = "ГГГГ-ММ-ДД" по Душанбе, месяц = "ГГГГ-ММ". Месяц Google считает по
 * своему календарю — это ОЦЕНКА, поэтому тревога заранее (4 000). Деньги за сверх бесплатного уже входят в дневной предел кошелька.
 */
export const GROUNDED_MONTH_FREE_QUERIES = 5000;
export const GROUNDED_MONTH_WARN_AT = 4000;
/** Потолок Google 1 500 в сутки; останавливаемся с запасом. */
export const GROUNDED_DAY_QUERY_STOP = 1400;

const AGENT = "assistant-grounded-search";
const ACTION = "google-search-queries";

async function bump(day: string, amount: number): Promise<number> {
  const rows = await prisma.$queryRaw<{ count: number }[]>(Prisma.sql`
    INSERT INTO "AgentAiActionCounter" ("id", "agentId", "action", "day", "count", "createdAt", "updatedAt")
    VALUES (gen_random_uuid()::text, ${AGENT}, ${ACTION}, ${day}, ${amount}, now(), now())
    ON CONFLICT ("agentId", "action", "day") DO UPDATE
    SET "count" = "AgentAiActionCounter"."count" + EXCLUDED."count", "updatedAt" = now()
    RETURNING "count"`);
  return rows[0]?.count ?? 0;
}

/** Записать выполненные запросы; один раз за месяц — тревога на 4 000 и на 5 000. Не бросает. */
export async function noteGroundedQueries(queries: number, now = Date.now()): Promise<void> {
  if (!Number.isSafeInteger(queries) || queries <= 0) return;
  try {
    const day = dushanbeDayKey(now);
    await bump(day, queries);
    const after = await bump(day.slice(0, 7), queries);
    const before = after - queries;
    for (const [limit, text] of [
      [GROUNDED_MONTH_WARN_AT, `Поиск Google: за месяц уже ${after} запросов из 5 000 бесплатных. Дальше 14 $ за 1 000 (входит в дневной предел расходов помощницы).`],
      [GROUNDED_MONTH_FREE_QUERIES, `Поиск Google: бесплатные 5 000 запросов в месяц кончились (${after}). Дальше платно, 14 $ за 1 000.`],
    ] as const) {
      if (before < limit && after >= limit) void logSystemError("ai", text);
    }
  } catch (err) {
    void logSystemError("ai", `Счётчик поисковых запросов Google не записан: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** true — суточный потолок Google почти выбран, поиск не запускаем. При сбое базы не блокируем (дневной денежный предел остаётся). */
export async function groundedDayQuotaReached(now = Date.now()): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<{ count: number }[]>(Prisma.sql`
      SELECT "count" FROM "AgentAiActionCounter" WHERE "agentId" = ${AGENT} AND "action" = ${ACTION} AND "day" = ${dushanbeDayKey(now)}`);
    return (rows[0]?.count ?? 0) >= GROUNDED_DAY_QUERY_STOP;
  } catch {
    return false;
  }
}
