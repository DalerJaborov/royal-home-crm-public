import {
  SOCIAL_VIDEO_STAGGERED_CHANNELS,
  SOCIAL_VIDEO_STAGGER_MAX_MIN,
  SOCIAL_VIDEO_STAGGER_MIN_MIN,
  destinationKeyOf,
  type SocialVideoDestination,
} from "@royal-home/shared";
import { DUSHANBE_OFFSET_MS, dushanbeWallClock } from "./dushanbeTime.js";

/**
 * СДВИГ ПО ВРЕМЕНИ МЕЖДУ АККАУНТАМИ ОДНОЙ СЕТИ (15.12.2026) — чистая арифметика, без базы.
 *
 * Зачем: один ролик, пущенный в два Instagram подряд за секунды, — ровно тот «залп», по которому Meta
 * ограничивает аккаунты (у Arvan 17.11 был код 368). Поэтому первый аккаунт сети выходит сразу (или по
 * расписанию человека), а каждый следующий — через случайные 90–240 минут после предыдущего и только
 * внутри окна публикаций по Душанбе (по умолчанию 9:00–21:00): ночью не выходим, а то, что упало на ночь,
 * переносится на утро следующего дня.
 *
 * Каждый адрес считается от ПРЕДЫДУЩЕГО (а не от первого), поэтому три аккаунта — это 0, +90…240, ещё +90…240.
 * `anchors` — моменты, когда в эту сеть уже вышел или выйдет другой наш адрес этого ролика: «Добавить аккаунт»
 * и «Повторить» не должны выпускать новый аккаунт сразу вслед за вышедшим.
 */

export interface StaggerWindow {
  startMin: number;
  endMin: number;
}

const MIN_MS = 60_000;

/** Сдвигает момент ВПЕРЁД в окно публикаций по Душанбе: до начала окна — на начало, после конца — на начало завтра. */
export function intoPublishWindow(at: Date, window: StaggerWindow, jitterMin = 0): Date {
  const wall = dushanbeWallClock(at);
  const minutes = wall.getUTCHours() * 60 + wall.getUTCMinutes();
  if (minutes >= window.startMin && minutes < window.endMin) return at;
  // Начало окна «сегодня» по Душанбе; если окно уже закрыто — завтра.
  const dayStartUtc = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()) - DUSHANBE_OFFSET_MS;
  const dayShift = minutes >= window.endMin ? 24 * 60 : 0;
  return new Date(dayStartUtc + (dayShift + window.startMin + jitterMin) * MIN_MS);
}

export interface StaggerInput {
  /** Адреса, которым сейчас нужно назначить время. Порядок = порядок выхода внутри сети. */
  fresh: readonly SocialVideoDestination[];
  /** «Сейчас» для немедленного запуска или время расписания человека — от него считается первый адрес сети. */
  base: Date;
  window: StaggerWindow;
  /** Моменты, когда другие адреса этого же ролика уже вышли или назначены (по ключу адреса). */
  anchors?: ReadonlyMap<string, Date>;
  /** Источник случайности (0 ≤ x < 1); в тестах подменяется. */
  random?: () => number;
}

/** Ключ адреса → когда выпускать. Адрес, которого нет в ответе, выходит сразу. */
export function planStagger(input: StaggerInput): Map<string, Date> {
  const random = input.random ?? Math.random;
  const out = new Map<string, Date>();
  for (const channel of SOCIAL_VIDEO_STAGGERED_CHANNELS) {
    const group = input.fresh.filter((d) => d.channel === channel);
    if (group.length === 0) continue;
    // Последний занятый момент этой сети: вышедшие и уже назначенные адреса.
    let last: Date | null = null;
    for (const [key, at] of input.anchors ?? []) {
      if (!key.startsWith(channel) || (key !== channel && !key.startsWith(`${channel}:`))) continue;
      if (!last || at.getTime() > last.getTime()) last = at;
    }
    let first = last === null;
    for (const dest of group) {
      if (first) {
        // Первый в сети — как просил человек: сразу или по его времени.
        first = false;
        last = input.base;
        continue;
      }
      const span = SOCIAL_VIDEO_STAGGER_MAX_MIN - SOCIAL_VIDEO_STAGGER_MIN_MIN;
      const shiftMin = SOCIAL_VIDEO_STAGGER_MIN_MIN + Math.floor(random() * (span + 1));
      const start = new Date(Math.max(input.base.getTime(), (last as Date).getTime()) + shiftMin * MIN_MS);
      const at = intoPublishWindow(start, input.window, Math.floor(random() * 21));
      out.set(destinationKeyOf(dest), at);
      last = at;
    }
  }
  return out;
}
