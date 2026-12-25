import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { closedDealAmountTjs, dealPayoutState, dealsWithoutRateText, sumClosedDealsTjs } from "@royal-home/shared";

/** Закрытая сделка переводится в сомони только через packages/shared/src/dealMoney.ts (25.12.2026). */
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
/** Открытые сделки: курса закрытия у них ещё нет, берётся сегодняшний. */
const OPEN_DEALS: Record<string, number> = {
  "lib/agentGlance.ts": 1,
  "lib/directorDashboard.ts": 1,
  "lib/financeForecast.ts": 1,
};

describe("одна дверь на курс закрытой сделки", () => {
  it("комиссию по сегодняшнему курсу переводят только открытые сделки", () => {
    const found: Record<string, number> = {};
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "generated") walk(full); continue; }
        if (!e.name.endsWith(".ts")) continue;
        const n = [...fs.readFileSync(full, "utf8").matchAll(/(?<![A-Za-z])(?:toTjs|centsToTjs)\([^;\n]*commission/g)].length;
        if (n) found[path.relative(src, full).replace(/\\/g, "/")] = n;
      }
    };
    walk(src);
    expect(found).toEqual(OPEN_DEALS);
  });

  it("доллары без курса не считаются и называются словами", () => {
    expect(closedDealAmountTjs({ currency: "USD", exchangeRate: null }, 100)).toBeNull();
    expect(closedDealAmountTjs({ currency: "TJS" }, 100.55)).toBe(100.55);
    const sum = sumClosedDealsTjs([{ currency: "TJS", a: 10.1 }, { currency: "USD", exchangeRate: 11, a: 2 }, { currency: "USD", a: 3 }], (r) => r.a);
    expect(sum).toEqual({ tjs: 32.1, withoutRate: { count: 1, usd: 3 } });
    expect(dealsWithoutRateText(sum.withoutRate)).toContain("1 сделка на $3");
    expect(dealsWithoutRateText({ count: 0, usd: 0 })).toBeNull();
  });

  it("выплата в другой валюте после исправления валюты сделки сравнивается по курсу сделки", () => {
    const paid = { realtorPayoutAt: new Date(), realtorPayoutAmount: 1000, realtorPayoutCurrency: "TJS", commissionRealtorAmount: 100, currency: "USD" };
    expect(dealPayoutState({ ...paid, exchangeRate: 10 })).toMatchObject({ status: "PAID" });
    expect(dealPayoutState({ ...paid, exchangeRate: 12.5 })).toMatchObject({ status: "DUE_MORE", diffCents: 2000 });
  });
});
