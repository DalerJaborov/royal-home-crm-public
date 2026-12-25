import { Router, type NextFunction, type Request, type Response } from "express";
import {
  REELS_AUTOBOOST_MONEY_LIMITS,
  REELS_AUTOBOOST_STATUSES,
  reelsAutoBoostSettingsPatchSchema,
  weakensReelsAutoBoostGuard,
  type ReelsAutoBoostOverview,
  type ReelsAutoBoostStatus,
} from "@royal-home/shared";
import { prisma } from "../db.js";
import { can } from "../auth/middleware.js";
import { logAudit } from "../lib/audit.js";
import { maskPropertyTextForViewer } from "../lib/ownerContact.js";
import { describeError } from "../lib/describeError.js";
import { logSystemError } from "../lib/systemError.js";
import { runReelsAutoBoostGuarded, stopReelAdsAfterSettingsChange } from "../lib/ads/reelsAutoBoost.js";
import { answerWithin, isLiveMode, loadControl, loadReelsAutoBoostSettings, saveControl } from "../lib/ads/reelsAutoBoostControl.js";
import { countStoppingReelAds, forgetCapPauses } from "../lib/ads/reelsAutoBoostStop.js";

/**
 * Автопродвижение роликов: статус, настройки, «проверить сейчас».
 * Монтируется в routes/ads.ts под /reels-autoboost; права читать/писать приходят оттуда
 * (те же, что у остальной рекламы), чтобы правило «кто видит и меняет рекламу» жило в одном месте.
 */

const ROWS_LIMIT = 60;
/** Сколько смена настроек ждёт паузу в Meta: весь ответ укладывается в 20 секунд. */
const STOP_ANSWER_MS = 15_000;

type Guard = (req: Request, res: Response, next: NextFunction) => unknown;

/** canViewOwners — право на контакты собственников: без него название объекта с номером скрыто (lib/ownerContact.ts). */
async function buildOverview(canViewOwners: boolean): Promise<ReelsAutoBoostOverview> {
  const [settings, control, grouped, rows] = await Promise.all([
    loadReelsAutoBoostSettings(),
    loadControl(),
    prisma.reelAutoBoostAd.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.reelAutoBoostAd.findMany({
      orderBy: { updatedAt: "desc" },
      take: ROWS_LIMIT,
      include: { property: { select: { shortId: true, title: true } } },
    }),
  ]);
  const counts = Object.fromEntries(REELS_AUTOBOOST_STATUSES.map((s) => [s, 0])) as Record<ReelsAutoBoostStatus, number>;
  for (const g of grouped) counts[g.status as ReelsAutoBoostStatus] = g._count._all;
  const usd = (v: { toString(): string } | null | undefined) => (v === null || v === undefined ? null : Number(v));
  return {
    settings,
    health: {
      lastRunAt: control?.lastRunAt?.toISOString() ?? null,
      // Итог прошлых боевых проходов в пробном режиме и при выключенном ничего не значит.
      problem: isLiveMode(settings) ? (control?.lastRunNote ?? null) : null,
      spentTodayUsd: usd(control?.spentTodayUsd),
      spentMonthUsd: usd(control?.spentMonthUsd),
      spendReadAt: control?.spendReadAt?.toISOString() ?? null,
      adSetDailyBudgetUsd: usd(control?.adSetDailyBudgetUsd),
      stopping: await countStoppingReelAds(settings),
      foreignAds: control?.foreignAds ?? 0,
    },
    counts,
    rows: rows.map((r) => ({
      id: r.id,
      propertyId: r.propertyId,
      propertyShortId: r.property?.shortId ?? null,
      propertyTitle: maskPropertyTextForViewer(r.property?.title ?? null, canViewOwners),
      instagramMediaId: r.instagramMediaId,
      metaAdId: r.metaAdId,
      status: r.status as ReelsAutoBoostStatus,
      reason: r.reason,
      spendUsd: r.spendUsd === null ? null : Number(r.spendUsd),
      conversations: r.conversations,
      updatedAt: r.updatedAt.toISOString(),
      lastCheckedAt: r.lastCheckedAt?.toISOString() ?? null,
    })),
  };
}

export function createReelsAutoBoostRouter(guards: { read: Guard; write: Guard }): Router {
  const router = Router();

  router.get("/", guards.read, async (req, res) => {
    try {
      res.json(await buildOverview(can(req, "properties.viewOwners")));
    } catch (err) {
      res.status(500).json({ error: `Не удалось прочитать автопродвижение: ${describeError(err)}` });
    }
  });

  router.patch("/", guards.write, async (req, res) => {
    const parsed = reelsAutoBoostSettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Неверные настройки" });
    }
    const patch = parsed.data;
    const current = await loadReelsAutoBoostSettings();
    const next = { ...current, ...patch };
    // Боевой режим без группы объявлений ничего не сделает, а владелец решит, что всё работает.
    if (next.enabled && !next.dryRun && !next.adSetId) {
      return res.status(400).json({
        error: "Для боевого режима укажите номер группы объявлений постоянной кампании (создаётся в Ads Manager)",
      });
    }
    // Реклама тратит настоящие деньги: включить боевой режим, сменить группу или ослабить любой предел может
    // только директор (аудит прав М4, 16.11.2026; ревью 25.12.2026). Выключить и ужесточить — и маркетолог.
    const isDirector = req.agent?.role === "DIRECTOR" || req.agent?.role === "ADMIN";
    if (weakensReelsAutoBoostGuard(current, patch) && !isDirector) {
      return res.status(403).json({
        error: "Включить боевой режим, сменить группу или ослабить защиту трат может только директор",
      });
    }
    const controlPatch = Object.fromEntries(
      REELS_AUTOBOOST_MONEY_LIMITS.filter((key) => patch[key] !== undefined).map((key) => [key, patch[key]])
    );
    if (Object.keys(controlPatch).length > 0) await saveControl(controlPatch);
    if (patch.adSetId !== undefined && current.adSetId && patch.adSetId !== current.adSetId) {
      // Объявление без записанной группы живёт в прежней: запоминаем до смены, иначе его не с чем сравнить.
      await prisma.reelAutoBoostAd.updateMany({
        where: { metaAdSetId: null, metaAdId: { not: null } },
        data: { metaAdSetId: current.adSetId },
      });
    }
    await prisma.settings.update({
      where: { id: "singleton" },
      data: {
        ...(patch.enabled !== undefined && { reelsAutoBoostEnabled: patch.enabled }),
        ...(patch.dryRun !== undefined && { reelsAutoBoostDryRun: patch.dryRun }),
        ...(patch.adSetId !== undefined && { reelsAutoBoostAdSetId: patch.adSetId }),
        ...(patch.maxActive !== undefined && { reelsAutoBoostMaxActive: patch.maxActive }),
        ...(patch.maxAgeDays !== undefined && { reelsAutoBoostMaxAgeDays: patch.maxAgeDays }),
        ...(patch.stopLossSpendUsd !== undefined && { reelsAutoBoostStopLossSpendUsd: patch.stopLossSpendUsd }),
        ...(patch.ctaType !== undefined && { reelsAutoBoostCtaType: patch.ctaType }),
      },
    });
    logAudit(req, "SETTINGS_UPDATE", "Settings", "singleton", { reelsAutoBoost: patch });
    await forgetCapPauses(next);
    // Выключили, вернули пробный режим или сменили группу: идущие объявления на паузу сразу.
    // Не вышло — настройка уже сохранена, экран покажет «останавливаю N», добьёт следующий проход.
    // Meta молчит — отвечаем через STOP_ANSWER_MS, паузы доводятся в фоне.
    if ((await countStoppingReelAds(next)) > 0) {
      const work = stopReelAdsAfterSettingsChange().then(
        () => undefined,
        (err) =>
          logSystemError("ads", `Автопродвижение роликов: остановка после смены настроек прервалась — ${describeError(err)}`, {
            dedupKey: "reels-autoboost-settings-stop",
          }).then(() => undefined)
      );
      await answerWithin(work, STOP_ANSWER_MS, undefined);
    }
    res.json(await buildOverview(can(req, "properties.viewOwners")));
  });

  /** «Проверить сейчас» — один проход вне расписания (в пробном режиме безопасен). */
  router.post("/run", guards.write, async (req, res) => {
    try {
      const result = await runReelsAutoBoostGuarded();
      if (!result) return res.status(409).json({ error: "Проход уже идёт, подождите минуту" });
      res.json({ result, overview: await buildOverview(can(req, "properties.viewOwners")) });
    } catch (err) {
      res.status(500).json({ error: `Проход не удался: ${describeError(err)}` });
    }
  });

  return router;
}
