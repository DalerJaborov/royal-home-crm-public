import { prisma } from "../../db.js";
import { cronSkipped } from "../cronTickContext.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { loadPostStats, type PostStatsResult } from "../postStats.js";
import { hidePhonesCompletely } from "../phoneTextMask.js";

/**
 * ЕЖЕДНЕВНЫЙ СНИМОК ПРОСМОТРОВ РОЛИКОВ (28.11.2026). Владелец был уверен, что CRM «получает просмотры по API» —
 * так и есть: lib/postStats.ts читает Graph API / YouTube / TikTok вживую с получасовым кэшем, но ничего не
 * сохраняет, поэтому ни «за день», ни «за неделю» не посчитать. Раз в сутки кладём накопленные числа на дату
 * Душанбе (VideoStatsDaily); прирост = разница соседних снимков. Повтор в тот же день обновляет строку.
 */
export function snapshotRows(result: PostStatsResult, day: string) {
  const rows: Array<{ day: string; postKey: string; propertyId: string | null; shortId: number | null; title: string; channel: string; views: number | null; likes: number | null; comments: number | null }> = [];
  for (const p of result.posts) {
    for (const s of p.stats) {
      if (s.views == null && s.likes == null && s.comments == null) continue;
      rows.push({ day, postKey: `property:${p.propertyId}`, propertyId: p.propertyId, shortId: p.shortId, title: hidePhonesCompletely(p.title), channel: s.channel, views: s.views, likes: s.likes, comments: s.comments });
    }
  }
  for (const v of result.freeVideos) {
    for (const s of v.stats) {
      if (s.views == null && s.likes == null && s.comments == null) continue;
      rows.push({ day, postKey: v.id, propertyId: null, shortId: null, title: v.title, channel: s.channel, views: s.views, likes: s.likes, comments: s.comments });
    }
  }
  return rows;
}

export async function snapshotVideoStats(now = new Date()): Promise<number> {
  if (!(await automationSwitchOn("shabnamVideoStatsSnapshotEnabled"))) return cronSkipped("off", "выключатель", 0);
  const result = await loadPostStats({ forceRefresh: true });
  const day = dushanbeDateString(now);
  let n = 0;
  for (const r of snapshotRows(result, day)) {
    const { day: d, postKey, channel, ...data } = r;
    await prisma.videoStatsDaily.upsert({
      where: { day_postKey_channel: { day: d, postKey, channel } },
      create: r,
      update: data,
    });
    n++;
  }
  return n;
}
