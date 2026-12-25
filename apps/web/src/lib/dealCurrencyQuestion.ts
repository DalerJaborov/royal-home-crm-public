import { ApiError } from "./apiError";
import { formatMoney } from "./format";

interface Money { commissionAmount: number | null; currency: string }

/**
 * Сервер отказался менять валюту объекта, потому что по нему идёт сделка (409 DEAL_CURRENCY_CONFIRM): вопрос для
 * человека, с суммами «было, станет», если он их видит. null: это другая ошибка.
 */
export function dealCurrencyQuestion(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const data = err.data as { code?: string; before?: Money; after?: Money } | undefined;
  if (data?.code !== "DEAL_CURRENCY_CONFIRM") return null;
  const sum = (m?: Money) => (m && m.commissionAmount !== null ? formatMoney(m.commissionAmount, m.currency) : null);
  const [was, now] = [sum(data.before), sum(data.after)];
  return was && now ? `${err.message} Комиссия сделки была ${was}, станет ${now}.` : err.message;
}
