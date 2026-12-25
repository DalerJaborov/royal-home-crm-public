import type { IncrementalStats } from "./paydoIncremental.js";
import type { SomonIncrementalStats } from "./somonIncremental.js";

/**
 * СБОР НЕ УДАЛСЯ = ТИК НЕ УСПЕХ (25.12.2026, №19). Инкремент Somon при остановленном источнике тихо возвращал null, и
 * пульс каждые 15 минут писал «ок»: месяц без единого нового объявления выглядел здоровым.
 *
 * Успехом считаются: разделы дочитаны, вышло отведённое время, квартиры пишет парсер заявок, до уже известных
 * дошли. Замок занят полным обходом (null при живом источнике): работа идёт рядом, это тоже не сбой.
 */
const SOMON_FINE = new Set<string>(["skipped_monitor", "deadline", "page_limit"]);
const PAYDO_FINE = new Set<string>(["caught_up", "deadline", "page_limit", "lock_lost"]);

function badSections(sections: ReadonlyArray<{ section: string; stopReason?: string }>, fine: ReadonlySet<string>): string | null {
  const bad = sections.filter((s) => s.stopReason && !fine.has(s.stopReason));
  return bad.length ? bad.map((s) => `${s.section}: ${s.stopReason}`).join("; ") : null;
}

export function somonIncrementalFailure(stats: SomonIncrementalStats | null, sourceStopped: boolean): string | null {
  if (!stats) return sourceStopped ? "источник Somon остановлен, объявления не собираются" : null;
  return badSections(stats.sections, SOMON_FINE);
}

export function paydoIncrementalFailure(stats: IncrementalStats | null): string | null {
  return stats ? badSections(stats.sections, PAYDO_FINE) : null;
}
