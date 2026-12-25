import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { dealPayoutState } from "@royal-home/shared";
import { can, requireAuth } from "../auth/middleware.js";
import { getDealPayout } from "../lib/dealDocumentsDb.js";
import { markDealPayoutFor, seesDealMoneyFor } from "../lib/dealWrites.js";
import { settleDealPayoutFor, undoDealPayoutFor } from "../lib/dealMoneyWrites.js";
import { fromCents } from "../lib/money.js";
import { agentPayoutsReport, payoutsReportAmounts } from "../lib/dealPayouts.js";

/**
 * Факт выплаты комиссии агенту-риелтору (Пачка 14, 11.09.2026, POST /deals/:id/payout).
 *
 * Отдельный файл от routes/deals.ts (брифинг требует не трогать общий файл больше
 * необходимого — его правит несколько пачек параллельно, см. Пачка 8). Колонки
 * `realtorPayoutAt`/`realtorPayoutById`/`realtorPayoutNote` читаются/пишутся через
 * lib/dealDocumentsDb.ts ($queryRaw/$executeRaw) — сгенерированный в этом worktree
 * Prisma Client их не знает, prisma generate запрещён (см. докстринг там).
 *
 * Право — `finance.manage` ИЛИ `deals.setCommission` (как в задании), сделка
 * обязана быть COMPLETED (нет смысла выплачивать за незакрытую сделку), и
 * выплата идемпотентна: повторный вызов на уже выплаченной сделке — 409, а не
 * тихая перезапись даты/автора.
 */
export const dealPayoutRouter = Router();

dealPayoutRouter.use(requireAuth);

const payoutsQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Месяц — ГГГГ-ММ").optional(),
});

/**
 * Кому сколько выплатить (10.11.2026): `?month=2026-10` — доли по сделкам,
 * закрытым в месяце; без месяца — всё невыплаченное за все месяцы. Правило —
 * lib/dealPayouts.ts (тот же источник, что строки «Зарплата из сделок»), его же
 * зовёт ИИ-помощница. Доли всей команды — finance.view (как деньги в Финансах);
 * без него — только свои доли.
 */
dealPayoutRouter.get("/payouts", async (req, res) => {
  const parsed = payoutsQuerySchema.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры запроса", details: parsed.error.flatten() });
  const scope = parsed.data.month ? { month: parsed.data.month } : { open: true as const };
  const report = await agentPayoutsReport(scope, can(req, "finance.view") ? {} : { agentId: req.agent!.id });
  res.json({ scope: parsed.data.month ?? "open", ...payoutsReportAmounts(report) });
});

/** Текущий статус выплаты — экрану «Финансы»/карточке сделки нечем иначе узнать
 *  realtorPayoutAt: основной GET /deals не знает этих колонок (см. докстринг
 *  выше про lib/dealDocumentsDb.ts). Владение — своя сделка либо deals.viewAll,
 *  тем же принципом, что у dealDocumentsRouter. */
dealPayoutRouter.get("/:id/payout", async (req, res) => {
  const deal = await prisma.deal.findUnique({ where: { id: req.params.id }, select: { id: true, agentId: true, stage: true, version: true, currency: true, exchangeRate: true, annulledAt: true, commissionRealtorAmount: true } });
  if (!deal) return res.status(404).json({ error: "Сделка не найдена" });
  if (!can(req, "deals.viewAll") && deal.agentId !== req.agent!.id) {
    return res.status(403).json({ error: "Недостаточно прав" });
  }
  const payout = await getDealPayout(deal.id);
  // Сумма доли — деньги сделки: видит тот же, кто видит их в самой сделке (seesDealMoneyFor).
  const state = seesDealMoneyFor(req, deal) ? dealPayoutState({ ...deal, ...payout }) : null;
  res.json({
    stage: deal.stage,
    version: deal.version,
    ...(state
      ? {
          status: state.status,
          currency: state.currency,
          exchangeRate: deal.exchangeRate === null ? null : Number(deal.exchangeRate),
          share: fromCents(state.shareCents),
          paid: state.paidCents === null ? null : fromCents(state.paidCents),
          difference: state.diffCents === null ? null : fromCents(state.diffCents),
        }
      : {}),
    realtorPayoutAt: payout?.realtorPayoutAt ?? null,
    realtorPayoutById: payout?.realtorPayoutById ?? null,
    realtorPayoutNote: payout?.realtorPayoutNote ?? null,
  });
});

dealPayoutRouter.post("/:id/payout", async (req, res) => {
  // Тело — одна дверь с ИИ-помощницей (lib/dealWrites.ts, markDealPayoutFor).
  const outcome = await markDealPayoutFor(req, req.params.id, req.body);
  if (!outcome.ok) return res.status(outcome.status).json(outcome.body);
  res.json(outcome.payout);
});

/** Разницу после правки сделки закрыли: доплатили агенту или он вернул лишнее (lib/dealMoneyWrites.ts). */
dealPayoutRouter.post("/:id/payout/settle", async (req, res) => {
  const outcome = await settleDealPayoutFor(req, req.params.id, req.body);
  if (!outcome.ok) return res.status(outcome.status).json(outcome.body);
  res.json(outcome.settled);
});

/** Снять ошибочную отметку: только с причиной, след остаётся в журнале. */
dealPayoutRouter.post("/:id/payout/undo", async (req, res) => {
  const outcome = await undoDealPayoutFor(req, req.params.id, req.body);
  if (!outcome.ok) return res.status(outcome.status).json(outcome.body);
  res.json(outcome.undone);
});
