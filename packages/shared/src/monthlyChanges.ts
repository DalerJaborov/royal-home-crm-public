/**
 * МЕСЯЦ ЗАКРЫТ, А ДАННЫЕ ПОПРАВИЛИ (25.12.2026).
 *
 * Отчёт за закрытый месяц, начиная с декабря 2026, это снимок 1-го числа целиком: воронка, люди и деньги из
 * одного дня. Снимок не меняется, а поправки после закрытия идут строкой «Изменилось после закрытия: ...».
 * У отчётов раньше декабря 2026 деньги живые, как в «Финансах», и этой строки нет (lib/monthlyReport.ts на сервере).
 * Одно правило на экран отчётов, сервер и тесты.
 */
import { toCents } from "./money.js";
import { dealsWithoutRateText, type DealsWithoutRate } from "./dealMoney.js";

export interface MonthlyChange {
  key: string;
  label: string;
  unit: "tjs" | "count";
  /** Как было при закрытии. null: при закрытии это число не записывали. */
  was: number | null;
  now: number;
}

/** Нынешние цифры закрытого месяца, той же функцией, что «Финансы». */
export interface MonthlyLiveFacts {
  commission: number;
  expenses: number;
  profit: number;
  dealsCompleted: number;
  agents: { agentId: string; deals: number; commission: number }[];
  dealsWithoutRate: DealsWithoutRate;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function monthlyChangesAfterClose(snapshot: Record<string, unknown>, live: MonthlyLiveFacts): MonthlyChange[] {
  const out: MonthlyChange[] = [];
  const compare = (key: string, label: string, unit: MonthlyChange["unit"], was: number | null, now: number) => {
    if (was === null ? unit === "tjs" : toCents(was) !== toCents(now)) out.push({ key, label, unit, was, now });
  };
  compare("dealsCompleted", "сделок", "count", num(snapshot.dealsCompleted), live.dealsCompleted);
  compare("commission", "комиссия", "tjs", num(snapshot.commission), live.commission);
  compare("expenses", "расходы", "tjs", num(snapshot.expenses), live.expenses);
  compare("profit", "прибыль компании", "tjs", num(snapshot.profit), live.profit);
  const now = new Map(live.agents.map((a) => [a.agentId, a]));
  // Только люди из снимка: кого в отчёте не было, того видно по итогу сделок и комиссии.
  for (const row of Array.isArray(snapshot.agents) ? (snapshot.agents as Record<string, unknown>[]) : []) {
    if (!row || typeof row.agentId !== "string") continue;
    const cur = now.get(row.agentId) ?? { deals: 0, commission: 0 };
    const name = typeof row.fullName === "string" ? row.fullName : "агент";
    if (num(row.deals) !== null) compare(`agent:${row.agentId}:deals`, `${name}, сделок`, "count", num(row.deals), cur.deals);
    if (num(row.commission) !== null) compare(`agent:${row.agentId}:commission`, `${name}, комиссия`, "tjs", num(row.commission), cur.commission);
  }
  return out;
}

/** «расходы: было 8 786,32 с., стало 16 608,32 с.» */
export function monthlyChangeText(c: MonthlyChange, money: (amount: number) => string): string {
  const show = (v: number) => (c.unit === "tjs" ? money(v) : String(v));
  return c.was === null ? `${c.label}: при закрытии не записана, сейчас ${show(c.now)}` : `${c.label}: было ${show(c.was)}, стало ${show(c.now)}`;
}

/** Сделки, которые не вошли в суммы закрытого месяца (доллары без курса). */
export function monthlyWithoutRateText(metrics: { dealsWithoutRate?: DealsWithoutRate | null }): string | null {
  return dealsWithoutRateText(metrics.dealsWithoutRate);
}
