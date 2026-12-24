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

const { operatorCatalogFacts, OPERATOR_NEAREST_OVER_BUDGET } = await import("../src/lib/operatorCatalogAnswer.js");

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
  it("№216 (495 000 за 80 м², Сино, 3 комн.) при медиане сегмента 12 620 за м² — не называем; при 12 000 — можно", async () => {
    index = { all: new Map([["Сино|3", { enough: true, medianPerSqmTjs: 12_620 }]]), byRepair: new Map() };
    inBudget = [flat(216, 495_000, { roomsDelta: 0 }, 3, 80)];
    expect(await operatorCatalogFacts({ budgetMaxTjs: 500_000, rooms: 3 })).toEqual({ status: "none" });
    index = { all: new Map([["Сино|3", { enough: true, medianPerSqmTjs: 12_000 }]]), byRepair: new Map() };
    expect(await operatorCatalogFacts({ budgetMaxTjs: 500_000, rooms: 3 })).toMatchObject({ status: "match", id: 216 });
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
