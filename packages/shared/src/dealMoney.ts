/**
 * ДЕНЬГИ ЗАКРЫТОЙ СДЕЛКИ: КУРС И ВЫПЛАТА АГЕНТУ, ОДНО ПРАВИЛО НА CRM (25.12.2026).
 *
 * 1. КУРС. Комиссия хранится в валюте сделки, отчёты в сомони. До 25.12.2026 закрытую долларовую сделку
 *    переводили по СЕГОДНЯШНЕМУ курсу, и прошлые месяцы менялись вслед за ним. Теперь курс записывается в
 *    сделку при закрытии (Deal.exchangeRate). Доллары без курса в сумму НЕ попадают: отчёт называет их
 *    отдельной строкой, а не считает по чужому дню.
 *
 * 2. ВЫПЛАТА. «Выплачено» это дата И выданная сумма. Доля сделки может поменяться после выплаты, поэтому
 *    долг и переплата = доля сейчас минус выдано. У старых отметок суммы нет: так и говорим.
 *
 * Открытые сделки (прогноз, доска) это правило не касается: у них курса закрытия ещё нет.
 */
import { centsToTjs, fromCents, toCents } from "./money.js";

type Numeric = unknown;

export interface ClosedDealRateFacts {
  currency: string | null | undefined;
  exchangeRate?: Numeric;
}

/** Сделка в долларах, у которой при закрытии курс не записан. */
export function dealRateMissing(deal: ClosedDealRateFacts): boolean {
  return deal.currency === "USD" && !(Number(deal.exchangeRate ?? 0) > 0);
}

/** Сотые валюты закрытой сделки → сотые сомони по курсу закрытия. null: доллары без записанного курса. */
export function closedDealCentsToTjs(deal: ClosedDealRateFacts, cents: number): number | null {
  if (dealRateMissing(deal)) return null;
  return centsToTjs(cents, deal.currency, Number(deal.exchangeRate ?? 1));
}

/** Сумма закрытой сделки → сомони по курсу закрытия. null: доллары без записанного курса. */
export function closedDealAmountTjs(deal: ClosedDealRateFacts, amount: Numeric): number | null {
  const cents = closedDealCentsToTjs(deal, toCents(amount));
  return cents === null ? null : fromCents(cents);
}

/** Сделки, которые в сомони не посчитаны: сколько их и сколько долларов в них. */
export interface DealsWithoutRate {
  count: number;
  usd: number;
}

/**
 * Итог по закрытым сделкам в сомони. Складываются целые сотые; сделки без курса идут отдельно и в сумму не
 * входят. `count` в строке нужен для уже сгруппированных строк (groupBy): сколько сделок в ней сложено.
 */
export function sumClosedDealsCents<T extends ClosedDealRateFacts>(
  rows: readonly T[],
  amountOf: (row: T) => Numeric,
  countOf: (row: T) => number = () => 1,
): { cents: number; withoutRate: DealsWithoutRate } {
  let cents = 0;
  let count = 0;
  let usdCents = 0;
  for (const row of rows) {
    const own = toCents(amountOf(row));
    const tjs = closedDealCentsToTjs(row, own);
    if (tjs === null) {
      count += countOf(row);
      usdCents += own;
    } else cents += tjs;
  }
  return { cents, withoutRate: { count, usd: fromCents(usdCents) } };
}

/** Тот же итог сразу в сомони: для отчётов, которым сотые не нужны. */
export function sumClosedDealsTjs<T extends ClosedDealRateFacts>(
  rows: readonly T[],
  amountOf: (row: T) => Numeric,
  countOf?: (row: T) => number,
): { tjs: number; withoutRate: DealsWithoutRate } {
  const { cents, withoutRate } = sumClosedDealsCents(rows, amountOf, countOf);
  return { tjs: fromCents(cents), withoutRate };
}

/** «2 сделки на $3 000 без записанного курса» — подпись под суммой; null, если таких нет. */
export function dealsWithoutRateText(w: DealsWithoutRate | null | undefined): string | null {
  if (!w || w.count <= 0) return null;
  const n = w.count % 100;
  const d = w.count % 10;
  const word = n >= 11 && n <= 14 ? "сделок" : d === 1 ? "сделка" : d >= 2 && d <= 4 ? "сделки" : "сделок";
  const usd = w.usd.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  return `Не посчитано: ${w.count} ${word} на $${usd}. Курс доллара при закрытии не записан, укажите его в сделке.`;
}

export interface DealPayoutFacts extends ClosedDealRateFacts {
  annulledAt?: Date | string | null;
  /** Доля агента сделки сейчас. */
  commissionRealtorAmount?: Numeric;
  realtorPayoutAt?: Date | string | null;
  realtorPayoutAmount?: Numeric;
  realtorPayoutCurrency?: string | null;
}

export type DealPayoutStatus =
  /** Выплачивать нечего: доли нет или она нулевая. */
  | "NOTHING"
  | "UNPAID"
  | "PAID"
  /** Отметка старая, сумма не записана. */
  | "AMOUNT_UNKNOWN"
  /** Доля выросла после выплаты: должны ещё. */
  | "DUE_MORE"
  /** Доля уменьшилась после выплаты: переплата. */
  | "OVERPAID"
  /** Сделка аннулирована после выплаты: агент должен вернуть. */
  | "MUST_RETURN";

export interface DealPayoutState {
  status: DealPayoutStatus;
  currency: string;
  shareCents: number;
  /** Выдано, в валюте сделки. null: сумма не записана (или её нельзя перевести без курса). */
  paidCents: number | null;
  /** Разница: «должны ещё», «переплата» или «вернуть», всегда положительная. null: сумма неизвестна. */
  diffCents: number | null;
}

/** Выданное в валюте сделки. Валюту сделки после выплаты могли исправить: переводим по курсу этой же сделки. */
function paidInDealCurrency(d: DealPayoutFacts): number | null {
  if (d.realtorPayoutAmount === null || d.realtorPayoutAmount === undefined) return null;
  const cents = toCents(d.realtorPayoutAmount);
  const paidCurrency = d.realtorPayoutCurrency ?? d.currency;
  if (paidCurrency === d.currency || cents === 0) return cents;
  const rate = Number(d.exchangeRate ?? 0);
  if (!(rate > 0)) return null;
  return Math.round(d.currency === "USD" ? cents / rate : cents * rate);
}

export function dealPayoutState(d: DealPayoutFacts): DealPayoutState {
  const shareCents = toCents(d.commissionRealtorAmount);
  const base = { currency: d.currency ?? "TJS", shareCents };
  if (!d.realtorPayoutAt) {
    return { ...base, status: shareCents > 0 && !d.annulledAt ? "UNPAID" : "NOTHING", paidCents: 0, diffCents: null };
  }
  const paidCents = paidInDealCurrency(d);
  if (d.annulledAt) {
    if (paidCents === 0) return { ...base, status: "NOTHING", paidCents, diffCents: null };
    return { ...base, status: "MUST_RETURN", paidCents, diffCents: paidCents };
  }
  if (paidCents === null) return { ...base, status: "AMOUNT_UNKNOWN", paidCents, diffCents: null };
  // Перевод валюты округляется до сотой: разница в одну сотую после него не долг.
  const slack = d.realtorPayoutCurrency && d.realtorPayoutCurrency !== d.currency ? 1 : 0;
  const diff = shareCents - paidCents;
  if (Math.abs(diff) <= slack) return { ...base, status: "PAID", paidCents, diffCents: null };
  return { ...base, status: diff > 0 ? "DUE_MORE" : "OVERPAID", paidCents, diffCents: Math.abs(diff) };
}

/** Короткая подпись состояния выплаты, одна на экраны, документ и помощницу. `money` печатает сумму в валюте. */
export function dealPayoutText(state: DealPayoutState, money: (amount: number, currency: string) => string): string {
  const sum = (cents: number | null) => (cents === null ? "" : money(fromCents(cents), state.currency));
  switch (state.status) {
    case "NOTHING": return "выплачивать нечего";
    case "UNPAID": return `не выплачено, к выплате ${sum(state.shareCents)}`;
    case "PAID": return `выплачено ${sum(state.paidCents)}`;
    case "AMOUNT_UNKNOWN": return "выплачено, сумма не записана";
    case "DUE_MORE": return `выплачено ${sum(state.paidCents)}, должны ещё ${sum(state.diffCents)}`;
    case "OVERPAID": return `выплачено ${sum(state.paidCents)}, переплата ${sum(state.diffCents)}`;
    case "MUST_RETURN":
      return state.diffCents === null
        ? "сделка аннулирована, агент должен вернуть выплату, сумма не записана"
        : `сделка аннулирована, агент должен вернуть ${sum(state.diffCents)}`;
  }
}

const sumsByCurrency = (rows: { currency: string; cents: number }[], money: (amount: number, currency: string) => string): string | null => {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.currency, (by.get(r.currency) ?? 0) + r.cents);
  const parts = [...by].filter(([, cents]) => cents > 0).map(([currency, cents]) => money(fromCents(cents), currency));
  return parts.length ? parts.join(" и ") : null;
};

/** Выплаты одного агента за месяц одной строкой, для «Финансов» и документа. Валюты не смешиваются. */
export function agentPayoutsText(states: readonly DealPayoutState[], money: (amount: number, currency: string) => string): string {
  const rows = states.filter((s) => s.status !== "NOTHING");
  if (!rows.length) return "";
  const paid = rows.filter((s) => s.status !== "UNPAID").length;
  const due = sumsByCurrency(
    rows.flatMap((s) => (s.status === "UNPAID" ? [{ currency: s.currency, cents: s.shareCents }] : s.status === "DUE_MORE" ? [{ currency: s.currency, cents: s.diffCents ?? 0 }] : [])),
    money,
  );
  const over = sumsByCurrency(rows.flatMap((s) => (s.status === "OVERPAID" ? [{ currency: s.currency, cents: s.diffCents ?? 0 }] : [])), money);
  const unknown = rows.filter((s) => s.status === "AMOUNT_UNKNOWN").length;
  return [
    paid === 0 ? "не выплачено" : paid === rows.length ? "выплачено" : `выплачено ${paid} из ${rows.length}`,
    due && (paid === rows.length ? `должны ещё ${due}` : `к выплате ${due}`),
    over && `переплата ${over}`,
    unknown > 0 && (unknown === rows.length ? "сумма не записана" : `сумма не записана у ${unknown} из ${rows.length}`),
  ].filter(Boolean).join(", ");
}
