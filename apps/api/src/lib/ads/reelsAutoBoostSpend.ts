import type { ReelsAutoBoostSettings } from "@royal-home/shared";
import type { ReelAutoBoostAd } from "../../generated/prisma/client.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import type { MetaAdsCredentials } from "./metaAdsApi.js";
import type { ReelsAutoBoostSpend } from "./reelsAutoBoostDecide.js";
import { fetchAdSetSpend, type AdSetSpend } from "./reelsAutoBoostMeta.js";

/**
 * ТРАТЫ АВТОПРОДВИЖЕНИЯ: читаем у Meta и помним последнее прочитанное (25.12.2026).
 *
 * Внутри одних суток (и месяца) кабинета потраченное почти не уменьшается, но Meta вычитает недействительные
 * клики. Ответ меньше прежнего — не слепота: потолок считаем по большей сумме, а если меньшая держится
 * LOWER_READS чтения подряд, принимаем её. Пустой список там, где уже тратили, — недочитанный ответ.
 */

const DAY_MS = 86_400_000;
/** Группы, где наши объявления жили за последний месяц с запасом: их траты входят в потолок месяца. */
const GROUPS_LOOKBACK_MS = 32 * DAY_MS;
/** Столько подряд без трат терпим; дальше идущие встают на временную паузу. */
export const SPEND_BLIND_LIMIT_MS = 2 * 60 * 60_000;
/** Столько чтений подряд сумма должна оставаться меньшей, чтобы ей поверить. */
const LOWER_READS = 3;

/** Последние траты одной группы: за какие сутки и месяц кабинета и сколько. */
export interface GroupSpend {
  day: string;
  month: string;
  today: number;
  monthTotal: number;
  /** Сколько чтений подряд Meta называет меньше, чем мы помним. */
  lowDay?: number;
  lowMonth?: number;
}
export type SpendMemory = Record<string, GroupSpend>;

/** Сутки кабинета (YYYY-MM-DD). Нужны, только когда Meta сама не назвала дату: трат за период нет. */
export function cabinetDay(now: Date, timezone: string | null): string {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  try {
    return format(timezone || "UTC");
  } catch {
    return format("UTC");
  }
}

/** Одна сумма: что помнили за тот же период (undefined — период новый) и что прочитали. */
function settle(was: number | undefined, low: number, got: number): { sum: number; low: number } {
  if (was === undefined || got >= was) return { sum: got, low: 0 };
  return low + 1 >= LOWER_READS ? { sum: got, low: 0 } : { sum: was, low: low + 1 };
}

/** Сложить прочитанное с запомненным. dropped — список пуст, хотя за этот период уже тратили: ответ неполный. */
export function mergeGroupSpend(prev: GroupSpend | undefined, read: AdSetSpend, today: string): { spend: GroupSpend; dropped: boolean } {
  const day = read.todayStart ?? today;
  const month = (read.monthStart ?? day).slice(0, 7);
  const wasDay = prev?.day === day ? prev.today : undefined;
  const wasMonth = prev?.month === month ? prev.monthTotal : undefined;
  const lostDay = read.today === 0 && !read.todayStart && (wasDay ?? 0) > 0;
  const lostMonth = read.month === 0 && !read.monthStart && (wasMonth ?? 0) > 0;
  const d = lostDay ? { sum: wasDay!, low: 0 } : settle(wasDay, prev?.lowDay ?? 0, read.today);
  const m = lostMonth ? { sum: wasMonth!, low: 0 } : settle(wasMonth, prev?.lowMonth ?? 0, read.month);
  return {
    spend: { day, month, today: d.sum, monthTotal: Math.max(d.sum, m.sum), lowDay: d.low, lowMonth: m.low },
    dropped: lostDay || lostMonth,
  };
}

export interface ReelAdGroups {
  all: Set<string>;
  /** Без этих новых объявлений не создаём: текущая, с идущими и с неподтверждённой остановкой. Остальные — просто старые. */
  required: Set<string>;
}

/** Группы, за которые отвечает автопродвижение: текущая и те, где наши объявления жили в этом месяце. */
export function reelAdGroups(
  settings: Pick<ReelsAutoBoostSettings, "adSetId">,
  rows: ReelAutoBoostAd[],
  released: Array<{ metaAdSetId: string | null }>,
  now: Date
): ReelAdGroups {
  const required = new Set<string>();
  if (settings.adSetId) required.add(settings.adSetId);
  for (const r of released) if (r.metaAdSetId) required.add(r.metaAdSetId);
  const all = new Set<string>();
  for (const r of rows) {
    if (!r.metaAdSetId || !r.metaAdId) continue;
    if (r.status === "ACTIVE") required.add(r.metaAdSetId);
    else if (now.getTime() - r.updatedAt.getTime() < GROUPS_LOOKBACK_MS) all.add(r.metaAdSetId);
  }
  for (const id of required) all.add(id);
  return { all, required };
}

/** Старую группу Meta не отдаёт (удалили, забрали доступ): раз в сутки в журнал, создание новых не держит. */
export async function noteOldGroupUnread(err: unknown): Promise<void> {
  await logSystemError("ads", `Автопродвижение роликов: старая группа объявлений не читается, новых объявлений это не держит — ${describeError(err)}`, {
    dedupKey: "reels-autoboost-old-group",
    dedupWindowMs: DAY_MS,
  });
}

export interface SpendReading {
  total: ReelsAutoBoostSpend;
  /** Пустой список там, где уже тратили: ответ неполный, в total — прежняя сумма. */
  dropped: boolean;
  memory: SpendMemory;
}

/** Траты всех групп автопродвижения. null — не прочитали. */
export async function readReelAdsSpend(p: {
  creds: MetaAdsCredentials | null;
  groups: ReelAdGroups;
  memory: SpendMemory;
  timezone: string | null;
  now: Date;
}): Promise<SpendReading | null> {
  if (!p.creds || p.groups.all.size === 0) return null;
  const day = cabinetDay(p.now, p.timezone);
  try {
    const reading: SpendReading = { total: { spentTodayUsd: 0, spentMonthUsd: 0 }, dropped: false, memory: {} };
    // Группу могли сменить и вернуть: её суммы помним, пока не кончился месяц.
    for (const [id, s] of Object.entries(p.memory)) if (s.month === day.slice(0, 7)) reading.memory[id] = s;
    for (const id of p.groups.all) {
      const old = !p.groups.required.has(id);
      const read = await fetchAdSetSpend(p.creds, id).catch(async (err) => {
        if (!old) throw err;
        await noteOldGroupUnread(err);
        return null;
      });
      // Старая группа молчит: в потолок идёт последнее, что о ней помним за эти сутки и месяц.
      const known = reading.memory[id];
      const { spend, dropped } = read
        ? mergeGroupSpend(p.memory[id], read, day)
        : { spend: known && { ...known, today: known.day === day ? known.today : 0 }, dropped: false };
      if (!spend) continue;
      if (read) reading.memory[id] = spend;
      if (!old) reading.dropped ||= dropped;
      reading.total.spentTodayUsd += spend.today;
      reading.total.spentMonthUsd += spend.monthTotal;
    }
    return reading;
  } catch (err) {
    await logSystemError("ads", `Автопродвижение роликов: траты дня и месяца не прочитаны — ${describeError(err)}`, {
      dedupKey: "reels-autoboost-spend",
      dedupWindowMs: DAY_MS,
    });
    return null;
  }
}
