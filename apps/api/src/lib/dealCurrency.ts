/**
 * ВАЛЮТА СДЕЛКИ ИДЁТ ЗА ВАЛЮТОЙ ОБЪЕКТА ТОЛЬКО С ПОДТВЕРЖДЕНИЯ (25.12.2026, аудит CRM часть 3, №1 и №9.3).
 *
 * Сделка запоминает валюту объекта в момент создания. Валюту объекта можно было исправить позже, а сделка
 * оставалась в старой: комиссия $2 148 печаталась как 2 148 сомони, и закрывалась так же.
 *
 * Теперь две двери пишут валюту объекта (карточка и заявка на цену), и обе проверяют живую сделку ЭТОЙ
 * функцией внутри своей транзакции, под замком строки объекта. Молчаливого пересчёта нет: без подтверждения
 * отказ с числами «было, станет». Закрытую сделку объект не трогает: её валюту правит changeDealCurrencyFor.
 * Тот же вопрос задаётся, когда отменённую сделку возвращают в работу, а объект за это время сменил валюту.
 *
 * ЦЕНА ПРОДАЖИ И ДОЛИ, ВПИСАННЫЕ РУКАМИ, в другую валюту не переезжают: 1 200 сомони агенту стали бы 1 200
 * долларами. Они стираются, а сделка, ждавшая одобрения, возвращается на доработку, как обычный возврат.
 */
import { COMMISSION_TOTAL_PERCENT, type Currency } from "@royal-home/shared";
import type { Request } from "express";
import type { TxClient } from "../db.js";
import { sendPushToAgent } from "../push.js";
import { logAudit } from "./audit.js";
import { publishDealUpdated } from "./livePublish.js";
import { fromCents, toCents } from "./money.js";
import { logTimeline } from "./timeline.js";

export const DEAL_CURRENCY_CONFIRM_CODE = "DEAL_CURRENCY_CONFIRM";

const WORDS: Record<string, string> = { USD: "долларах", TJS: "сомони" };
export const currencyWord = (currency: string) => WORDS[currency] ?? currency;

export interface DealCurrencyRecalc {
  dealId: string;
  clientId: string;
  agentId: string;
  stage: string;
  before: { commissionAmount: number | null; currency: Currency };
  after: { commissionAmount: number | null; currency: Currency };
  /** Вписанные руками суммы, которые сотрутся. null: их не было. */
  was: { soldPrice: number | null; commissionRealtorAmount: number | null; commissionCompanyAmount: number | null } | null;
  /** Сделка ждала одобрения и возвращается агенту на доработку. */
  returnedForRevision: boolean;
}

/** Живая сделка по объекту в другой валюте: нужна явная отметка «пересчитать сделку» либо отказ. */
export class DealCurrencyError extends Error {
  constructor(message: string, readonly recalc: DealCurrencyRecalc | null) {
    super(message);
    this.name = "DealCurrencyError";
  }
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

interface DealMoneyRow {
  id: string;
  clientId: string;
  agentId: string;
  stage: string;
  currency: Currency;
  commissionAmount: unknown;
  commissionPercent: unknown;
  soldPrice: unknown;
  commissionRealtorAmount: unknown;
  commissionCompanyAmount: unknown;
}

/** Что станет со сделкой в новой валюте: одно правило на смену валюты объекта и на возврат отменённой. */
export function planDealCurrency(deal: DealMoneyRow, target: { currency: Currency; price: unknown; priceChanged: boolean }) {
  const handEntered = num(deal.soldPrice) !== null || num(deal.commissionRealtorAmount) !== null || num(deal.commissionCompanyAmount) !== null;
  const returnedForRevision = deal.stage === "PENDING_APPROVAL";
  // Цена осталась той же цифрой: ошиблись только валютой, и комиссия остаётся той же цифрой.
  // Поменялась и цена: комиссия берётся тем же процентом от новой цены.
  const percent = Number(deal.commissionPercent ?? COMMISSION_TOTAL_PERCENT);
  const clears = handEntered || returnedForRevision;
  const commissionAmount = clears ? null
    : target.priceChanged ? fromCents(Math.round((toCents(target.price) * percent) / 100))
    : num(deal.commissionAmount);
  const recalc: DealCurrencyRecalc = {
    dealId: deal.id,
    clientId: deal.clientId,
    agentId: deal.agentId,
    stage: returnedForRevision ? "CONTRACT_SIGNED" : deal.stage,
    before: { commissionAmount: num(deal.commissionAmount), currency: deal.currency },
    after: { commissionAmount, currency: target.currency },
    was: handEntered
      ? { soldPrice: num(deal.soldPrice), commissionRealtorAmount: num(deal.commissionRealtorAmount), commissionCompanyAmount: num(deal.commissionCompanyAmount) }
      : null,
    returnedForRevision,
  };
  const data = {
    currency: target.currency,
    ...(clears
      ? { soldPrice: null, commissionAmount: null, commissionRealtorAmount: null, commissionCompanyAmount: null }
      : target.priceChanged ? { commissionAmount, commissionPercent: percent } : {}),
    ...(returnedForRevision ? { stage: "CONTRACT_SIGNED" as const, reservationExpiredAt: null } : {}),
  };
  const warning = returnedForRevision
    ? ` Она ждёт одобрения: цена продажи и доли, вписанные в ${currencyWord(deal.currency)}, сотрутся, и сделка вернётся агенту на доработку.`
    : handEntered ? ` Цена продажи и доли, вписанные в ${currencyWord(deal.currency)}, сотрутся: их впишут заново.` : "";
  return { recalc, data, warning };
}

/** После записи: журнал, доска сделок и, если сделка вернулась на доработку, слово её агенту. */
export function announceDealCurrencyRecalc(req: Pick<Request, "agent">, recalc: DealCurrencyRecalc, propertyId: string, reason: string) {
  logAudit(req, "DEAL_CURRENCY_CHANGE", "Deal", recalc.dealId, {
    propertyId, reason, before: recalc.before, after: recalc.after,
    ...(recalc.was ? { was: recalc.was } : {}),
    ...(recalc.returnedForRevision ? { returnedForRevision: true } : {}),
  });
  if (!recalc.returnedForRevision) return;
  const actorId = req.agent!.id;
  publishDealUpdated({ dealId: recalc.dealId, clientId: recalc.clientId, agentId: recalc.agentId, stage: recalc.stage, actorId });
  if (actorId === recalc.agentId) return;
  sendPushToAgent(recalc.agentId, {
    title: "🔄 Сделка возвращена на доработку",
    body: `У объекта исправили валюту. Впишите цену продажи и комиссию в ${currencyWord(recalc.after.currency)} и отправьте сделку ещё раз.`,
    url: "/deals",
    tag: `deal-${recalc.dealId}`,
  }).catch((err) => console.error("[push] возврат сделки после смены валюты:", err));
}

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
    actorId: string;
    /** Право закрывать сделки: вернуть отправленную на одобрение может только руководитель. */
    canReturnForRevision: boolean;
  },
): Promise<DealCurrencyRecalc | null> {
  if (input.before.currency === input.after.currency) return null;
  const deal = await tx.deal.findFirst({
    where: { propertyId: input.propertyId, stage: { notIn: ["COMPLETED", "CANCELLED"] } },
    select: {
      id: true, clientId: true, agentId: true, stage: true, version: true, currency: true, commissionAmount: true, commissionPercent: true,
      soldPrice: true, commissionRealtorAmount: true, commissionCompanyAmount: true,
    },
  });
  if (!deal || deal.currency === input.after.currency) return null;

  if (deal.stage === "PENDING_APPROVAL" && !input.canReturnForRevision) {
    throw new DealCurrencyError("Сделка по объекту ждёт одобрения руководителя. Валюту сейчас может поменять только он.", null);
  }
  const priceChanged = toCents(input.before.price) !== toCents(input.after.price);
  const { recalc, data, warning } = planDealCurrency(deal, { currency: input.after.currency, price: input.after.price, priceChanged });
  if (!input.confirmed) {
    throw new DealCurrencyError(
      `По объекту идёт сделка в ${currencyWord(deal.currency)}. Подтвердите, что и сделка должна быть в ${currencyWord(input.after.currency)}.${warning}`,
      recalc,
    );
  }
  const written = await tx.deal.updateMany({
    where: { id: deal.id, stage: deal.stage, version: deal.version },
    data: { ...data, version: { increment: 1 } },
  });
  if (written.count !== 1) throw new DealCurrencyError("Сделку по объекту только что изменили. Обновите страницу и повторите.", null);
  if (recalc.returnedForRevision) {
    // Как обычный возврат: срок брони заново, иначе таймер отменит сделку раньше, чем агент её поправит.
    await tx.property.updateMany({ where: { id: input.propertyId, status: "RESERVED" }, data: { reservedAt: new Date() } });
    await logTimeline({
      clientId: deal.clientId, actor: { kind: "agent", agentId: input.actorId }, propertyId: input.propertyId, type: "SYSTEM",
      notes: "Сделка возвращена на доработку: у объекта исправили валюту", tx,
    });
  }
  return recalc;
}
