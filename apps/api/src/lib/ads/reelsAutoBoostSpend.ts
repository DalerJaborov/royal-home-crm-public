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
 * Внутри одних суток (и одного месяца) кабинета потраченное не уменьшается. Если Meta вдруг отдала меньше
 * или пустой список, это недочитанный ответ: потолок считаем по большей из двух сумм, а траты — непрочитанными.
 */

const DAY_MS = 86_400_000;
/** Группы, где наши объявления жили за последний месяц с запасом: их траты входят в потолок месяца. */
const GROUPS_LOOKBACK_MS = 32 * DAY_MS;
/** Столько подряд без трат терпим; дальше идущие встают на временную паузу. */
export const SPEND_BLIND_LIMIT_MS = 2 * 60 * 60_000;
/** Meta задним числом вычитает недействительные клики: копеечное уменьшение — не обрыв. */
const DROP_TOLERANCE_USD = 0.05;
const DROP_TOLERANCE_SHARE = 0.01;

/** Последние траты одной группы: за какие сутки и месяц кабинета и сколько. */
export interface GroupSpend {
  day: string;
  month: string;
  today: number;
  monthTotal: number;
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

const isDrop = (was: number, got: number) => was - got > Math.max(DROP_TOLERANCE_USD, was * DROP_TOLERANCE_SHARE);

/** Сложить прочитанное с запомненным: внутри тех же суток и месяца берём большее. */
export function mergeGroupSpend(prev: GroupSpend | undefined, read: AdSetSpend, today: string): { spend: GroupSpend; dropped: boolean } {
  const day = read.todayStart ?? today;
  const month = (read.monthStart ?? day).slice(0, 7);
  const sameDay = prev?.day === day;
  const sameMonth = prev?.month === month;
  const todaySum = sameDay ? Math.max(prev!.today, read.today) : read.today;
  return {
    spend: { day, month, today: todaySum, monthTotal: Math.max(todaySum, sameMonth ? Math.max(prev!.monthTotal, read.month) : read.month) },
    dropped: (sameDay && isDrop(prev!.today, read.today)) || (sameMonth && isDrop(prev!.monthTotal, read.month)),
  };
}

/** Группы, за которые отвечает автопродвижение: текущая и те, где наши объявления жили в этом месяце. */
export function reelAdGroups(settings: Pick<ReelsAutoBoostSettings, "adSetId">, rows: ReelAutoBoostAd[], now: Date): Set<string> {
  const groups = new Set<string>();
  if (settings.adSetId) groups.add(settings.adSetId);
  for (const r of rows) {
    if (!r.metaAdSetId || !r.metaAdId) continue;
    if (r.status === "ACTIVE" || now.getTime() - r.updatedAt.getTime() < GROUPS_LOOKBACK_MS) groups.add(r.metaAdSetId);
  }
  return groups;
}

export interface SpendReading {
  total: ReelsAutoBoostSpend;
  /** Сумма упала внутри тех же суток или месяца: ответ неполный, в total — прежняя, большая. */
  dropped: boolean;
  memory: SpendMemory;
}

/** Траты всех групп автопродвижения. null — не прочитали. */
export async function readReelAdsSpend(p: {
  creds: MetaAdsCredentials | null;
  groups: Set<string>;
  memory: SpendMemory;
  timezone: string | null;
  now: Date;
}): Promise<SpendReading | null> {
  if (!p.creds || p.groups.size === 0) return null;
  const day = cabinetDay(p.now, p.timezone);
  try {
    const reading: SpendReading = { total: { spentTodayUsd: 0, spentMonthUsd: 0 }, dropped: false, memory: {} };
    // Группу могли сменить и вернуть: её суммы помним, пока не кончился месяц.
    for (const [id, s] of Object.entries(p.memory)) if (s.month === day.slice(0, 7)) reading.memory[id] = s;
    for (const id of p.groups) {
      const { spend, dropped } = mergeGroupSpend(p.memory[id], await fetchAdSetSpend(p.creds, id), day);
      reading.memory[id] = spend;
      reading.dropped ||= dropped;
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
