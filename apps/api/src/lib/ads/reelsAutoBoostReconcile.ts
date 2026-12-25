import { prisma } from "../../db.js";
import type { ReelAutoBoostAd } from "../../generated/prisma/client.js";
import { raiseCriticalAlarm } from "../channelKeyAlarm.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import type { MetaAdsCredentials } from "./metaAdsApi.js";
import { fetchAdSetAds, fetchAdStatus, isStoppedStatus, mediaIdOfBoostAdName, type AdSetAd } from "./reelsAutoBoostMeta.js";
import { noteOldGroupUnread, type ReelAdGroups } from "./reelsAutoBoostSpend.js";
import { closeIfStoppedInMeta, rowSnapshot, stopReelAds, stopStrayAd } from "./reelsAutoBoostStop.js";

/**
 * СВЕРКА С META (25.12.2026): что на самом деле включено в наших группах объявлений.
 *
 *  - наше, а в CRM не «идёт» — на паузу той же дверью (сначала строка говорит правду: ACTIVE);
 *  - в CRM «идёт», а в Meta стоит — человек остановил сам, пауза окончательная;
 *  - чужое не трогаем: директору тревога раз в сутки и число на экране.
 */

export const REEL_ADS_FOREIGN_ALARM_TAG = "reels-autoboost-foreign";
const REEL_ADS_RELEASED_ALARM_TAG = "reels-autoboost-released";
const DAY_MS = 86_400_000;
/** Номер публикации Instagram: по нему узнаём своё объявление, даже если объект уже удалён навсегда. */
const INSTAGRAM_MEDIA_ID = /^\d{10,}$/;

export interface ReconcileResult {
  /** Списки всех нужных групп прочитаны (старые, где ничего не идёт, не в счёт). */
  read: boolean;
  stopped: number;
  failed: number;
  /** Чужих включённых в текущей группе; null — её список не прочитан. */
  foreign: number | null;
}

/** Объявления, которые директор назвал остановленными, а Meta этого ещё не подтвердила. */
export const pendingReleasedAds = () => prisma.reelAutoBoostReleasedAd.findMany({ where: { confirmedAt: null }, orderBy: { releasedAt: "asc" } });

/**
 * Директор сказал «я остановил рекламу», пока Meta молчала. Спрашиваем её каждый проход, пока не подтвердит:
 * объявление всё-таки шло — на паузу и срочная тревога. Возвращает, сколько пришлось остановить самим.
 */
export async function checkReleasedAds(p: {
  creds: MetaAdsCredentials | null;
  ads: Awaited<ReturnType<typeof pendingReleasedAds>>;
  now: Date;
  deadline: number;
}): Promise<{ stopped: number; failed: number }> {
  const result = { stopped: 0, failed: 0 };
  if (!p.creds) return result;
  for (const { metaAdId } of p.ads) {
    if (Date.now() >= p.deadline) break;
    let status: string | null;
    try {
      status = await fetchAdStatus(p.creds, metaAdId);
    } catch (err) {
      await logSystemError("ads", `Автопродвижение роликов: не проверил объявление ${metaAdId}, которое остановили вручную — ${describeError(err)}`, {
        dedupKey: "reels-autoboost-released",
        dedupWindowMs: DAY_MS,
      });
      continue;
    }
    if (status === "ACTIVE") {
      if (!(await stopStrayAd(p.creds, metaAdId))) {
        result.failed++;
        continue;
      }
      result.stopped++;
      await raiseCriticalAlarm({
        tag: `${REEL_ADS_RELEASED_ALARM_TAG}:${metaAdId}`,
        title: "Реклама удалённого объекта ещё шла",
        body: `Объявление ${metaAdId} подтвердили как остановленное, но в Meta оно было включено. CRM поставила его на паузу, проверьте в Ads Manager.`,
        url: "/settings?tab=channels",
        everyMs: DAY_MS,
      });
    } else if (!isStoppedStatus(status)) continue;
    await prisma.reelAutoBoostReleasedAd.updateMany({ where: { metaAdId }, data: { confirmedAt: p.now } });
  }
  return result;
}

export async function reconcileReelAds(p: {
  creds: MetaAdsCredentials | null;
  groups: ReelAdGroups;
  /** Группа из настроек: чужие считаем только в ней. null — не считаем. */
  currentGroup: string | null;
  /** Объявления, которые этот проход уже ставил на паузу: список Meta мог отстать. */
  skip: Set<string>;
  now: Date;
  deadline: number;
}): Promise<ReconcileResult> {
  const result: ReconcileResult = { read: true, stopped: 0, failed: 0, foreign: null };
  if (p.groups.all.size === 0) return result;
  if (!p.creds) return { ...result, read: false };
  const creds = p.creds;
  const before = new Map((await prisma.reelAutoBoostAd.findMany()).map((r) => [r.id, r]));

  const lists = new Map<string, AdSetAd[]>();
  for (const group of p.groups.all) {
    try {
      if (Date.now() >= p.deadline) throw new Error("не хватило времени прохода");
      lists.set(group, await fetchAdSetAds(creds, group));
    } catch (err) {
      if (!p.groups.required.has(group)) {
        await noteOldGroupUnread(err);
        continue;
      }
      result.read = false;
      await logSystemError("ads", `Автопродвижение роликов: список объявлений группы не прочитан — ${describeError(err)}`, {
        dedupKey: "reels-autoboost-ads-list",
        dedupWindowMs: DAY_MS,
      });
    }
  }

  // Строки читаем ПОСЛЕ списка: ACTIVE пишется до включения, поэтому включённое без ACTIVE — действительно потерянное.
  const rows = await prisma.reelAutoBoostAd.findMany();
  const byAd = new Map(rows.flatMap((r) => (r.metaAdId ? [[r.metaAdId, r] as const] : [])));
  const byMedia = new Map(rows.map((r) => [r.instagramMediaId, r]));

  const stopLost = async (row: ReelAutoBoostAd, ad: AdSetAd, group: string) => {
    const reopened = await prisma.reelAutoBoostAd.updateMany({
      where: rowSnapshot(row),
      data: { status: "ACTIVE", activationPending: true, pausedByCap: false, metaAdId: ad.id, metaAdSetId: group },
    });
    const current = reopened.count > 0 ? await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } }) : null;
    if (!current) return stopStrayAd(creds, ad.id);
    // Неудавшуюся попытку позже можно повторить тем же объявлением; остальные паузы окончательные.
    const finalStatus = row.status === "FAILED" || row.status === "PLANNED" ? "FAILED" : "PAUSED";
    const out = await stopReelAds([{ row: current, reason: "объявление было включено в Meta мимо CRM", finalStatus }], {
      creds,
      now: p.now,
      deadline: p.deadline,
    });
    return out.failed.length === 0;
  };

  /** Время прохода вышло: дверь остановки такое отклоняет сама, прямая пауза — здесь. */
  const pauseStray = async (adId: string) => Date.now() < p.deadline && (await stopStrayAd(creds, adId));

  for (const [group, ads] of lists) {
    let foreign = 0;
    const enabled = new Set<string>();
    for (const ad of ads) {
      if (ad.status !== "ACTIVE") continue;
      enabled.add(ad.id);
      if (p.skip.has(ad.id)) continue;
      const row = byAd.get(ad.id);
      if (row?.status === "ACTIVE") continue;
      const mediaId = mediaIdOfBoostAdName(ad.name);
      const named = mediaId ? byMedia.get(mediaId) : undefined;
      if (!row && !named && !(mediaId && INSTAGRAM_MEDIA_ID.test(mediaId))) {
        foreign++;
        continue;
      }
      // Номер в строке занят другим объявлением: строку не трогаем, лишнее просто ставим на паузу.
      const owner = row ?? (named && !named.metaAdId ? named : undefined);
      if (await (owner ? stopLost(owner, ad, group) : pauseStray(ad.id))) result.stopped++;
      else result.failed++;
    }

    for (const row of rows) {
      if (row.status !== "ACTIVE" || row.activationPending || row.metaAdSetId !== group || !row.metaAdId) continue;
      if (enabled.has(row.metaAdId) || p.skip.has(row.metaAdId)) continue;
      if (Date.now() >= p.deadline) break;
      // Строку меняли, пока читали список: список мог устареть, решит следующий проход.
      if (before.get(row.id)?.updatedAt.getTime() !== row.updatedAt.getTime()) continue;
      if (await closeIfStoppedInMeta(creds, row, p.now).catch(() => false)) result.stopped++;
    }

    if (group === p.currentGroup) result.foreign = foreign;
  }

  if (result.foreign) {
    await raiseCriticalAlarm({
      tag: REEL_ADS_FOREIGN_ALARM_TAG,
      title: "В группе автопродвижения чужая реклама",
      body: `Включённых объявлений, созданных не CRM: ${result.foreign}. Они тратят из того же потолка, CRM их не трогает. Перенесите их в другую группу или остановите в Ads Manager.`,
      url: "/settings?tab=channels",
      everyMs: DAY_MS,
      quiet: true,
      pinned: true,
    });
  }
  return result;
}
