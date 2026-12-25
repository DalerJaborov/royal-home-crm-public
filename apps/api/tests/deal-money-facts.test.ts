import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { dealPayoutState } from "@royal-home/shared";
import { app } from "../src/app.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { prisma } from "../src/db.js";
import { DEAL_CURRENCY_CONFIRM_CODE } from "../src/lib/dealCurrency.js";
import { agentPayoutsReport } from "../src/lib/dealPayouts.js";
import { buildExpenseSummary } from "../src/lib/expenseQueries.js";
import { grantElevation } from "../src/lib/stepUp.js";
import { waitFor } from "./helpers/waitFor.js";

/**
 * ДЕНЬГИ СДЕЛКИ ПОСЛЕ ЗАКРЫТИЯ (25.12.2026): валюта, курс, выплата, закрытый месяц, стирание клиента.
 * Месяц теста далёкий (2031-05), чтобы чужие сделки общей базы в его суммы не попадали.
 */
const stamp = String(Date.now()).slice(-7);
const M = "2031-05";
const inMonth = new Date(`${M}-15T08:00:00Z`);
let directorId = "", managerId = "", agentId = "", districtId = "";
let director = "", manager = "", agent = "";
let savedRate: number | null = null;
const clients: string[] = [], properties: string[] = [], reports: string[] = [];

const as = (token: string) => ({
  get: (url: string) => request(app).get(`/api/v1${url}`).set("Authorization", `Bearer ${token}`),
  post: (url: string, body: object = {}) => request(app).post(`/api/v1${url}`).set("Authorization", `Bearer ${token}`).send(body),
  patch: (url: string, body: object) => request(app).patch(`/api/v1${url}`).set("Authorization", `Bearer ${token}`).send(body),
  del: (url: string) => request(app).delete(`/api/v1${url}`).set("Authorization", `Bearer ${token}`),
});
const setRate = (rate: number | null) => prisma.settings.update({ where: { id: "singleton" }, data: { usdToTjsRate: rate } });

async function makeDeal(data: Record<string, unknown> = {}, opts: { currency?: "TJS" | "USD"; trashed?: boolean } = {}) {
  const n = clients.length;
  const client = await prisma.client.create({
    data: { fullName: `Клиент денег ${stamp}-${n}`, phone: `+99291${stamp}${n}`, source: "WALK_IN", assignedAgentId: agentId, deletedAt: opts.trashed ? new Date() : null },
  });
  clients.push(client.id);
  const property = await prisma.property.create({
    data: {
      title: `Объект денег ${stamp}-${n}`, type: "APARTMENT", areaSqm: 50, price: 100000, currency: opts.currency ?? "TJS", districtId,
      address: "Проверочная, 1", condition: "GOOD", assignedAgentId: agentId, createdById: agentId, intakeAgentId: agentId,
    },
  });
  properties.push(property.id);
  const deal = await prisma.deal.create({
    data: { clientId: client.id, propertyId: property.id, agentId, currency: opts.currency ?? "TJS", ...data } as never,
  });
  return { deal, client, property };
}
/** Закрытая сделка месяца теста: комиссия 2 000, поровну агенту и компании. */
const closed = (over: Record<string, unknown> = {}, currency: "TJS" | "USD" = "TJS") =>
  makeDeal({ stage: "COMPLETED", closedAt: inMonth, soldPrice: 100000, commissionAmount: 2000, commissionRealtorAmount: 1000, commissionCompanyAmount: 1000, ...over }, { currency });
const read = (id: string) => prisma.deal.findUniqueOrThrow({ where: { id } });
const month = async () => (await buildExpenseSummary({ months: 1, through: M })).months.find((m) => m.month === M)!;
const audit = (action: string, id: string) => waitFor(() => prisma.auditLog.findFirst({ where: { action, entityId: id }, orderBy: { createdAt: "desc" } }), { label: action });

beforeAll(async () => {
  const before = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { usdToTjsRate: true } });
  savedRate = before.usdToTjsRate === null ? null : Number(before.usdToTjsRate);
  const make = async (role: "DIRECTOR" | "MANAGER" | "AGENT", i: number) =>
    (await prisma.agent.create({ data: { fullName: `${role} денег ${stamp}`, phone: `+9929${i}0${stamp}`, role, passwordHash: "x" } })).id;
  [directorId, managerId, agentId] = [await make("DIRECTOR", 1), await make("MANAGER", 2), await make("AGENT", 3)];
  director = signAccessToken({ sub: directorId, role: "DIRECTOR" });
  manager = signAccessToken({ sub: managerId, role: "MANAGER" });
  agent = signAccessToken({ sub: agentId, role: "AGENT" });
  grantElevation(directorId);
  districtId = (await prisma.district.create({ data: { name: `Район денег ${stamp}` } })).id;
});

async function wipe() {
  await prisma.monthlyReport.deleteMany({ where: { id: { in: reports.splice(0) } } });
  await prisma.expense.deleteMany({ where: { month: new Date(`${M}-01T00:00:00Z`) } });
  await prisma.deal.deleteMany({ where: { clientId: { in: clients } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clients } } });
}
beforeEach(async () => {
  await wipe();
  await setRate(10);
});
afterAll(async () => {
  await wipe();
  await prisma.property.deleteMany({ where: { id: { in: properties } } });
  await prisma.client.deleteMany({ where: { id: { in: clients } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await setRate(savedRate);
});

describe("валюта сделки", () => {
  it("смена валюты объекта с живой сделкой: сначала вопрос с суммами, пересчёт только после подтверждения", async () => {
    const { deal, property } = await makeDeal({ stage: "NEGOTIATION", commissionAmount: 2000, commissionPercent: 2 });
    const asked = await as(director).patch(`/properties/${property.id}`, { currency: "USD" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    expect(asked.body.code).toBe(DEAL_CURRENCY_CONFIRM_CODE);
    expect((await prisma.property.findUniqueOrThrow({ where: { id: property.id } })).currency).toBe("TJS");
    expect(await read(deal.id)).toMatchObject({ currency: "TJS", version: deal.version });

    const done = await as(director).patch(`/properties/${property.id}`, { currency: "USD", recalcDealCurrency: true });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await read(deal.id)).currency).toBe("USD");
    expect((await prisma.property.findUniqueOrThrow({ where: { id: property.id } })).currency).toBe("USD");
    expect(await audit("DEAL_CURRENCY_CHANGE", deal.id)).toBeTruthy();
  });

  it("сделка ждёт одобрения, доли вписаны руками: пересчёт возвращает её на доработку, доли не становятся долларами", async () => {
    const shares = { stage: "PENDING_APPROVAL", soldPrice: 100000, commissionAmount: 2000, commissionPercent: 2, commissionRealtorAmount: 1200, commissionCompanyAmount: 800 };
    const { deal, property } = await makeDeal(shares);
    await prisma.property.update({ where: { id: property.id }, data: { status: "RESERVED", reservedAt: new Date("2026-01-01T00:00:00Z") } });
    const asked = await as(director).patch(`/properties/${property.id}`, { currency: "USD" });
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe(DEAL_CURRENCY_CONFIRM_CODE);
    expect(asked.body.error).toContain("вернётся агенту на доработку");
    expect(await read(deal.id)).toMatchObject({ stage: "PENDING_APPROVAL", currency: "TJS" });
    // Вернуть с одобрения может только руководитель: агент обходным путём через объект тоже нет.
    const byAgent = await as(agent).patch(`/properties/${property.id}`, { currency: "USD", recalcDealCurrency: true });
    expect([403, 409]).toContain(byAgent.status);
    expect(await read(deal.id)).toMatchObject({ stage: "PENDING_APPROVAL", currency: "TJS" });

    const two = await Promise.all([1, 2].map(() => as(director).patch(`/properties/${property.id}`, { currency: "USD", recalcDealCurrency: true })));
    expect(two.every((r) => r.status === 200), JSON.stringify(two.map((r) => r.body.error))).toBe(true);
    expect(await read(deal.id)).toMatchObject({
      stage: "CONTRACT_SIGNED", currency: "USD", version: deal.version + 1,
      soldPrice: null, commissionAmount: null, commissionRealtorAmount: null, commissionCompanyAmount: null,
    });
    // Срок брони начат заново: иначе таймер отменил бы сделку в тот же час.
    expect((await prisma.property.findUniqueOrThrow({ where: { id: property.id } })).reservedAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await audit("DEAL_CURRENCY_CHANGE", deal.id))!.meta).toMatchObject({ returnedForRevision: true, was: { soldPrice: 100000, commissionRealtorAmount: 1200, commissionCompanyAmount: 800 } });
  });

  it("отменённая сделка возвращается в работу только в валюте объекта: тот же вопрос, что при смене валюты", async () => {
    const { deal, property } = await makeDeal({ stage: "CANCELLED", commissionAmount: 2000, commissionPercent: 2 });
    await prisma.property.update({ where: { id: property.id }, data: { currency: "USD" } });
    const asked = await as(director).patch(`/deals/${deal.id}`, { stage: "NEGOTIATION" });
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    expect(asked.body).toMatchObject({ code: DEAL_CURRENCY_CONFIRM_CODE, before: { commissionAmount: 2000, currency: "TJS" }, after: { commissionAmount: 2000, currency: "USD" } });
    expect(await read(deal.id)).toMatchObject({ stage: "CANCELLED", currency: "TJS" });

    const two = await Promise.all([1, 2].map(() => as(director).patch(`/deals/${deal.id}`, { stage: "NEGOTIATION", recalcDealCurrency: true })));
    expect(two.filter((r) => r.status === 200).length).toBeGreaterThan(0);
    expect(await read(deal.id)).toMatchObject({ stage: "NEGOTIATION", currency: "USD", version: deal.version + 1 });
    expect(await audit("DEAL_CURRENCY_CHANGE", deal.id)).toBeTruthy();
    // Валюта совпадает: вопроса нет.
    const same = await makeDeal({ stage: "CANCELLED" });
    expect((await as(director).patch(`/deals/${same.deal.id}`, { stage: "NEGOTIATION" })).status).toBe(200);
  });

  it("закрытую сделку смена валюты объекта не трогает", async () => {
    const { deal, property } = await closed();
    expect((await as(director).patch(`/properties/${property.id}`, { currency: "USD" })).status).toBe(200);
    expect(await read(deal.id)).toMatchObject({ currency: "TJS", version: deal.version });
  });

  it("закрытую правит только директор, с причиной и курсом; второе нажатие отклоняется", async () => {
    const { deal } = await closed();
    const body = { currency: "USD", reason: "Записали не в той валюте", exchangeRate: 10.9, version: deal.version };
    expect((await as(agent).post(`/deals/${deal.id}/currency`, body)).status).toBe(403);
    expect((await as(manager).post(`/deals/${deal.id}/currency`, body)).status).toBe(403);
    expect((await as(director).post(`/deals/${deal.id}/currency`, { ...body, reason: "" })).status).toBe(400);
    const noRate = await as(director).post(`/deals/${deal.id}/currency`, { ...body, exchangeRate: undefined });
    expect(noRate.status).toBe(400);
    expect(noRate.body.code).toBe("RATE_REQUIRED");
    expect((await month()).revenue).toBe(2000);

    const two = await Promise.all([1, 2].map(() => as(director).post(`/deals/${deal.id}/currency`, body)));
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await read(deal.id);
    expect(after).toMatchObject({ currency: "USD", version: deal.version + 1 });
    expect(Number(after.exchangeRate)).toBe(10.9);
    // Было 2 000 с., стало $2 000 × 10,9 = 21 800 с.; доли поровну из той же двери.
    expect(await month()).toMatchObject({ revenue: 21800, realtorPayouts: 10900, companyRevenue: 10900 });
    expect((await audit("DEAL_CURRENCY_CHANGE", deal.id))!.meta).toMatchObject({ reason: body.reason, before: { currency: "TJS" }, after: { currency: "USD" } });
  });
});

describe("курс закрытой долларовой сделки", () => {
  it("закрытый месяц не едет за курсом в Настройках", async () => {
    await closed({ exchangeRate: 10 }, "USD");
    expect((await month()).revenue).toBe(20000);
    await setRate(12);
    expect(await month()).toMatchObject({ revenue: 20000, companyRevenue: 10000, dealsWithoutRate: { count: 0, usd: 0 } });
  });

  it("курса нет: сделка не посчитана по сегодняшнему, а названа отдельно; после записи курса вошла в сумму", async () => {
    await closed();
    const { deal } = await closed({}, "USD");
    expect(await month()).toMatchObject({ revenue: 2000, dealsCount: 2, dealsWithoutRate: { count: 1, usd: 2000 } });
    const fixed = await as(director).post(`/deals/${deal.id}/currency`, { currency: "USD", reason: "Курс на день закрытия", exchangeRate: 10.5, version: deal.version });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(await month()).toMatchObject({ revenue: 23000, dealsWithoutRate: { count: 0 } });
  });

  it("сделки в сомони: числа до и после те же, что были", async () => {
    await closed();
    await closed({ commissionAmount: 1550.75, commissionRealtorAmount: 775.38, commissionCompanyAmount: 775.37 });
    // Старая сделка без записанных долей делится поровну, как и раньше.
    await closed({ commissionAmount: 101.01, commissionRealtorAmount: null, commissionCompanyAmount: null });
    for (const rate of [10, 12]) {
      await setRate(rate);
      expect(await month()).toMatchObject({ revenue: 3651.76, realtorPayouts: 1825.89, companyRevenue: 1825.87, dealsWithoutRate: { count: 0 } });
    }
  });
});

describe("выплата агенту", () => {
  const pay = (id: string, body: object = {}) => as(director).post(`/deals/${id}/payout`, body);

  it("хранит сумму, валюту, кому и кто; два нажатия дают одну выплату", async () => {
    const { deal } = await closed();
    const two = await Promise.all([pay(deal.id), pay(deal.id)]);
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    const row = await read(deal.id);
    expect(row).toMatchObject({ realtorPayoutCurrency: "TJS", realtorPayoutToId: agentId, realtorPayoutById: directorId });
    expect(Number(row.realtorPayoutAmount)).toBe(1000);
  });

  it("доля выросла после выплаты: должны ещё; уменьшилась: переплата; расчёт закрывает разницу один раз", async () => {
    const { deal } = await closed();
    expect((await pay(deal.id)).status).toBe(200);
    await prisma.deal.update({ where: { id: deal.id }, data: { commissionRealtorAmount: 1300, version: { increment: 1 } } });
    const more = await as(director).get(`/deals/${deal.id}/payout`);
    expect(more.body).toMatchObject({ status: "DUE_MORE", paid: 1000, share: 1300, difference: 300 });
    const open = (await agentPayoutsReport({ open: true }, { agentId })).agents[0]!.months[0]!;
    expect(open.due).toEqual({ TJS: 30000 });

    const two = await Promise.all([1, 2].map(() => as(director).post(`/deals/${deal.id}/payout/settle`, { version: more.body.version })));
    expect(two.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await as(director).get(`/deals/${deal.id}/payout`)).body).toMatchObject({ status: "PAID", paid: 1300 });

    await prisma.deal.update({ where: { id: deal.id }, data: { commissionRealtorAmount: 900 } });
    expect((await as(director).get(`/deals/${deal.id}/payout`)).body).toMatchObject({ status: "OVERPAID", difference: 400 });
  });

  it("аннулировали выплаченную: агент должен вернуть, и это видно в отчёте и в месяце", async () => {
    const { deal } = await closed();
    await pay(deal.id);
    await prisma.deal.update({
      where: { id: deal.id },
      data: { stage: "CANCELLED", annulledAt: new Date(), commissionRealtorAmount: 0, commissionCompanyAmount: 0, version: { increment: 1 } },
    });
    const line = (await agentPayoutsReport({ open: true }, { agentId })).agents[0]!.months[0]!;
    expect(line.toReturn).toEqual({ TJS: 100000 });
    expect((await month()).payoutReturns).toMatchObject([{ dealId: deal.id, payout: { status: "MUST_RETURN", diffCents: 100000 } }]);
  });

  it("старая выплата без суммы: так и сказано, не додумано", async () => {
    const { deal } = await closed({ realtorPayoutAt: new Date() });
    expect((await as(director).get(`/deals/${deal.id}/payout`)).body).toMatchObject({ status: "AMOUNT_UNKNOWN", paid: null, difference: null });
    expect(dealPayoutState(await read(deal.id)).paidCents).toBeNull();
    // В «сколько должны агентам» она тоже есть, отдельной строкой: иначе про неё никто не вспомнит. В долг не прибавляется.
    const open = (await agentPayoutsReport({ open: true }, { agentId })).agents[0]?.months[0];
    expect(open?.differences.map((d) => [d.dealId, d.status])).toEqual([[deal.id, "AMOUNT_UNKNOWN"]]);
    expect(open).toMatchObject({ due: {}, paidAmountUnknown: { TJS: 100000 }, unpaidDeals: [] });
  });

  it("снять отметку может только директор и с причиной; прежняя отметка остаётся в журнале", async () => {
    const { deal } = await closed();
    await pay(deal.id, { note: "наличными" });
    expect((await as(manager).post(`/deals/${deal.id}/payout/undo`, { reason: "ошиблись" })).status).toBe(403);
    expect((await as(agent).post(`/deals/${deal.id}/payout/undo`, { reason: "ошиблись" })).status).toBe(403);
    expect((await as(director).post(`/deals/${deal.id}/payout/undo`, {})).status).toBe(400);
    expect((await as(director).post(`/deals/${deal.id}/payout/undo`, { reason: "Отметили не ту сделку" })).status).toBe(200);
    expect(await read(deal.id)).toMatchObject({ realtorPayoutAt: null, realtorPayoutAmount: null, realtorPayoutToId: null });
    expect((await audit("DEAL_PAYOUT_UNDO", deal.id))!.meta).toMatchObject({ reason: "Отметили не ту сделку", was: { amount: 1000, note: "наличными" } });
  });
});

describe("отчёт за закрытый месяц", () => {
  it("старый снимок (без прибыли) показывает то же, что раньше: октябрь 8 786,32 в снимке, 16 608,32 на экране", async () => {
    await closed();
    await prisma.expense.createMany({ data: [8786.32, 7822].map((amount) => ({
      category: "OFFICE" as const, amount, currency: "TJS" as const, month: new Date(`${M}-01T00:00:00Z`), note: "Аренда", exchangeRate: 1,
    })) });
    const people = [{ agentId, fullName: "Агент", leads: 1, showings: 1, deals: 1, commission: 1500 }];
    const id = (await prisma.monthlyReport.create({ data: { periodStart: new Date("2031-04-30T19:00:00Z"), metrics: {
      publicInteractionScopeVersion: 1, funnel: [], sources: [], commission: 1500, expenses: 8786.32, dealsCompleted: 1, agents: people, propertiesAdded: 0, propertiesSold: 1, districtDemand: [],
    } } })).id;
    reports.push(id);
    const { metrics } = (await as(director).patch(`/reports/monthly/${id}`, { notes: "сверка" })).body;
    const finance = await month();
    expect(metrics).toMatchObject({ commission: 2000, expenses: 16608.32, expensesAtClose: 8786.32, profit: finance.profit, dealsCompleted: 1, agents: people });
    expect(finance).toMatchObject({ revenue: 2000, totalExpenses: 16608.32 });
    expect(metrics.changesAfterClose).toBeUndefined();
  });

  it("снимок не меняется, поправки после закрытия идут списком", async () => {
    await closed();
    const snapshot = {
      publicInteractionScopeVersion: 1, funnel: [], sources: [], commission: 1500, expenses: 200, profit: 550, dealsCompleted: 1,
      agents: [{ agentId, fullName: "Агент", leads: 1, showings: 1, deals: 1, commission: 1500 }], propertiesAdded: 0, propertiesSold: 1, districtDemand: [],
    };
    const id = (await prisma.monthlyReport.create({ data: { periodStart: new Date("2031-04-30T19:00:00Z"), metrics: snapshot } })).id;
    reports.push(id);
    const body = (await as(director).patch(`/reports/monthly/${id}`, { notes: "сверка" })).body;
    expect(body.metrics).toMatchObject(snapshot);
    expect(body.metrics.changesAfterClose).toEqual([
      { key: "commission", label: "комиссия", unit: "tjs", was: 1500, now: 2000 },
      { key: "expenses", label: "расходы", unit: "tjs", was: 200, now: 0 },
      { key: "profit", label: "прибыль компании", unit: "tjs", was: 550, now: 1000 },
      { key: `agent:${agentId}:commission`, label: "Агент, комиссия", unit: "tjs", was: 1500, now: 2000 },
    ]);
  });
});

describe("удалить клиента навсегда", () => {
  const cancelled = (over: Record<string, unknown> = {}) => makeDeal({ stage: "CANCELLED", commissionAmount: 2000, ...over }, { trashed: true });
  let admin = "", adminId = "";
  beforeAll(async () => {
    adminId = (await prisma.agent.create({ data: { fullName: `Админ денег ${stamp}`, phone: `+992940${stamp}`, role: "ADMIN", passwordHash: "x" } })).id;
    admin = signAccessToken({ sub: adminId, role: "ADMIN" });
    grantElevation(adminId);
  });

  it.each([
    ["аннулированная", { closedAt: inMonth, annulledAt: new Date() }],
    ["с выплатой", { realtorPayoutAt: new Date() }],
    ["с выданной суммой", { realtorPayoutAmount: 500, realtorPayoutCurrency: "TJS" }],
  ])("сделка %s держит карточку в архиве", async (_name, over) => {
    const { client, deal } = await cancelled(over);
    const res = await as(admin).del(`/clients/${client.id}/permanent`);
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("сделка с деньгами, выплатой или договором");
    expect(await prisma.deal.count({ where: { id: deal.id } })).toBe(1);
    expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).deletedAt).not.toBeNull();
  });

  it("договор тоже держит, а просто отменённая сделка нет", async () => {
    const withContract = await cancelled();
    await prisma.dealDocument.create({ data: { dealId: withContract.deal.id, kind: "CONTRACT", fileName: `${stamp}.pdf`, originalName: "договор.pdf", mimeType: "application/pdf", uploadedById: adminId } });
    expect((await as(admin).del(`/clients/${withContract.client.id}/permanent`)).status).toBe(409);
    const plain = await cancelled();
    const res = await as(admin).del(`/clients/${plain.client.id}/permanent`);
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    // Суммы вписали, отправляя на одобрение, а потом отменили: денег никто не получал.
    const typed = await cancelled({ soldPrice: 90000, commissionRealtorAmount: 1000, commissionCompanyAmount: 1000 });
    expect((await as(admin).del(`/clients/${typed.client.id}/permanent`)).status).toBe(204);
  });
});
