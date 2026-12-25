/**
 * ВАЛЮТА СДЕЛКИ ИДЁТ ЗА ВАЛЮТОЙ ОБЪЕКТА ТОЛЬКО С ПОДТВЕРЖДЕНИЯ (25.12.2026, аудит CRM часть 3, №1 и №9.3).
 *
 * Сделка запоминает валюту объекта в момент создания. Валюту объекта можно было исправить позже, а сделка
 * оставалась в старой: комиссия $2 148 печаталась как 2 148 сомони, и закрывалась так же.
 *
 * Теперь две двери пишут валюту объекта (карточка и заявка на цену), и обе проверяют живую сделку ЭТОЙ
 * функцией внутри своей транзакции, под замком строки объекта. Молчаливого пересчёта нет: без подтверждения
 * отказ с числами «было, станет». Закрытую сделку объект не трогает: её валюту правит changeDealCurrencyFor.
 */
import { COMMISSION_TOTAL_PERCENT, type Currency } from "@royal-home/shared";
import type { TxClient } from "../db.js";
import { fromCents, toCents } from "./money.js";

export const DEAL_CURRENCY_CONFIRM_CODE = "DEAL_CURRENCY_CONFIRM";

const WORDS: Record<string, string> = { USD: "долларах", TJS: "сомони" };
export const currencyWord = (currency: string) => WORDS[currency] ?? currency;

export interface DealCurrencyRecalc {
  dealId: string;
  agentId: string;
  stage: string;
  before: { commissionAmount: number | null; currency: Currency };
  after: { commissionAmount: number | null; currency: Currency };
}

/** Живая сделка по объекту в другой валюте: нужна явная отметка «пересчитать сделку» либо отказ. */
export class DealCurrencyError extends Error {
  constructor(message: string, readonly recalc: DealCurrencyRecalc | null) {
    super(message);
    this.name = "DealCurrencyError";
  }
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/**
 * Вызывать ПОСЛЕ записи объекта, в той же транзакции: строка объекта уже заперта, новая сделка по нему
 * не создастся со старой валютой. Возвращает пересчёт для журнала или null, если менять нечего.
 */
export async function syncOpenDealCurrency(
  tx: TxClient,
  input: {
    propertyId: string;
    before: { price: unknown; currency: Currency };
    after: { price: unknown; currency: Currency };
    confirmed: boolean;
  },
): Promise<DealCurrencyRecalc | null> {
  if (input.before.currency === input.after.currency) return null;
  const deal = await tx.deal.findFirst({
    where: { propertyId: input.propertyId, stage: { notIn: ["COMPLETED", "CANCELLED"] } },
    select: {
      id: true, agentId: true, stage: true, version: true, currency: true, commissionAmount: true, commissionPercent: true,
      soldPrice: true, commissionRealtorAmount: true, commissionCompanyAmount: true,
    },
  });
  if (!deal || deal.currency === input.after.currency) return null;

  const priceChanged = toCents(input.before.price) !== toCents(input.after.price);
  const handEntered = deal.soldPrice !== null || deal.commissionRealtorAmount !== null || deal.commissionCompanyAmount !== null;
  if (priceChanged && handEntered) {
    throw new DealCurrencyError(
      "По объекту есть сделка, в которой уже вписаны цена продажи и комиссия. Верните её на доработку, потом меняйте валюту вместе с ценой.",
      null,
    );
  }
  // Цена осталась той же цифрой: ошиблись только валютой, и суммы сделки остаются теми же цифрами.
  // Поменялась и цена: комиссия берётся тем же процентом от новой цены.
  const percent = Number(deal.commissionPercent ?? COMMISSION_TOTAL_PERCENT);
  const commissionAmount = priceChanged ? fromCents(Math.round((toCents(input.after.price) * percent) / 100)) : num(deal.commissionAmount);
  const recalc: DealCurrencyRecalc = {
    dealId: deal.id,
    agentId: deal.agentId,
    stage: deal.stage,
    before: { commissionAmount: num(deal.commissionAmount), currency: deal.currency },
    after: { commissionAmount, currency: input.after.currency },
  };
  if (!input.confirmed) {
    throw new DealCurrencyError(
      `По объекту идёт сделка в ${currencyWord(deal.currency)}. Подтвердите, что и сделка должна быть в ${currencyWord(input.after.currency)}.`,
      recalc,
    );
  }
  const written = await tx.deal.updateMany({
    where: { id: deal.id, stage: deal.stage, version: deal.version },
    data: {
      currency: input.after.currency,
      ...(priceChanged ? { commissionAmount, commissionPercent: percent } : {}),
      version: { increment: 1 },
    },
  });
  if (written.count !== 1) throw new DealCurrencyError("Сделку по объекту только что изменили. Обновите страницу и повторите.", null);
  return recalc;
}
