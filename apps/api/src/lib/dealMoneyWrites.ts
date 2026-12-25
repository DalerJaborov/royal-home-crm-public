/**
 * ПРАВКИ ДЕНЕГ СДЕЛКИ ПОСЛЕ ФАКТА (25.12.2026): валюта и курс, расчёт разницы по выплате, снятие отметки.
 *
 * Часть одной двери записи сделки (lib/dealWrites.ts): роуты только зовут эти функции. У каждой три опоры:
 * право на сервере, причина или явная версия, условие в самой записи. Второе нажатие получает 409 и ничего не
 * меняет. Правила «сколько должны» и «по какому курсу» — packages/shared/src/dealMoney.ts.
 */
import { dealCurrencySchema, dealPayoutSettleSchema, dealPayoutState, dealPayoutUndoSchema, type DealPayoutStatus } from "@royal-home/shared";
import { foreignDealWriteDenied, can, scopeDealsToOwnAgent } from "../auth/middleware.js";
import { prisma } from "../db.js";
import type { Deal } from "../generated/prisma/client.js";
import { logAudit } from "./audit.js";
import { canSetCommission, type DealActor, type DealWriteFailure } from "./dealWrites.js";
import { currencyWord } from "./dealCurrency.js";
import { describeError } from "./describeError.js";
import { monthKeyOfInstant } from "./dealPayouts.js";
import { upsertSalaryExpenses } from "./financeAutomation.js";
import { fromCents } from "./money.js";
import { logSystemError } from "./systemError.js";

const fail = (status: number, error: string, extra: Record<string, unknown> = {}): DealWriteFailure => ({ ok: false, status, body: { error, ...extra } });
const STALE = "Сделку только что изменили. Обновите страницу и проверьте суммы.";
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** Строка «Зарплата из сделок» прошлого месяца догоняет правку; текущий месяц соберёт ночной тик. */
async function refreshSalaryRow(deal: { id: string; closedAt: Date | null }) {
  if (!deal.closedAt) return;
  const month = monthKeyOfInstant(deal.closedAt);
  if (month >= monthKeyOfInstant(new Date())) return;
  try {
    await upsertSalaryExpenses(month);
  } catch (err) {
    void logSystemError("api", `Зарплатная строка после правки валюты сделки ${deal.id} не обновлена: ${describeError(err)}`);
  }
}

/**
 * POST /deals/:id/currency: сделку записали не в той валюте (или у долларовой не записан курс закрытия).
 * Цифры сумм остаются прежними, меняется валюта: доли в сделке делить заново не нужно. Другие цифры правятся
 * обычной правкой сделки. Закрытая — директор или администратор (finance.manage); живая — кто задаёт комиссию.
 */
export async function changeDealCurrencyFor(
  req: DealActor,
  dealId: string,
  body: unknown,
): Promise<DealWriteFailure | { ok: true; status: 200; deal: Deal }> {
  const existing = await prisma.deal.findUnique({ where: { id: dealId } });
  if (!existing) return fail(404, "Сделка не найдена");
  const ownAgentId = scopeDealsToOwnAgent(req);
  if (ownAgentId && existing.agentId !== ownAgentId) return fail(403, "Недостаточно прав");
  const denied = foreignDealWriteDenied(req, existing, ownAgentId);
  if (denied) return fail(403, denied);
  const closed = existing.stage === "COMPLETED";
  if (closed ? !can(req, "finance.manage") : !canSetCommission(req)) {
    return fail(403, closed ? "Валюту закрытой сделки меняет только директор" : "Валюту сделки меняет руководитель");
  }
  if (existing.stage === "CANCELLED") return fail(409, "Сделка отменена, валюту у неё не меняют");

  const parsed = dealCurrencySchema.safeParse(body);
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "Неверные данные", { details: parsed.error.flatten() });
  const { currency, reason, version, exchangeRate } = parsed.data;
  if (version !== existing.version) return fail(409, STALE);
  // Курс «на день закрытия» человек называет сам: сегодняшний за прошлый месяц молча не подставляем.
  if (closed && currency === "USD" && exchangeRate === undefined) {
    return fail(400, "Укажите курс доллара на день закрытия сделки", { code: "RATE_REQUIRED" });
  }
  const rate = closed && currency === "USD" ? exchangeRate! : undefined;
  if (existing.currency === currency && (rate === undefined || Number(existing.exchangeRate ?? 0) === rate)) {
    return fail(409, `Сделка уже в ${currencyWord(currency)}, менять нечего`);
  }

  const written = await prisma.deal.updateMany({
    where: { id: existing.id, stage: existing.stage, version },
    data: { currency, ...(rate !== undefined ? { exchangeRate: rate } : {}), version: { increment: 1 } },
  });
  if (written.count !== 1) return fail(409, STALE);
  const deal = await prisma.deal.findUniqueOrThrow({ where: { id: existing.id } });

  logAudit(req, "DEAL_CURRENCY_CHANGE", "Deal", deal.id, {
    reason,
    before: { currency: existing.currency, exchangeRate: num(existing.exchangeRate), commissionAmount: num(existing.commissionAmount) },
    after: { currency: deal.currency, exchangeRate: num(deal.exchangeRate), commissionAmount: num(deal.commissionAmount) },
    closed,
  });
  if (closed) await refreshSalaryRow(deal);
  return { ok: true, status: 200, deal };
}

const PAYOUT_SELECT = {
  id: true, agentId: true, stage: true, version: true, currency: true, exchangeRate: true, annulledAt: true, commissionRealtorAmount: true,
  realtorPayoutAt: true, realtorPayoutById: true, realtorPayoutNote: true, realtorPayoutAmount: true, realtorPayoutCurrency: true, realtorPayoutToId: true,
} as const;

const NOT_FINANCE = "Выплаты отмечает только директор";

/** POST /deals/:id/payout/settle: разницу закрыли — доплатили агенту либо он вернул лишнее. */
export async function settleDealPayoutFor(
  req: DealActor,
  dealId: string,
  body: unknown,
): Promise<DealWriteFailure | { ok: true; status: 200; settled: { id: string; status: DealPayoutStatus; amount: number; currency: string } }> {
  if (!can(req, "finance.manage")) return fail(403, NOT_FINANCE);
  const parsed = dealPayoutSettleSchema.safeParse(body);
  if (!parsed.success) return fail(400, "Неверные данные", { details: parsed.error.flatten() });
  const deal = await prisma.deal.findUnique({ where: { id: dealId }, select: PAYOUT_SELECT });
  if (!deal) return fail(404, "Сделка не найдена");
  if (deal.version !== parsed.data.version) return fail(409, STALE);
  const state = dealPayoutState(deal);
  if (state.status !== "DUE_MORE" && state.status !== "OVERPAID" && state.status !== "MUST_RETURN") {
    return fail(409, "Разницы по выплате нет, рассчитываться не за что");
  }
  // Аннулированная: деньги вернулись, на руках у агента ничего. Иначе выдано ровно столько, сколько доля сейчас.
  const amount = state.status === "MUST_RETURN" ? 0 : fromCents(state.shareCents);
  const written = await prisma.deal.updateMany({
    where: { id: deal.id, version: deal.version, realtorPayoutAt: { not: null } },
    data: { realtorPayoutAmount: amount, realtorPayoutCurrency: deal.currency, version: { increment: 1 } },
  });
  if (written.count !== 1) return fail(409, STALE);
  logAudit(req, "DEAL_PAYOUT_SETTLE", "Deal", deal.id, {
    kind: state.status,
    difference: state.diffCents === null ? null : fromCents(state.diffCents),
    currency: deal.currency,
    before: { amount: num(deal.realtorPayoutAmount), currency: deal.realtorPayoutCurrency },
    after: { amount, currency: deal.currency },
    agentId: deal.realtorPayoutToId ?? deal.agentId,
  });
  return { ok: true, status: 200, settled: { id: deal.id, status: state.status, amount, currency: deal.currency } };
}

/** POST /deals/:id/payout/undo: отметку поставили по ошибке. Причина обязательна, прежняя отметка остаётся в журнале. */
export async function undoDealPayoutFor(
  req: DealActor,
  dealId: string,
  body: unknown,
): Promise<DealWriteFailure | { ok: true; status: 200; undone: { id: string } }> {
  if (!can(req, "finance.manage")) return fail(403, "Снять отметку о выплате может только директор");
  const parsed = dealPayoutUndoSchema.safeParse(body);
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "Неверные данные", { details: parsed.error.flatten() });
  const deal = await prisma.deal.findUnique({ where: { id: dealId }, select: PAYOUT_SELECT });
  if (!deal) return fail(404, "Сделка не найдена");
  if (!deal.realtorPayoutAt) return fail(409, "Отметки о выплате по этой сделке нет");
  if (parsed.data.version !== undefined && parsed.data.version !== deal.version) return fail(409, STALE);
  const written = await prisma.deal.updateMany({
    where: { id: deal.id, version: deal.version, realtorPayoutAt: { not: null } },
    data: {
      realtorPayoutAt: null, realtorPayoutById: null, realtorPayoutNote: null,
      realtorPayoutAmount: null, realtorPayoutCurrency: null, realtorPayoutToId: null,
      version: { increment: 1 },
    },
  });
  if (written.count !== 1) return fail(409, STALE);
  logAudit(req, "DEAL_PAYOUT_UNDO", "Deal", deal.id, {
    reason: parsed.data.reason,
    was: {
      at: deal.realtorPayoutAt.toISOString(), byId: deal.realtorPayoutById, note: deal.realtorPayoutNote,
      amount: num(deal.realtorPayoutAmount), currency: deal.realtorPayoutCurrency, toId: deal.realtorPayoutToId ?? deal.agentId,
    },
  });
  return { ok: true, status: 200, undone: { id: deal.id } };
}
