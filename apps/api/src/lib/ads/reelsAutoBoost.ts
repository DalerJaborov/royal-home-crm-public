import type { ReelsAutoBoostSettings, ReelsAutoBoostStatus } from "@royal-home/shared";
import { prisma } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { describeError } from "../describeError.js";
import { logSystemAudit } from "../audit.js";
import { logSystemError } from "../systemError.js";
import { RAW_VIDEO_PUBLISHED_AT } from "../publishedRawVideoRetention.js";
import { MetaAdsTokenError, MetaRateLimitError, type MetaAdsCredentials } from "./metaAdsApi.js";
import { isLiveMode, loadControl, loadReelsAutoBoostSettings, saveControl, TICK_BUDGET_MS, withReelAdsLock } from "./reelsAutoBoostControl.js";
import {
  capPauseOver,
  capReason,
  decideReelsAutoBoost,
  unfitReason,
  type ReelFact,
  type ReelRecord,
  type ReelsAutoBoostAction,
  type ReelsAutoBoostSpend,
} from "./reelsAutoBoostDecide.js";
import {
  boostAdName,
  createBoostAd,
  createBoostCreative,
  fetchAccountInfo,
  fetchAdSetAdStats,
  fetchAdSetInfo,
  fetchBoostEligibility,
  fetchConnectedInstagramUserId,
  findAdByMediaId,
  setAdStatus,
} from "./reelsAutoBoostMeta.js";
import { checkReleasedAds, pendingReleasedAds, reconcileReelAds } from "./reelsAutoBoostReconcile.js";
import { readReelAdsSpend, reelAdGroups, SPEND_BLIND_LIMIT_MS, type SpendMemory } from "./reelsAutoBoostSpend.js";
import {
  closeIfStoppedInMeta,
  loadAdsCredentialsSafe,
  raiseReelAdsAlarm,
  rowSnapshot,
  stopReelAds,
  stopReelAdsNotAllowed,
  stopStrayAd,
  trimReason,
  type StopOutcome,
  type StopRequest,
} from "./reelsAutoBoostStop.js";

/**
 * АВТОПРОДВИЖЕНИЕ РОЛИКОВ — исполнитель (крон раз в 30 минут, cron.ts).
 *
 * Решения принимает чистая функция decideReelsAutoBoost; здесь — собрать факты,
 * применить решения и записать результат в журнал ReelAutoBoostAd.
 *
 * ПОРЯДОК ПРОХОДА (25.12.2026): СНАЧАЛА ОСТАНОВКА, ПОТОМ ВСЁ ОСТАЛЬНОЕ.
 *  1. Настройки запрещают (выключено, пробный режим, другая группа) — идущие на паузу.
 *  2. Расход по объявлениям и паузы: продан, в Корзине, устарел, стоп-лосс. Нужен только
 *     маркер, поэтому отказ любой подготовки ниже этому шагу не мешает.
 *  3. Сверка с Meta: включено наше, о котором CRM не знает, — на паузу; чужое — директору.
 *  4. Подготовка к созданию: кабинет, Instagram, бюджет группы, траты дня и месяца.
 *     Потолок достигнут — на паузу все; чего-то не прочитали — новых не создаём, а не
 *     читаем траты два часа подряд — идущие на временную паузу.
 *     Затем новые объявления, не больше maxNewPerRun за проход; старое не удалось
 *     вытеснить — новых нет.
 *  5. Настройки могли поменяться, пока шёл проход: шаг 1 ещё раз.
 *
 *  - выключено и объявлений у нас не было — не делает НИЧЕГО; были — только сверка (шаг 3);
 *  - пробный режим (dryRun, по умолчанию) — считает решения, пишет их в журнал
 *    (строки PLANNED/PAUSED + сводка в историю действий), в Meta ходит только за паузой.
 *
 * Отказ Meta по одному ролику не валит остальные (строка FAILED, повтор через 6 часов,
 * до трёх попыток). Истёкший маркер и лимит запросов обрывают создание целиком: следующие
 * вызовы получат тот же отказ.
 */

const TICK_ACTIONS_IN_AUDIT = 30;
const FACT_LOOKBACK_EXTRA_DAYS = 1;
const FACT_QUERY_LIMIT = 300;
const DAY_MS = 86_400_000;

/** Публикация Reels в Instagram из карточки объекта → факт для решения (null — ролика в Instagram нет). */
export function reelFactOf(p: {
  id: string;
  status: string;
  deletedAt: Date | null;
  offSite: boolean;
  publishedOnSite: boolean;
  publishedChannels: string[];
  publishedPostIds: unknown;
}): ReelFact | null {
  const ids = p.publishedPostIds;
  if (!ids || typeof ids !== "object" || Array.isArray(ids)) return null;
  const map = ids as Record<string, unknown>;
  const mediaId = map.INSTAGRAM;
  if (!p.publishedChannels.includes("INSTAGRAM") || typeof mediaId !== "string" || !mediaId) return null;
  const rawAt = map[RAW_VIDEO_PUBLISHED_AT];
  const at = typeof rawAt === "string" ? new Date(rawAt) : null;
  return {
    propertyId: p.id,
    mediaId,
    publishedAt: at && Number.isFinite(at.getTime()) ? at : null,
    status: p.status,
    deleted: p.deletedAt !== null,
    offSite: p.offSite,
    publishedOnSite: p.publishedOnSite,
  };
}

const FACT_SELECT = {
  id: true,
  shortId: true,
  title: true,
  status: true,
  deletedAt: true,
  offSite: true,
  publishedOnSite: true,
  publishedChannels: true,
  publishedPostIds: true,
} as const;

export interface ReelsAutoBoostTickResult {
  /** false — до создания дело не дошло (выключено, нет настроек, отказ Meta); паузы при этом уже сделаны. */
  ran: boolean;
  dryRun: boolean;
  /** Почему не работало или почему не создаёт новых. */
  note: string | null;
  created: number;
  paused: number;
  kept: number;
  failed: number;
}

/** Контекст создания: всё, что нужно знать о Meta, читается один раз за проход. */
interface LiveContext {
  creds: MetaAdsCredentials;
  adSetId: string;
  accountId: string;
  pageId: string;
  instagramUserId: string;
  adSetStatus: string | null;
  dailyBudgetUsd: number | null;
  timezone: string | null;
}

/** Подготовка к СОЗДАНИЮ. Строка — причина отказа простыми словами: её же видит экран. */
async function openLiveContext(settings: ReelsAutoBoostSettings, creds: MetaAdsCredentials | null): Promise<LiveContext | string> {
  if (!settings.adSetId) return "Не указан номер группы объявлений постоянной кампании";
  if (!creds) return "Не подключён маркер рекламы Meta (нужно право ads_management)";
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { metaPageId: true } });
  const pageId = s?.metaPageId?.trim() || process.env.META_PAGE_ID || "";
  if (!pageId) return "Не указан номер Страницы Facebook (Настройки → Каналы)";
  const adSet = await fetchAdSetInfo(creds, settings.adSetId);
  const { currency, timezone } = await fetchAccountInfo(creds, adSet.accountId);
  if (currency !== "USD") {
    return `Рекламный кабинет в валюте ${currency ?? "неизвестной"}, а потолки заданы в долларах`;
  }
  const instagramUserId = await fetchConnectedInstagramUserId(creds, adSet.accountId);
  if (!instagramUserId) return "К рекламному кабинету не подключён Instagram";
  return {
    creds,
    adSetId: settings.adSetId,
    accountId: adSet.accountId,
    pageId,
    instagramUserId,
    adSetStatus: adSet.effectiveStatus,
    dailyBudgetUsd: adSet.dailyBudget,
    timezone,
  };
}

/** Что в группе мешает включать новые при живом кабинете (null — ничего). */
function adSetBlock(ctx: LiveContext, settings: ReelsAutoBoostSettings): string | null {
  if (ctx.adSetStatus !== "ACTIVE") return "Группа объявлений в Meta не активна, включите её в Ads Manager";
  if (ctx.dailyBudgetUsd === null) return "Не удалось прочитать дневной бюджет группы объявлений в Meta";
  if (ctx.dailyBudgetUsd > settings.dailyCapUsd) {
    return `Бюджет группы в Meta ${ctx.dailyBudgetUsd.toFixed(2)} $ в день, это выше потолка ${settings.dailyCapUsd.toFixed(2)} $. Уменьшите бюджет в Ads Manager или поднимите потолок`;
  }
  return null;
}

type DbRecord = Awaited<ReturnType<typeof prisma.reelAutoBoostAd.findMany>>[number];

function toReelRecord(r: DbRecord): ReelRecord {
  return {
    propertyId: r.propertyId,
    mediaId: r.instagramMediaId,
    status: r.status as ReelsAutoBoostStatus,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    attempts: r.attempts,
    spendUsd: r.spendUsd === null ? null : Number(r.spendUsd),
    conversations: r.conversations,
    adSetId: r.metaAdSetId,
    pausedByCap: r.pausedByCap,
  };
}

/**
 * Один проход под общим замком: крон (worker) и кнопка «Проверить сейчас» (api) — разные процессы.
 * null — предыдущий проход ещё идёт, этот пропущен.
 */
export async function runReelsAutoBoostGuarded(now = new Date()): Promise<ReelsAutoBoostTickResult | null> {
  const got = await withReelAdsLock(() => runReelsAutoBoostTick(now));
  return got?.value ?? null;
}

const STOP_AFTER_SETTINGS_WAIT_MS = 15_000;

/**
 * Настройки только что сохранены: остановить то, что им противоречит, не дожидаясь крона. Замок занят
 * идущим проходом — null: проход перечитает настройки в конце и остановит сам.
 */
export async function stopReelAdsAfterSettingsChange(now = new Date()): Promise<StopOutcome | null> {
  const got = await withReelAdsLock(
    async () => stopReelAdsNotAllowed(await loadReelsAutoBoostSettings(), now, Date.now() + TICK_BUDGET_MS),
    STOP_AFTER_SETTINGS_WAIT_MS
  );
  return got?.value ?? null;
}

const activeRows = (rows: DbRecord[]) => rows.filter((r) => r.status === "ACTIVE");

/** Свежие расход и переписки активных объявлений. unread — строки, чей расход прочитать не вышло. */
async function refreshAdStats(
  creds: MetaAdsCredentials | null,
  settings: ReelsAutoBoostSettings,
  rows: DbRecord[],
  now: Date,
  deadline: number
): Promise<{ unread: Set<string>; closed: number }> {
  const groups = new Map<string | null, DbRecord[]>();
  for (const r of activeRows(rows)) {
    if (!r.metaAdId) continue;
    const key = r.metaAdSetId ?? settings.adSetId;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const unread = new Set<string>();
  let closed = 0;
  for (const [adSetId, group] of groups) {
    if (!creds || !adSetId) {
      for (const r of group) unread.add(r.id);
      continue;
    }
    try {
      const stats = await fetchAdSetAdStats(creds, adSetId);
      for (const r of group) {
        const st = stats.get(r.metaAdId!);
        // Без показов Meta объявление не перечисляет, это ноль. Но если расход уже был, его пропажа —
        // либо объявление остановили и удалили в Ads Manager (спрашиваем его статус), либо недочитанный
        // ответ: прежнюю цифру нулём не затираем.
        if (!st && Number(r.spendUsd ?? 0) > 0) {
          if (Date.now() < deadline && (await closeIfStoppedInMeta(creds, r, now).catch(() => false))) closed++;
          else unread.add(r.id);
          continue;
        }
        await prisma.reelAutoBoostAd.updateMany({
          where: { id: r.id, metaAdId: r.metaAdId },
          data: { spendUsd: st?.spend ?? 0, conversations: st?.conversations ?? 0, lastCheckedAt: now },
        });
      }
    } catch (err) {
      for (const r of group) unread.add(r.id);
      await logSystemError("ads", `Автопродвижение роликов: расход не прочитан — ${describeError(err)}`, {
        dedupKey: "reels-autoboost-stats",
        dedupWindowMs: DAY_MS,
      });
    }
  }
  return { unread, closed };
}

type FactProperty = Parameters<typeof reelFactOf>[0] & { shortId: number };

/** Факты: молодые опубликованные объекты + объекты, по которым уже есть живые записи. */
async function loadFacts(rows: DbRecord[], maxAgeDays: number, now: Date) {
  const since = new Date(now.getTime() - (maxAgeDays + FACT_LOOKBACK_EXTRA_DAYS) * DAY_MS);
  const trackedIds = rows
    .filter((r) => r.status === "ACTIVE" || r.status === "PLANNED" || r.status === "FAILED" || r.pausedByCap)
    .map((r) => r.propertyId);
  const [young, tracked] = await Promise.all([
    prisma.property.findMany({
      where: {
        deletedAt: null,
        status: "AVAILABLE",
        offSite: false,
        publishedOnSite: true,
        publishedChannels: { has: "INSTAGRAM" },
        updatedAt: { gte: since },
      },
      select: FACT_SELECT,
      orderBy: { updatedAt: "desc" },
      take: FACT_QUERY_LIMIT,
    }),
    trackedIds.length > 0
      ? prisma.property.findMany({ where: { id: { in: trackedIds } }, select: FACT_SELECT })
      : Promise.resolve([]),
  ]);
  const props = new Map<string, FactProperty>([...young, ...tracked].map((p) => [p.id, p]));
  const facts = [...props.values()].flatMap((p) => reelFactOf(p) ?? []);
  return { props, facts };
}

/** Проход целиком. Звать только через runReelsAutoBoostGuarded: замок держит он. */
export async function runReelsAutoBoostTick(now = new Date()): Promise<ReelsAutoBoostTickResult> {
  const deadline = Date.now() + TICK_BUDGET_MS;
  const settings = await loadReelsAutoBoostSettings();
  const result: ReelsAutoBoostTickResult = { ran: true, dryRun: settings.dryRun, note: null, created: 0, paused: 0, kept: 0, failed: 0 };
  const log: Array<{ kind: string; propertyId: string; mediaId: string; reason: string; ok: boolean }> = [];
  const countStops = (out: StopOutcome) => {
    result.paused += out.stopped.length;
    result.failed += out.failed.length;
  };

  try {
    countStops(await stopReelAdsNotAllowed(settings, now, deadline));
    if (!isLiveMode(settings)) await idlePass(now, deadline, countStops);
    if (!settings.enabled) {
      result.ran = false;
      result.note = "выключено";
    } else if (settings.dryRun) {
      await dryPass(settings, now, result, log);
    } else {
      await livePass(settings, now, deadline, result, log, countStops);
      // Выключили или сменили группу, пока шёл проход: останавливаем то, что он успел включить.
      countStops(await stopReelAdsNotAllowed(await loadReelsAutoBoostSettings(), now, deadline));
      await saveControl({ lastRunAt: now, lastRunNote: result.note && trimReason(result.note) });
    }
  } catch (err) {
    if (isLiveMode(settings)) {
      await saveControl({ lastRunAt: now, lastRunNote: trimReason(`Проверка прервалась: ${describeError(err)}`) }).catch(() => null);
    }
    throw err;
  }

  if (log.length > 0 || result.paused > 0) {
    logSystemAudit("REELS_AUTOBOOST_TICK", "Settings", "singleton", {
      dryRun: settings.dryRun,
      created: result.created,
      paused: result.paused,
      kept: result.kept,
      failed: result.failed,
      decisions: log.slice(0, TICK_ACTIONS_IN_AUDIT),
    });
  }
  return result;
}

type TickLog = Array<{ kind: string; propertyId: string; mediaId: string; reason: string; ok: boolean }>;

/** Автопродвижение не в боевом режиме: за бывшими объявлениями всё равно присматриваем. */
async function idlePass(now: Date, deadline: number, countStops: (out: StopOutcome) => void): Promise<void> {
  // Отсчёт «траты не читаются два часа» относится только к боевому режиму.
  await prisma.reelAutoBoostControl.updateMany({ where: { spendUnreadSince: { not: null } }, data: { spendUnreadSince: null } });
  const rows = await prisma.reelAutoBoostAd.findMany({ where: { metaAdId: { not: null } } });
  const released = await pendingReleasedAds();
  const groups = reelAdGroups({ adSetId: null }, rows, released, now);
  if (groups.all.size === 0 && released.length === 0) return;
  const creds = await loadAdsCredentialsSafe();
  const checked = await checkReleasedAds({ creds, ads: released, now, deadline });
  // Идущие только что останавливали: неудача уже в тревоге, второй раз за проход их не трогаем.
  const skip = new Set(activeRows(rows).flatMap((r) => r.metaAdId ?? []));
  const seen = await reconcileReelAds({ creds, groups, currentGroup: null, skip, now, deadline });
  countStops({ stopped: Array(checked.stopped + seen.stopped).fill(""), failed: Array(checked.failed + seen.failed).fill("") });
}

/** Пробный режим: решения только в журнал. */
async function dryPass(settings: ReelsAutoBoostSettings, now: Date, result: ReelsAutoBoostTickResult, log: TickLog): Promise<void> {
  const rows = await prisma.reelAutoBoostAd.findMany();
  const byMedia = new Map(rows.map((r) => [r.instagramMediaId, r]));
  const { facts } = await loadFacts(rows, settings.maxAgeDays, now);
  const actions = decideReelsAutoBoost({ facts, records: rows.map(toReelRecord) }, now, {
    ...settings,
    capReached: null,
    starts: Number.POSITIVE_INFINITY,
  });
  const kept: string[] = [];
  for (const action of actions) {
    const rec = byMedia.get(action.mediaId);
    // Настоящее объявление, которое не удалось остановить: им занимается только дверь остановки.
    if (rec?.status === "ACTIVE") continue;
    if (action.kind === "keep") {
      kept.push(action.mediaId);
      continue;
    }
    if (action.kind === "create") {
      await planCreate(action, now);
      result.created++;
    } else if (rec) {
      await prisma.reelAutoBoostAd.updateMany({
        where: { id: rec.id, status: rec.status },
        data: { status: "PAUSED", reason: trimReason(`[пробный режим] ${action.reason}`), lastCheckedAt: now },
      });
      result.paused++;
    }
    log.push({ ...action, ok: true });
  }
  await markKept(kept, now, result);
}

async function markKept(mediaIds: string[], now: Date, result: ReelsAutoBoostTickResult): Promise<void> {
  result.kept += mediaIds.length;
  if (mediaIds.length === 0) return;
  await prisma.reelAutoBoostAd
    .updateMany({ where: { instagramMediaId: { in: mediaIds } }, data: { lastCheckedAt: now, stopRequestedAt: null } })
    .catch(() => null);
}

async function livePass(
  settings: ReelsAutoBoostSettings,
  now: Date,
  deadline: number,
  result: ReelsAutoBoostTickResult,
  log: TickLog,
  countStops: (out: StopOutcome) => void
): Promise<void> {
  const creds = await loadAdsCredentialsSafe();
  const stopFailed = new Set<string>();
  const attempted = new Set<string>();

  const stop = async (requests: StopRequest[]) => {
    if (requests.length === 0) return;
    const out = await stopReelAds(requests, { creds, now, deadline });
    countStops(out);
    for (const id of out.failed) stopFailed.add(id);
    for (const { row, reason } of requests) {
      attempted.add(row.instagramMediaId);
      log.push({ kind: "pause", propertyId: row.propertyId, mediaId: row.instagramMediaId, reason, ok: !out.failed.includes(row.id) });
    }
  };
  /** Паузы из решения: каждое объявление за проход трогаем один раз. */
  const stopDecided = (actions: ReelsAutoBoostAction[], byMedia: Map<string, DbRecord>) =>
    stop(
      actions.flatMap((a) => {
        const row = a.kind === "pause" && !attempted.has(a.mediaId) ? byMedia.get(a.mediaId) : undefined;
        return row ? [{ row, reason: a.reason, byCap: a.kind === "pause" && a.byCap }] : [];
      })
    );
  const readRows = async () => {
    const rows = await prisma.reelAutoBoostAd.findMany();
    return { rows, byMedia: new Map(rows.map((r) => [r.instagramMediaId, r])) };
  };

  // Включение, оборванное на полпути: неизвестно, идёт ли объявление. Ставим на паузу, попытку повторим позже.
  let { rows, byMedia } = await readRows();
  await stop(
    activeRows(rows)
      .filter((r) => r.activationPending)
      .map((row) => ({ row, reason: "Meta не подтвердила включение, попробуем позже", finalStatus: "FAILED" as const }))
  );

  const { unread, closed } = await refreshAdStats(creds, settings, rows.filter((r) => !attempted.has(r.instagramMediaId)), now, deadline);
  result.paused += closed;
  ({ rows, byMedia } = await readRows());
  const { props, facts } = await loadFacts(rows, settings.maxAgeDays, now);
  // Продан, в брони, снят, в Корзине: пауза по потолку становится окончательной, даже если объект потом вернут.
  const factByMedia = new Map(facts.map((f) => [f.mediaId, f]));
  const over = rows.filter((r) => r.pausedByCap && capPauseOver(factByMedia.get(r.instagramMediaId)));
  if (over.length > 0) {
    await prisma.reelAutoBoostAd.updateMany({ where: { id: { in: over.map((r) => r.id) } }, data: { pausedByCap: false } });
    ({ rows, byMedia } = await readRows());
  }
  const decide = (capReached: string | null, starts: number) =>
    decideReelsAutoBoost({ facts, records: rows.map(toReelRecord) }, now, { ...settings, capReached, starts });
  await stopDecided(decide(null, 0), byMedia);

  const released = await pendingReleasedAds();
  const checked = await checkReleasedAds({ creds, ads: released, now, deadline });
  const groups = reelAdGroups(settings, rows, released, now);
  const seen = await reconcileReelAds({
    creds,
    groups,
    currentGroup: settings.adSetId,
    skip: new Set(rows.flatMap((r) => (r.metaAdId && attempted.has(r.instagramMediaId) ? [r.metaAdId] : []))),
    now,
    deadline,
  });
  const lostFailed = checked.failed + seen.failed;
  result.paused += checked.stopped + seen.stopped;
  result.failed += lostFailed;

  // Дальше — подготовка: её отказ паузам выше уже не мешает.
  let ctx: LiveContext | null = null;
  let block: string | null = null;
  try {
    const opened = await openLiveContext(settings, creds);
    if (typeof opened === "string") block = opened;
    else {
      ctx = opened;
      block = adSetBlock(ctx, settings);
    }
  } catch (err) {
    block = `Meta не ответила: ${describeError(err)}`;
  }
  if (!ctx) result.ran = false;

  const control = await loadControl();
  const reading = await readReelAdsSpend({
    creds,
    groups,
    memory: (control?.spendByGroup ?? {}) as unknown as SpendMemory,
    timezone: ctx?.timezone ?? control?.accountTimezone ?? null,
    now,
  });
  const spend = reading?.total ?? null;
  const spendBlind = !reading || reading.dropped;
  // Траты не видны: сначала тревога, а через SPEND_BLIND_LIMIT_MS подряд — временная пауза (ниже).
  const unreadSince = spendBlind || unread.size > 0 ? (control?.spendUnreadSince ?? now) : null;
  await saveControl({
    adSetDailyBudgetUsd: ctx?.dailyBudgetUsd ?? null,
    spendUnreadSince: unreadSince,
    ...(ctx?.timezone && { accountTimezone: ctx.timezone }),
    ...(seen.foreign !== null && { foreignAds: seen.foreign }),
    ...(reading && {
      spentTodayUsd: reading.total.spentTodayUsd,
      spentMonthUsd: reading.total.spentMonthUsd,
      spendByGroup: reading.memory as unknown as Prisma.InputJsonObject,
    }),
    ...(reading && !reading.dropped && { spendReadAt: now }),
  });
  const capReached = spend && capReason(spend, settings);
  if (capReached) {
    ({ rows, byMedia } = await readRows());
    await stopDecided(decide(capReached, 0), byMedia);
  }
  if (unreadSince && now.getTime() - unreadSince.getTime() >= SPEND_BLIND_LIMIT_MS) {
    ({ rows, byMedia } = await readRows());
    await stop(
      activeRows(rows)
        .filter((r) => !attempted.has(r.instagramMediaId) && (spendBlind || unread.has(r.id)))
        .map((row) => ({ row, reason: "траты не читаются в Meta больше двух часов, включу снова, когда прочитаю", byCap: true }))
    );
  }

  if (!block && !seen.read) block = "Не удалось прочитать список объявлений группы в Meta";
  if (!block && !spend) block = "Не удалось прочитать траты в Meta";
  if (!block && reading?.dropped) block = "Meta не вернула траты, которые уже были, считаю их недочитанными";
  if (!block && unread.size > 0) block = "Не удалось прочитать расход идущих объявлений";
  if (!block && stopFailed.size + lostFailed > 0) block = "Meta не ставит на паузу идущие объявления";
  if (!block && capReached) block = `Достигнут ${capReached}`;

  // Паузы «вышли за лимит» — до создания: не встало на паузу старое, новому места нет.
  ({ rows, byMedia } = await readRows());
  const actions = decide(capReached, block ? 0 : settings.maxNewPerRun);
  await stopDecided(actions, byMedia);
  if (!block && stopFailed.size > 0) block = "Meta не ставит на паузу идущие объявления";
  result.note = block;
  if (block && !capReached) {
    await logSystemError("ads", `Автопродвижение роликов: новых не создаю. ${block}`, {
      dedupKey: "reels-autoboost-setup",
      dedupWindowMs: DAY_MS,
    });
  }

  for (const action of actions) {
    if (action.kind !== "create" || block || !ctx || !spend || Date.now() >= deadline) continue;
    try {
      const outcome = await liveCreate(action, ctx, spend, byMedia.get(action.mediaId) ?? null, props.get(action.propertyId)?.shortId ?? null, now, deadline);
      if (outcome === "created") result.created++;
      else if (outcome === "failed") result.failed++;
      log.push({ ...action, ok: outcome !== "failed" });
    } catch (err) {
      result.failed++;
      log.push({ ...action, ok: false });
      await logSystemError("ads", `Автопродвижение роликов: ${action.kind} ${action.mediaId} — ${describeError(err)}`, {
        dedupKey: `reels-autoboost-${action.kind}`,
        dedupWindowMs: 6 * 60 * 60 * 1000,
      });
      if (err instanceof MetaAdsTokenError || err instanceof MetaRateLimitError) break;
    }
  }

  await markKept(
    actions.flatMap((a) => (a.kind === "keep" && !attempted.has(a.mediaId) ? [a.mediaId] : [])),
    now,
    result
  );

  // Паузы не просили, но расход не виден: стоп-лосс и потолок слепы, пока объявления тратят.
  if (unreadSince && stopFailed.size === 0) {
    const live = await prisma.reelAutoBoostAd.count({ where: { status: "ACTIVE" } });
    const blind = spendBlind ? "траты дня и месяца, потолок не работает" : "расход объявлений, стоп-лосс не работает";
    if (live > 0) await raiseReelAdsAlarm(`Не удаётся прочитать ${blind}. Активных объявлений: ${live}.`);
  }
}

/** Пробный режим: записать «создал бы». В Meta не ходит. */
async function planCreate(action: ReelsAutoBoostAction, now: Date): Promise<"created"> {
  const data = { status: "PLANNED" as const, reason: trimReason(`[пробный режим] создал бы объявление: ${action.reason}`), lastCheckedAt: now };
  const added = await prisma.reelAutoBoostAd.createMany({
    data: [{ propertyId: action.propertyId, instagramMediaId: action.mediaId, ...data }],
    skipDuplicates: true,
  });
  // Идущее объявление пробной записью не затираем: оно может тратить деньги.
  if (added.count === 0) await prisma.reelAutoBoostAd.updateMany({ where: { instagramMediaId: action.mediaId, status: { not: "ACTIVE" } }, data });
  return "created";
}

/**
 * Можно ли включить объявление ПРЯМО СЕЙЧАС: между решением и включением прошло несколько вызовов Meta,
 * за это время могли выключить автопродвижение, сменить группу или продать объект.
 */
async function startForbiddenReason(action: ReelsAutoBoostAction, ctx: LiveContext, spend: ReelsAutoBoostSpend): Promise<string | null> {
  const settings = await loadReelsAutoBoostSettings();
  if (!isLiveMode(settings)) return "автопродвижение выключили";
  if (settings.adSetId !== ctx.adSetId) return "сменилась группа объявлений";
  const cap = capReason(spend, settings);
  if (cap) return cap;
  const property = await prisma.property.findUnique({ where: { id: action.propertyId }, select: FACT_SELECT });
  const fact = property && reelFactOf(property);
  if (!fact || fact.mediaId !== action.mediaId) return "объект удалён или ролик снят с Instagram";
  return unfitReason(fact);
}

/** Занять ролик за этим проходом. null — его только что взял другой проход: второго объявления не создаём. */
async function claimRow(action: ReelsAutoBoostAction, existing: DbRecord | null): Promise<DbRecord | null> {
  const reason = trimReason(action.reason);
  if (!existing) {
    const created = await prisma.reelAutoBoostAd.createMany({
      data: [{ propertyId: action.propertyId, instagramMediaId: action.mediaId, status: "PLANNED", reason, attempts: 1 }],
      skipDuplicates: true,
    });
    if (created.count === 0) return null;
  } else {
    // Включение после потолка дня — не новая попытка создать.
    const claimed = await prisma.reelAutoBoostAd.updateMany({
      where: { id: existing.id, status: existing.status, attempts: existing.attempts, updatedAt: existing.updatedAt },
      data: { reason, ...(!existing.pausedByCap && { attempts: { increment: 1 } }) },
    });
    if (claimed.count === 0) return null;
  }
  return prisma.reelAutoBoostAd.findUnique({ where: { instagramMediaId: action.mediaId } });
}

/**
 * Боевой режим: проверить пригодность, создать креатив и объявление НА ПАУЗЕ, записать номер, включить.
 *
 * Обрыв на любом шаге безопасен: до записи номера объявление стоит на паузе (повтор найдёт его по имени),
 * после записи ACTIVE + activationPending его остановит следующий проход.
 */
async function liveCreate(
  action: ReelsAutoBoostAction,
  ctx: LiveContext,
  spend: ReelsAutoBoostSpend,
  existing: DbRecord | null,
  shortId: number | null,
  now: Date,
  deadline: number
): Promise<"created" | "failed" | "skipped"> {
  const row = await claimRow(action, existing);
  if (!row) return "skipped";
  // Готовое объявление этой же группы (прошлая попытка или пауза по потолку) включаем, а не создаём заново.
  let adId = row.metaAdId && row.metaAdSetId === ctx.adSetId ? row.metaAdId : null;
  // Найденное по имени могли включить руками в Ads Manager: до подтверждённой паузы считаем его идущим.
  let foundInMeta = false;

  /**
   * Пишем, только пока строка наша: другой проход (замок потерян), занявший её после нас, поднял бы attempts.
   * false — строка чужая: её не затираем, и своё объявление не включаем.
   */
  const mine = { id: row.id, status: row.status, attempts: row.attempts, metaAdId: row.metaAdId };
  const writeMine = async (data: Prisma.ReelAutoBoostAdUncheckedUpdateManyInput) =>
    (await prisma.reelAutoBoostAd.updateMany({ where: mine, data })).count > 0;
  /** Маркер умер или лимит запросов: Meta точно ничего не сделала, попытку не засчитываем. */
  const isRefusal = (err: unknown) => err instanceof MetaAdsTokenError || err instanceof MetaRateLimitError;
  const giveBackAttempt = row.attempts > (existing?.attempts ?? 0) ? { attempts: { decrement: 1 } } : {};
  /** Строку забрал другой проход. Найденное в Meta могло быть включено: если новая запись не про него — на паузу. */
  const yieldRow = async () => {
    if (foundInMeta && adId) {
      const current = await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } });
      if (current?.metaAdId !== adId || current.status !== "ACTIVE") await stopStrayAd(ctx.creds, adId);
    }
    return "skipped" as const;
  };
  const failWith = async (why: string) => {
    await logSystemError("ads", `Автопродвижение роликов: объявление для ${action.mediaId} не создано — ${why}`, {
      dedupKey: "reels-autoboost-create",
      dedupWindowMs: 6 * 60 * 60 * 1000,
    });
    const written = await writeMine({ status: "FAILED", reason: trimReason(`Meta отказала: ${why}`), lastCheckedAt: now });
    return written ? ("failed" as const) : yieldRow();
  };

  if (!adId) {
    const eligibility = await fetchBoostEligibility(ctx.creds, action.mediaId);
    if (eligibility.eligible === false) {
      await writeMine({
        status: "SKIPPED",
        reason: trimReason(`Meta не разрешает продвигать эту публикацию${eligibility.reason ? `: ${eligibility.reason}` : ""}`),
        lastCheckedAt: now,
      });
      return "skipped";
    }
    try {
      const name = boostAdName(shortId ?? action.propertyId, action.mediaId);
      // Строка уже была — прошлая попытка могла создать объявление и не успеть записать номер.
      if (existing) adId = await findAdByMediaId(ctx.creds, ctx.adSetId, action.mediaId);
      foundInMeta = adId !== null;
      if (!adId) {
        let creativeId = row.metaCreativeId;
        if (!creativeId) {
          const settings = await loadReelsAutoBoostSettings();
          creativeId = await createBoostCreative(ctx.creds, {
            accountId: ctx.accountId,
            pageId: ctx.pageId,
            instagramUserId: ctx.instagramUserId,
            mediaId: action.mediaId,
            cta: settings.ctaType,
            name,
          });
          await writeMine({ metaCreativeId: creativeId });
        }
        adId = await createBoostAd(ctx.creds, { accountId: ctx.accountId, adSetId: ctx.adSetId, creativeId, name });
      }
      const recorded = await writeMine({
        metaAdId: adId,
        metaAdSetId: ctx.adSetId,
        // Цифры прежнего объявления (другой группы) к новому не относятся.
        spendUsd: null,
        conversations: null,
        lastCheckedAt: now,
        ...(foundInMeta && { status: "ACTIVE" as const, activationPending: true }),
      });
      if (!recorded) return yieldRow();
      mine.metaAdId = adId;
      if (foundInMeta) mine.status = "ACTIVE";
    } catch (err) {
      if (isRefusal(err)) {
        await writeMine(giveBackAttempt);
        throw err;
      }
      return failWith(describeError(err));
    }
  }

  const forbidden = await startForbiddenReason(action, ctx, spend);
  if (forbidden) {
    const written = await writeMine({ reason: trimReason(`не включаю: ${forbidden}`), lastCheckedAt: now, ...giveBackAttempt });
    if (!written) return yieldRow();
    const current = foundInMeta ? await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } }) : null;
    if (current) await stopReelAds([{ row: current, reason: forbidden }], { creds: ctx.creds, now, deadline });
    return "skipped";
  }

  // С этой записи объявление считается тратящим деньги, пока Meta не подтвердит паузу.
  const marked = await writeMine({
    status: "ACTIVE",
    activationPending: true,
    pausedByCap: false,
    stopRequestedAt: null,
    reason: trimReason(`продвигается: ${action.reason}`),
    lastCheckedAt: now,
  });
  if (!marked) return yieldRow();
  mine.status = "ACTIVE";
  let unconfirmed: string;
  try {
    await setAdStatus(ctx.creds, adId, "ACTIVE");
    const confirmed = await prisma.reelAutoBoostAd.updateMany({ where: { ...mine, activationPending: true }, data: { activationPending: false } });
    if (confirmed.count > 0) return "created";
    unconfirmed = "объявление остановил другой проход";
  } catch (err) {
    if (isRefusal(err)) {
      // Найденное в Meta остаётся ACTIVE + activationPending: следующий проход поставит его на паузу.
      await writeMine({
        ...giveBackAttempt,
        ...(!foundInMeta && {
          status: row.status,
          pausedByCap: row.pausedByCap,
          activationPending: false,
          reason: trimReason(`не включено: ${describeError(err)}`),
        }),
      });
      throw err;
    }
    // Обрыв ответа: объявление могло включиться. Не верим и ставим на паузу той же дверью.
    unconfirmed = `Meta не подтвердила включение: ${describeError(err)}`;
  }

  // Включение не подтверждено или замок потерян, и строку успели закрыть до нашего включения. Возвращаем в неё
  // правду («может идти») и останавливаем; строка уже про другое объявление — её не трогаем, своё на паузу.
  const current = await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } });
  const reopened =
    current?.metaAdId === adId
      ? await prisma.reelAutoBoostAd.updateMany({ where: rowSnapshot(current), data: { status: "ACTIVE", activationPending: true } })
      : null;
  const target = reopened?.count ? await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } }) : null;
  if (target) await stopReelAds([{ row: target, reason: unconfirmed, finalStatus: "FAILED" }], { creds: ctx.creds, now, deadline });
  else await stopStrayAd(ctx.creds, adId);
  return "failed";
}
