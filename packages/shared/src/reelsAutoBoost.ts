import { z } from "zod";

/**
 * АВТОПРОДВИЖЕНИЕ РОЛИКОВ (Reels объектов → одна постоянная кампания Meta).
 *
 * Здесь только то, что нужно и серверу, и сайту: допустимые кнопки, границы
 * настроек и схема их правки. Само решение «создать / поставить на паузу» живёт
 * на сервере (apps/api/src/lib/ads/reelsAutoBoostDecide.ts).
 *
 * Выключено по умолчанию, и пробный режим включён по умолчанию (в Meta не уходит
 * ничего): реклама тратит деньги, поэтому включение — два осознанных шага.
 */

/**
 * Кнопка объявления. Значения — наши; в вызов Meta они превращаются в
 * apps/api/src/lib/ads/reelsAutoBoostMeta.ts (ctaFor):
 *  - WHATSAPP_MESSAGE  → call_to_action {type: WHATSAPP_MESSAGE, value: {app_destination: WHATSAPP}};
 *  - INSTAGRAM_DIRECT  → {type: MESSAGE_PAGE, value: {app_destination: INSTAGRAM_DIRECT}};
 *  - MESSENGER         → {type: MESSAGE_PAGE, value: {app_destination: MESSENGER}}.
 * Источники: https://developers.facebook.com/documentation/ads-commerce/instagram/ads-api/guides/use-posts-as-ads
 * (INSTAGRAM_DIRECT/MESSENGER) и
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/ad-creative/messaging-ads/click-to-whatsapp
 * (WHATSAPP_MESSAGE).
 */
export const REELS_AUTOBOOST_CTA_TYPES = ["WHATSAPP_MESSAGE", "INSTAGRAM_DIRECT", "MESSENGER"] as const;
export type ReelsAutoBoostCtaType = (typeof REELS_AUTOBOOST_CTA_TYPES)[number];

export const REELS_AUTOBOOST_DEFAULTS = {
  enabled: false,
  dryRun: true,
  adSetId: null as string | null,
  maxActive: 30,
  maxAgeDays: 10,
  stopLossSpendUsd: 4,
  ctaType: "WHATSAPP_MESSAGE" as ReelsAutoBoostCtaType,
  /** Потолок трат на всё автопродвижение, доллары (25.12.2026). */
  dailyCapUsd: 10,
  monthlyCapUsd: 100,
  /** Сколько объявлений включается за один проход. */
  maxNewPerRun: 2,
  /** Одна начатая переписка дороже этого: пауза. */
  maxCostPerConversationUsd: 4,
} as const;

/** Настройки денег, которые лежат в ReelAutoBoostControl, а не в Settings. */
export const REELS_AUTOBOOST_MONEY_LIMITS = [
  "dailyCapUsd",
  "monthlyCapUsd",
  "maxNewPerRun",
  "maxCostPerConversationUsd",
] as const satisfies ReadonlyArray<keyof ReelsAutoBoostSettings>;

/**
 * Meta за один день может потратить до 75 % сверх дневного бюджета. Бюджет группы больше этой доли
 * потолка (1 / 1,75) значит, что за день потолок может быть превышен: экран предупреждает.
 */
export const REELS_AUTOBOOST_BUDGET_SAFE_SHARE = 0.57;

/** Код отказа «удалить навсегда»: реклама ролика ещё идёт, директор может подтвердить, что остановил её сам. */
export const REEL_AD_LIVE_CODE = "REEL_AD_LIVE";
/** Код отказа «удалить навсегда»: идёт проверка рекламы, надо подождать минуту. */
export const REEL_AD_BUSY_CODE = "REEL_AD_BUSY";

export const REELS_AUTOBOOST_STATUSES = ["PLANNED", "ACTIVE", "PAUSED", "FAILED", "SKIPPED"] as const;
export type ReelsAutoBoostStatus = (typeof REELS_AUTOBOOST_STATUSES)[number];

/** Номер группы объявлений из Ads Manager — только цифры (допускаем пробелы по краям). */
const adSetIdSchema = z
  .string()
  .trim()
  .regex(/^\d{5,25}$/, "Номер группы объявлений — только цифры, как в Ads Manager");

/** Правка настроек: любое подмножество полей; adSetId = null или "" очищает. */
export const reelsAutoBoostSettingsPatchSchema = z
  .object({
    enabled: z.boolean(),
    dryRun: z.boolean(),
    adSetId: z.union([adSetIdSchema, z.literal(""), z.null()]).transform((v) => (v === "" ? null : v)),
    maxActive: z.number().int().min(1).max(200),
    maxAgeDays: z.number().int().min(1).max(60),
    stopLossSpendUsd: z.number().min(0).max(1000),
    ctaType: z.enum(REELS_AUTOBOOST_CTA_TYPES),
    // Нуля («без потолка») нет намеренно: потолок трат выключить нельзя, только поменять.
    dailyCapUsd: z.number().min(1).max(1000),
    monthlyCapUsd: z.number().min(1).max(30_000),
    maxNewPerRun: z.number().int().min(1).max(20),
    maxCostPerConversationUsd: z.number().min(0.5).max(1000),
  })
  .partial()
  .strict();
export type ReelsAutoBoostSettingsPatch = z.infer<typeof reelsAutoBoostSettingsPatchSchema>;

/** Настройки целиком — как их видит сайт. */
export interface ReelsAutoBoostSettings {
  enabled: boolean;
  dryRun: boolean;
  adSetId: string | null;
  maxActive: number;
  maxAgeDays: number;
  stopLossSpendUsd: number;
  ctaType: ReelsAutoBoostCtaType;
  dailyCapUsd: number;
  monthlyCapUsd: number;
  maxNewPerRun: number;
  maxCostPerConversationUsd: number;
}

/**
 * Ослабляет ли правка защиту денег. Такую правку вносит только директор, в любом режиме (иначе её внесли бы
 * в пробном режиме, а боевой включили бы уже с ней). Усилить может каждый, кто ведёт рекламу.
 */
export function weakensReelsAutoBoostGuard(current: ReelsAutoBoostSettings, patch: ReelsAutoBoostSettingsPatch): boolean {
  const next = { ...current, ...patch };
  const raised = (["maxActive", "maxAgeDays", ...REELS_AUTOBOOST_MONEY_LIMITS] as const).some((key) => next[key] > current[key]);
  // Ноль у стоп-лосса значит «выключен», это слабее любого порога.
  const stopLoss = (usd: number) => (usd === 0 ? Number.POSITIVE_INFINITY : usd);
  return (
    raised ||
    stopLoss(next.stopLossSpendUsd) > stopLoss(current.stopLossSpendUsd) ||
    next.adSetId !== current.adSetId ||
    (current.dryRun && !next.dryRun) ||
    (next.enabled && !next.dryRun && !current.enabled)
  );
}

/** Деньги и итог последнего прохода боевого режима. null: ещё не читали. */
export interface ReelsAutoBoostHealth {
  lastRunAt: string | null;
  /** Почему автопродвижение не работает или не создаёт новых; null: причин нет. */
  problem: string | null;
  spentTodayUsd: number | null;
  spentMonthUsd: number | null;
  spendReadAt: string | null;
  /** Дневной бюджет группы объявлений в Meta. */
  adSetDailyBudgetUsd: number | null;
  /** Сколько объявлений ещё останавливаем: Meta паузу не подтвердила. */
  stopping: number;
  /** Сколько включённых объявлений в группе создала не CRM: они тоже тратят из потолка. */
  foreignAds: number;
}

/** Строка журнала решений для сайта. */
export interface ReelsAutoBoostRow {
  id: string;
  propertyId: string;
  propertyShortId: number | null;
  propertyTitle: string | null;
  instagramMediaId: string;
  metaAdId: string | null;
  status: ReelsAutoBoostStatus;
  reason: string;
  spendUsd: number | null;
  conversations: number | null;
  updatedAt: string;
  lastCheckedAt: string | null;
}

export interface ReelsAutoBoostOverview {
  settings: ReelsAutoBoostSettings;
  health: ReelsAutoBoostHealth;
  /** Сколько роликов сейчас продвигается (ACTIVE) и сколько запланировано пробным режимом (PLANNED). */
  counts: Record<ReelsAutoBoostStatus, number>;
  rows: ReelsAutoBoostRow[];
}
