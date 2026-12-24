import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ОТВЕТ ПО КАТАЛОГУ: ПОТОЛОК «БЛИЖЕ ВСЕГО» И ДОЛЛАРЫ (ревью #653, пп. 5 и 6). Подбор и курс — подставные, без базы:
 * проверяется только правило «какой объект можно назвать вслух».
 *  - «ближе всего» не дороже названной суммы больше чем на 20%; дороже — «под эту сумму нет», без объекта;
 *  - доллары клиента — по курсу из Настроек CRM; курса нет — «точно скажет специалист» (unavailable), курс не угадываем.
 */
type Row = { shortId: number; type: string; rooms: number; areaSqm: number; price: number; currency: "TJS" | "USD"; condition: string;
  district: { name: string }; match: { overBudget?: boolean; belowBudget?: boolean; outsideDistrict?: boolean; roomsDelta?: number } };
let inBudget: Row[] = [];
let cheapest: Row[] = [];
const calls: Array<Record<string, unknown>> = [];
let rate: number | null = 10.9;
let index: { all: Map<string, unknown>; byRepair: Map<string, unknown> } | null = { all: new Map(), byRepair: new Map() };

vi.mock("../src/lib/propertyMatch.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/propertyMatch.js")>()),
  findMatchingProperties: vi.fn(async (query: Record<string, unknown>) => { calls.push(query); return query.sort === "cheap" ? cheapest : inBudget; }),
}));
vi.mock("../src/lib/money.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/money.js")>()),
  loadUsdRateInfo: vi.fn(async () => ({ rate, updatedAt: null, source: null })),
  loadMoneyContext: vi.fn(async () => ({ usdToTjs: 10, fallback: true })) }));
vi.mock("../src/lib/market/segments.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/market/segments.js")>()),
  marketIndexForBot: vi.fn(async () => index) }));

const { operatorCatalogFacts, OPERATOR_NEAREST_OVER_BUDGET, BOT_MIN_PRICE_PER_SQM_TJS, botCatalogPricePlausible } = await import("../src/lib/operatorCatalogAnswer.js");

const flat = (shortId: number, price: number, match: Row["match"] = {}, rooms = 2, areaSqm = 60): Row =>
  ({ shortId, type: "APARTMENT", rooms, areaSqm, price, currency: "TJS", condition: "GOOD", district: { name: "Сино" }, match });

beforeEach(() => { inBudget = []; cheapest = []; calls.length = 0; rate = 10.9; index = { all: new Map(), byRepair: new Map() }; });

describe("индекс рынка не успел — объект не называем", () => {
  it("холодный старт (индекс null) — «точно скажет специалист», подбор не зовём", async () => {
    index = null;
    cheapest = [flat(216, 495_000, {}, 3, 80)];
    expect(await operatorCatalogFacts({ budgetMaxTjs: 500_000 })).toEqual({ status: "unavailable" });
    expect(calls).toHaveLength(0);
  });
  it("№216 (495 000 за 80 м² = 6 188 за м²) не называем при любой медиане сегмента — отсекает уже порог 7 000", async () => {
    inBudget = [flat(216, 495_000, { roomsDelta: 0 }, 3, 80)];
    for (const median of [12_620, 12_000, 9_000]) {
      index = { all: new Map([["Сино|3", { enough: true, medianPerSqmTjs: median }]]), byRepair: new Map() };
      expect(await operatorCatalogFacts({ budgetMaxTjs: 500_000, rooms: 3 })).toEqual({ status: "none" });
    }
  });
});

describe("«ближе всего» — не дороже названной суммы больше чем на 20%", () => {
  it("в бюджете ничего, самый дешёвый на 5% дороже — называем как «ближе всего»", async () => {
    cheapest = [flat(265, 420_000)];
    expect(await operatorCatalogFacts({ budgetMaxTjs: 400_000 })).toMatchObject({ status: "nearest", id: 265 });
  });
  it("ровно на потолке (+20%) — ещё можно, на копейку дороже — уже нет", async () => {
    cheapest = [flat(270, 480_000)];
    expect(await operatorCatalogFacts({ budgetMaxTjs: 400_000 })).toMatchObject({ status: "nearest", id: 270 });
    cheapest = [flat(271, 400_000 * (1 + OPERATOR_NEAREST_OVER_BUDGET) + 1)];
    expect(await operatorCatalogFacts({ budgetMaxTjs: 400_000 })).toEqual({ status: "none_budget" });
  });
  it("подбор вернул «чуть дороже» сверх потолка — тоже не называем", async () => {
    inBudget = [flat(280, 700_000, { overBudget: true })];
    cheapest = [flat(280, 700_000)];
    expect(await operatorCatalogFacts({ budgetMaxTjs: 400_000, rooms: 2 })).toEqual({ status: "none_budget" });
  });
  it("суммы нет (только комнаты) — потолка нет, ближайший по подбору", async () => {
    inBudget = [flat(290, 900_000, { roomsDelta: 1 }, 3)];
    expect(await operatorCatalogFacts({ rooms: 2 })).toMatchObject({ status: "nearest", id: 290 });
  });
  it("по остальному ничего нет вовсе — «нет»", async () => {
    expect(await operatorCatalogFacts({ budgetMaxTjs: 400_000, rooms: 5 })).toEqual({ status: "none" });
  });
});

describe("бюджет в долларах — по курсу из Настроек CRM", () => {
  it("«до 40 000 $» при курсе 10,9 — подбор до 436 000 сомони", async () => {
    inBudget = [flat(300, 430_000)];
    expect(await operatorCatalogFacts({ budgetMaxUsd: 40_000 })).toMatchObject({ status: "match", id: 300 });
    expect(calls[0]).toMatchObject({ budgetMax: 436_000 });
  });
  it("курса в Настройках нет — «точно скажет специалист», подбор не зовём и курс не угадываем", async () => {
    rate = null;
    expect(await operatorCatalogFacts({ budgetMaxUsd: 40_000 })).toEqual({ status: "unavailable" });
    expect(calls).toHaveLength(0);
  });
});

describe("порог цены за м² — одна именованная константа, замер живого каталога 25.12.2026", () => {
  const apt = (perSqm: number, area = 80) => ({ type: "APARTMENT", rooms: 2, areaSqm: area, condition: "GOOD", district: { name: "Сино" },
    price: Math.round(perSqm * area) });
  it("порог 7 000 сомони за м²", () => { expect(BOT_MIN_PRICE_PER_SQM_TJS).toBe(7_000); });
  it.each([[236, 110], [244, 1_260], [216, 6_188]])("№%i (%i сомони за м²) — не называем", (_id, perSqm) => {
    const p = apt(perSqm);
    expect(botCatalogPricePlausible(p as never, p.price, null)).toBe(false);
  });
  it.each([[258, 7_316], [265, 7_500], [127, 8_818]])("№%i (%i сомони за м²) — называем", (_id, perSqm) => {
    const p = apt(perSqm);
    expect(botCatalogPricePlausible(p as never, p.price, null)).toBe(true);
  });
  it("№102 в долларах (840 $ за м²) по курсу из Настроек не отсекается", async () => {
    rate = 10.9;
    inBudget = [{ ...flat(102, 840 * 70, {}, 2, 70), currency: "USD" }];
    expect(await operatorCatalogFacts({ budgetMaxUsd: 60_000 })).toMatchObject({ status: "match", id: 102 });
  });
  it("дом с низкой ценой за м² порог не задевает", () => {
    const house = { ...apt(2_000, 200), type: "HOUSE" };
    expect(botCatalogPricePlausible(house as never, house.price, null)).toBe(true);
  });
});

describe("бюджеты на каталоге с цифрами живого (подставной подбор, допуск как у подбора: до +10%)", () => {
  // Цена за м² как у живых карточек; площади подставные.
  const catalog: Row[] = [flat(236, 6_490, {}, 2, 59), flat(244, 126_000, {}, 3, 100), flat(216, 495_000, {}, 3, 80),
    flat(265, 420_000, {}, 2, 56), flat(220, 560_000, {}, 2, 70), flat(127, 599_624, {}, 3, 68), flat(268, 590_000, {}, 2, 65),
    flat(274, 580_000, {}, 2, 62), flat(258, 651_124, {}, 3, 89)];
  const run = async (budget: number) => {
    inBudget = catalog.filter(p => p.price <= budget * 1.1)
      .map(p => ({ ...p, match: { overBudget: p.price > budget } }))
      .sort((a, b) => Math.abs(a.price - budget) - Math.abs(b.price - budget));
    cheapest = [...catalog].sort((a, b) => a.price - b.price);
    return operatorCatalogFacts({ budgetMaxTjs: budget });
  };
  it.each([150_000, 300_000])("%i сомони — «под эту сумму нет», объект не называем", async (budget) => {
    expect(await run(budget)).toEqual({ status: "none_budget" });
  });
  it("400 000 — ближе всего №265", async () => {
    expect(await run(400_000)).toMatchObject({ status: "nearest", id: 265 });
  });
  it("600 000 — один из №265, 220, 127, 268, 274", async () => {
    const out = await run(600_000);
    expect(out.status).toBe("match");
    expect([265, 220, 127, 268, 274]).toContain((out as { id: number }).id);
  });
});
