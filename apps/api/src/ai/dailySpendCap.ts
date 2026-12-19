import { dushanbeDayKey } from "@royal-home/shared";
import { prisma } from "../db.js";
import { dushanbeStartOfToday } from "../lib/dushanbeTime.js";
import { logSystemError } from "../lib/systemError.js";

/**
 * ДНЕВНОЙ ПРЕДЕЛ РАСХОДОВ НА ИИ — ОДНО ПРАВИЛО, ОДНО МЕСТО (19.12.2026).
 *
 * У Google нет дневного предела трат в деньгах: в AI Studio есть только МЕСЯЧНЫЙ
 * Spend cap. Один плохой день (зациклившаяся фоновая задача, всплеск разборов)
 * может съесть весь месячный бюджет, и тогда Google глушит ВСЕ вызовы разом —
 * включая ответы клиентам (так уже было 19.12 с отказом карты: 403 на всё).
 * Единственная защита «по дням» — здесь, в самой CRM.
 *
 * Поле `Settings.aiDailyCostCapUsd` существовало с 02.09.2026, но читал его
 * только разбор кейсов «Инсайты от ИИ» (lib/insightJudge.ts), и задать его можно
 * было лишь SQL-ом. Теперь его читает эта общая функция, а применяет единая
 * точка текстового вызова `callAiText` (ai/client.ts) — ко всем вызовам, КРОМЕ:
 *  - управляемых операций клиентского агента (`providerOperation`): у них свой
 *    дневной бюджет (ai/providerBudget.ts, AiProviderDailyBudget), второй здесь
 *    не нужен и опасен;
 *  - вызовов с пометкой `customerCritical` — живой ответ клиенту и приём его
 *    заявки. Сторож `apps/api/tests/ai-daily-spend-cap-exempt-callers.test.ts`
 *    держит список таких вызовов закрытым в обе стороны.
 *
 * Расход за день — сумма по журналу `AiLog` с начала суток по Душанбе:
 * у управляемых вызовов основная цифра в `settledUsd` (Decimal 18,9), у
 * остальных — в `costUsd` (Decimal 12,6; управляемые дублируют туда сумму
 * лишь когда она помещается). То есть `SUM(COALESCE("settledUsd","costUsd"))` —
 * двумя агрегатами без сырого SQL, чтобы строка не посчиталась дважды.
 *
 * Пусто, 0 или отрицательное значение — предела нет. Ошибка чтения базы —
 * предела нет (не блокируем работу из-за сбоя самой проверки), об этом одна
 * запись в «Здоровье системы» в сутки.
 */

export interface AiDailySpendCapState {
  /** Предел в долларах; null — предел не задан. */
  capUsd: number | null;
  /** Потрачено за сегодня по Душанбе, долларов (0, если предела нет — не считали). */
  spentUsd: number;
  /** Потрачено не меньше предела. */
  reached: boolean;
  /** День по Душанбе, к которому относится ответ (YYYY-MM-DD). */
  dayKey: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Пусто, не число, 0 и меньше — «без предела» (так же объясняет экран Настроек). */
export function normalizeAiDailyCap(value: unknown): number | null {
  const n = typeof value === "number" ? value : value == null ? NaN : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Сколько потрачено на ИИ с начала суток по Душанбе, по журналу AiLog. */
export async function readAiSpendTodayUsd(now: Date = new Date()): Promise<number> {
  const since = dushanbeStartOfToday(now);
  const [managed, legacy] = await Promise.all([
    prisma.aiLog.aggregate({ where: { createdAt: { gte: since }, settledUsd: { not: null } }, _sum: { settledUsd: true } }),
    prisma.aiLog.aggregate({ where: { createdAt: { gte: since }, settledUsd: null }, _sum: { costUsd: true } }),
  ]);
  return Number(managed._sum?.settledUsd ?? 0) + Number(legacy._sum?.costUsd ?? 0);
}

/** Свежая проверка предела (без кэша). Никогда не бросает. */
export async function checkAiDailySpendCap(now: Date = new Date()): Promise<AiDailySpendCapState> {
  const dayKey = dushanbeDayKey(now);
  try {
    const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { aiDailyCostCapUsd: true } });
    const capUsd = normalizeAiDailyCap(settings?.aiDailyCostCapUsd);
    if (capUsd === null) return { capUsd: null, spentUsd: 0, reached: false, dayKey };
    const spentUsd = await readAiSpendTodayUsd(now);
    return { capUsd, spentUsd, reached: spentUsd >= capUsd, dayKey };
  } catch (err) {
    void logSystemError(
      "ai",
      `Дневной предел расходов на ИИ не удалось проверить (${err instanceof Error ? err.message : String(err)}). ` +
        `Пока проверка не работает, ИИ работает без дневного предела.`,
      { dedupKey: `ai-daily-cap-check-failed:${dayKey}`, dedupWindowMs: DAY_MS },
    );
    return { capUsd: null, spentUsd: 0, reached: false, dayKey };
  }
}

/**
 * Кэш для горячего пути callAiText: без него каждый вызов ИИ добавлял бы три
 * запроса к базе. Минута — компромисс: перерасход за минуту копеечный, а поднятый
 * в Настройках предел снимает паузу не позже чем через минуту (у фонового
 * процесса worker своя память, поэтому сбрасывать кэш из роута настроек
 * бесполезно — ждём срока). Смена суток по Душанбе сбрасывает кэш сразу.
 */
export const AI_DAILY_CAP_CACHE_MS = 60_000;
let cached: { at: number; state: AiDailySpendCapState } | null = null;
let inflight: Promise<AiDailySpendCapState> | null = null;
let loggedDayKey: string | null = null;

async function cachedAiDailySpendCap(nowMs: number): Promise<AiDailySpendCapState> {
  const dayKey = dushanbeDayKey(nowMs);
  if (cached && cached.state.dayKey === dayKey && nowMs - cached.at < AI_DAILY_CAP_CACHE_MS) return cached.state;
  if (!inflight) {
    const pending = checkAiDailySpendCap(new Date(nowMs)).then((state) => {
      cached = { at: nowMs, state };
      return state;
    });
    inflight = pending;
    void pending.finally(() => {
      if (inflight === pending) inflight = null;
    });
  }
  return inflight;
}

/**
 * Решение для callAiText: true — предел исчерпан, вызов не делаем (вызывающий код
 * получает null, как при отказе поставщика). Первая блокировка за сутки пишет одну
 * запись в «Здоровье системы»; остальные — молча. Никогда не бросает.
 */
export async function aiDailySpendCapBlocks(endpoint: string, nowMs: number = Date.now()): Promise<boolean> {
  let state: AiDailySpendCapState;
  try {
    state = await cachedAiDailySpendCap(nowMs);
  } catch {
    return false;
  }
  if (!state.reached || state.capUsd === null) return false;
  if (loggedDayKey !== state.dayKey) {
    loggedDayKey = state.dayKey;
    void logSystemError(
      "ai",
      `Дневной предел расходов на ИИ исчерпан: сегодня потрачено $${state.spentUsd.toFixed(2)} при пределе ` +
        `$${state.capUsd.toFixed(2)}. До полуночи по Душанбе фоновые разборы ИИ на паузе (первым остановлен ` +
        `«${endpoint}»); ответы бота клиентам и приём заявок идут как обычно. ` +
        `Предел меняется в Настройках: Деньги, «Расходы на ИИ».`,
      { dedupKey: `ai-daily-cap:${state.dayKey}`, dedupWindowMs: DAY_MS },
    );
  }
  return true;
}

/** Только для тестов: сбросить кэш и отметку «уже записали сегодня». */
export function resetAiDailySpendCapCacheForTests(): void {
  cached = null;
  inflight = null;
  loggedDayKey = null;
}
