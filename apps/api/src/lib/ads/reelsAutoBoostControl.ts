import {
  REELS_AUTOBOOST_CTA_TYPES,
  REELS_AUTOBOOST_DEFAULTS,
  type ReelsAutoBoostCtaType,
  type ReelsAutoBoostSettings,
} from "@royal-home/shared";
import { prisma } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";

/**
 * АВТОПРОДВИЖЕНИЕ РОЛИКОВ: настройки, итог последнего прохода и общий замок (25.12.2026).
 *
 * Включение, пробный режим и группа лежат в Settings (как были), потолки трат и итог
 * прохода — в своей строке ReelAutoBoostControl.
 */

const CONTROL_ID = "singleton";

export async function loadReelsAutoBoostSettings(): Promise<ReelsAutoBoostSettings> {
  const [s, c] = await Promise.all([
    prisma.settings.findUnique({
      where: { id: "singleton" },
      select: {
        reelsAutoBoostEnabled: true,
        reelsAutoBoostDryRun: true,
        reelsAutoBoostAdSetId: true,
        reelsAutoBoostMaxActive: true,
        reelsAutoBoostMaxAgeDays: true,
        reelsAutoBoostStopLossSpendUsd: true,
        reelsAutoBoostCtaType: true,
      },
    }),
    loadControl(),
  ]);
  const cta = (REELS_AUTOBOOST_CTA_TYPES as readonly string[]).includes(s?.reelsAutoBoostCtaType ?? "")
    ? (s!.reelsAutoBoostCtaType as ReelsAutoBoostCtaType)
    : REELS_AUTOBOOST_DEFAULTS.ctaType;
  return {
    enabled: s?.reelsAutoBoostEnabled ?? REELS_AUTOBOOST_DEFAULTS.enabled,
    dryRun: s?.reelsAutoBoostDryRun ?? REELS_AUTOBOOST_DEFAULTS.dryRun,
    adSetId: s?.reelsAutoBoostAdSetId?.trim() || null,
    maxActive: s?.reelsAutoBoostMaxActive ?? REELS_AUTOBOOST_DEFAULTS.maxActive,
    maxAgeDays: s?.reelsAutoBoostMaxAgeDays ?? REELS_AUTOBOOST_DEFAULTS.maxAgeDays,
    stopLossSpendUsd: s ? Number(s.reelsAutoBoostStopLossSpendUsd) : REELS_AUTOBOOST_DEFAULTS.stopLossSpendUsd,
    ctaType: cta,
    dailyCapUsd: c ? Number(c.dailyCapUsd) : REELS_AUTOBOOST_DEFAULTS.dailyCapUsd,
    monthlyCapUsd: c ? Number(c.monthlyCapUsd) : REELS_AUTOBOOST_DEFAULTS.monthlyCapUsd,
    maxNewPerRun: c?.maxNewPerRun ?? REELS_AUTOBOOST_DEFAULTS.maxNewPerRun,
    maxCostPerConversationUsd: c ? Number(c.maxCostPerConversationUsd) : REELS_AUTOBOOST_DEFAULTS.maxCostPerConversationUsd,
  };
}

/** Боевой режим: только в нём CRM имеет право держать объявления включёнными. */
export const isLiveMode = (s: Pick<ReelsAutoBoostSettings, "enabled" | "dryRun">): boolean => s.enabled && !s.dryRun;

export function loadControl() {
  return prisma.reelAutoBoostControl.findUnique({ where: { id: CONTROL_ID } });
}

export async function saveControl(data: Omit<Prisma.ReelAutoBoostControlUncheckedUpdateInput, "id">): Promise<void> {
  await prisma.reelAutoBoostControl.upsert({
    where: { id: CONTROL_ID },
    create: { id: CONTROL_ID, ...(data as Prisma.ReelAutoBoostControlUncheckedCreateInput) },
    update: data,
  });
}

/**
 * Человек ждёт ответа не дольше `ms`: не успели — отдаём `late`, а начатая работа доводится до конца в фоне.
 * `work` обязан сам ловить свои ошибки: после ответа их уже некому показать.
 */
export async function answerWithin<T>(work: Promise<T>, ms: number, late: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const silence = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
  });
  try {
    return await Promise.race([work, silence]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ключ advisory-замка (произвольная константа проекта, рядом с ADS_SYNC_LOCK_ID). */
export const REELS_AUTOBOOST_LOCK_ID = 7_310_030_309;
/**
 * Проход сам прекращает новые шаги через TICK_BUDGET_MS, а замок живёт заметно дольше: последний
 * начатый шаг (несколько вызовов Meta с повторами) обязан закончиться ещё под замком.
 */
export const TICK_BUDGET_MS = 8 * 60_000;
const LOCK_TX_MS = 16 * 60_000;
const LOCK_POLL_MS = 300;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * ОДИН ПРОХОД ЗА РАЗ, И МЕЖДУ ПРОЦЕССАМИ: кнопка «Проверить сейчас» живёт в api, плановый проход — в
 * worker, флаг в памяти их не разводил. Под замком идёт всё, что меняет рекламу в Meta: проход,
 * остановка из настроек, пауза перед «удалить навсегда». Замок транзакционный (тот же приём, что в
 * syncMetaAds.ts): снимается сам и при падении процесса. Не взяли за `waitMs` — null.
 */
export async function withReelAdsLock<T>(fn: () => Promise<T>, waitMs = 0): Promise<{ value: T } | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const got = await prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(${REELS_AUTOBOOST_LOCK_ID}::bigint) AS locked`;
        if (!rows[0]?.locked) return null;
        return { value: await fn() };
      },
      { timeout: LOCK_TX_MS, maxWait: 15_000 }
    );
    if (got) return got;
    if (Date.now() >= deadline) return null;
    await sleep(LOCK_POLL_MS);
  }
}
