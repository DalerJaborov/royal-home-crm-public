import { AsyncLocalStorage } from "node:async_hooks";

/**
 * ЧЕМ КОНЧИЛСЯ ПРОХОД ФОНОВОЙ ЗАДАЧИ (25.12.2026, ревью тревог). Лист без зависимостей: сюда пишут сами задачи, итог
 * читает `scheduleTracked` (cronHeartbeat.ts). Итогов четыре: сделал, упал, часть записей не вышла, ничего не делал.
 *
 * РАННИЙ ВЫХОД = ПРОПУСК, А НЕ УСПЕХ. Задача, которая вне своих часов выходит сразу, раньше отмечалась удавшейся:
 * падающая весь день работа каждую ночь «чинилась» и до тревоги не доходила.
 *  - `hours`: сейчас не время (ночь, выходной, идёт другой обход). Прошлую ошибку не снимает и успехом не считается;
 *  - `off`: задачу выключил человек или она не настроена. Тревогой не бывает никогда, прошлая ошибка больше не в счёт.
 * Нечего делать (пустой список) это обычный успех, его не помечаем.
 */
export type CronSkipKind = "off" | "hours";

export type CronTick = {
  name: string;
  failure: string | null;
  skip: { kind: CronSkipKind; reason: string } | null;
  /** Сбои отдельных записей по шагам: сколько не вышло и сколько было всего. */
  rows: Map<string, { failed: number; total: number; last: string }>;
};

export const tickContext = new AsyncLocalStorage<CronTick>();

export function newCronTick(name: string): CronTick {
  return { name, failure: null, skip: null, rows: new Map() };
}

/** Проход вышел, не начав работу. Вне фоновой задачи (кнопка, тест, маршрут) ничего не делает. */
export function markCronTickSkipped(kind: CronSkipKind, reason: string): void {
  const tick = tickContext.getStore();
  if (tick) tick.skip = { kind, reason };
}

/** То же одной строкой в раннем выходе: `if (!on) return cronSkipped("off", "выключатель", 0);` */
export function cronSkipped<T>(kind: CronSkipKind, reason: string, result: T): T {
  markCronTickSkipped(kind, reason);
  return result;
}

/** Чем прошлый проход пропуска был по записи в базе; выключенный модуль пульта («module:…:off») тоже `off`. */
export function cronSkipKind(reason: string | null | undefined): CronSkipKind | null {
  if (!reason) return null;
  return reason.startsWith("hours:") ? "hours" : "off";
}

export type CronTickOutcome =
  | { kind: "ok" }
  | { kind: "failed"; error: string }
  | { kind: "partial"; error: string }
  | { kind: "skipped"; skip: CronSkipKind; reason: string };

/** Сбой важнее пропуска. Не вышли все записи шага: это обычный сбой, вышла хоть одна: «часть записей». */
export function cronTickOutcome(tick: CronTick): CronTickOutcome {
  if (tick.failure) return { kind: "failed", error: tick.failure };
  const rows = [...tick.rows.values()];
  const worst = rows.find((r) => r.failed >= r.total) ?? rows[0];
  if (worst) {
    const whole = worst.failed >= worst.total;
    return { kind: whole ? "failed" : "partial", error: `не получилось ${worst.failed} из ${worst.total}: ${worst.last}`.slice(0, 500) };
  }
  if (tick.skip) return { kind: "skipped", skip: tick.skip.kind, reason: `${tick.skip.kind}:${tick.skip.reason}`.slice(0, 200) };
  return { kind: "ok" };
}

export type CronPulse = {
  lastRunAt: Date | null;
  lastOkAt: Date | null;
  lastError?: string | null;
  lastSkippedAt?: Date | null;
  lastSkipReason?: string | null;
};

/** Экранам: последний проход кончился хорошо. Пропуск по расписанию или выключателю «нездоровым» не считается. */
export function isCronPulseHealthy(row: CronPulse): boolean {
  if (row.lastError) return false;
  const finished = Math.max(row.lastOkAt?.getTime() ?? 0, row.lastSkippedAt?.getTime() ?? 0);
  return finished > 0 && finished >= (row.lastRunAt?.getTime() ?? 0);
}
