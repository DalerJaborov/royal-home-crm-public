import { describe, expect, it } from "vitest";
import { MARKET_BUYER_RULE_DEFAULTS } from "@royal-home/shared";
import {
  buyerListingReason, marketBuyerScore, priceVsMedianPercent, rankBuyerListings, DEFAULT_MARKET_BUYER_RULES,
  type BuyerRow, type BuyerWants,
} from "../src/lib/market/buyerMatch.js";

/**
 * ЛУЧШИЕ ВАРИАНТЫ ПОД ПОКУПАТЕЛЯ (24.12.2026): чистая часть без базы. Порядок: собственник выше агентства,
 * дешевле типичной по району выше дорогого, без района ниже всех; у каждого объявления короткая причина.
 */
const NOW = Date.parse("2026-12-24T08:00:00Z");
const DAY = 24 * 3600_000;
const wants: BuyerWants = {
  districtName: "Сино", city: "Душанбе", rooms: 2, propertyType: "APARTMENT", areaMin: null,
  budgetMinTjs: 500_000, budgetMaxTjs: 600_000, rules: DEFAULT_MARKET_BUYER_RULES,
};
let n = 0;
function row(over: Partial<BuyerRow> = {}): BuyerRow {
  n += 1;
  return {
    source: "somon.tj", sourceUrl: `https://somon.tj/adv/${n}`, title: `Квартира ${n}`, propertyType: "APARTMENT", priceTjs: 550_000,
    pricePerSqmTjs: 9_000, areaSqm: 61, rooms: 2, floor: 3, totalFloors: 9, districtName: "Сино",
    firstSeenAt: new Date(NOW - 2 * DAY), publishedAt: new Date(NOW - 2 * DAY), lastSeenAt: new Date(NOW - DAY / 2), sellerId: `s${n}`, isAgency: false, ...over,
  };
}

describe("цена за м² против типичной по району", () => {
  it("считает процент; без медианы или с выбросом (больше 40%) — null", () => {
    expect(priceVsMedianPercent({ pricePerSqmTjs: 9_000 }, 10_000)).toBe(-10);
    expect(priceVsMedianPercent({ pricePerSqmTjs: 11_000 }, 10_000)).toBe(10);
    expect(priceVsMedianPercent({ pricePerSqmTjs: 9_000 }, null)).toBeNull();
    expect(priceVsMedianPercent({ pricePerSqmTjs: null }, 10_000)).toBeNull();
    expect(priceVsMedianPercent({ pricePerSqmTjs: 4_000 }, 10_000)).toBeNull();
  });
});

describe("порядок лучших вариантов", () => {
  it("собственник выше агентства при прочих равных; агентство остаётся в списке и помечено", () => {
    const owner = row({ sellerId: "o" });
    const agency = row({ isAgency: true, sellerId: "a" });
    const { listings, owners, total } = rankBuyerListings([agency, owner], wants, 10, 0, NOW);
    expect(listings.map((l) => l.seller)).toEqual(["owner", "agency"]);
    expect(owners).toBe(1);
    expect(total).toBe(2);
  });

  it("продавец из набора риелторов считается агентством, даже без пометки площадки", () => {
    const r = row({ sellerId: "x1" });
    const { listings } = rankBuyerListings([r], wants, 10, 0, NOW, { realtors: new Set(["somon.tj|x1"]) });
    expect(listings[0].seller).toBe("agency");
  });

  it("дешевле типичной по району — выше, дороже — ниже; собственник дороже всё равно выше агентства-дешёвого только в пределах штрафа", () => {
    const cheap = row({ pricePerSqmTjs: 8_000, priceTjs: 550_000 });
    const dear = row({ pricePerSqmTjs: 12_000, priceTjs: 550_000 });
    const ranked = rankBuyerListings([dear, cheap], wants, 10, 0, NOW, { medianPerSqmTjs: 10_000 }).listings;
    expect(ranked.map((l) => l.vsMedianPercent)).toEqual([-20, 20]);
  });

  it("без района — ниже любого с районом, сравнения с медианой для него нет", () => {
    const noDistrict = row({ districtName: null, pricePerSqmTjs: 5_500 });
    const withDistrict = row({ pricePerSqmTjs: 12_000, isAgency: true });
    const ranked = rankBuyerListings([noDistrict, withDistrict], wants, 10, 0, NOW, { medianPerSqmTjs: 10_000 }).listings;
    expect(ranked[0].districtUnknown).toBe(false);
    expect(ranked[1].districtUnknown).toBe(true);
    expect(ranked[1].vsMedianPercent).toBeNull();
  });

  it("дубль с другой площадки склеивается: остаётся один", () => {
    const a = row({ source: "somon.tj" });
    const b = row({ source: "paydo.tj", sourceUrl: "https://paydo.tj/x", sellerId: "p" });
    const { total } = rankBuyerListings([a, b], wants, 10, 0, NOW);
    expect(total).toBe(1);
  });

  it("очки не зависят от настроек вне порогов: пороги по умолчанию те же, что в shared", () => {
    expect(DEFAULT_MARKET_BUYER_RULES.freshDays).toBe(MARKET_BUYER_RULE_DEFAULTS.freshDays);
    expect(marketBuyerScore(row(), wants, NOW)).toBeGreaterThanOrEqual(0);
  });
});

describe("причина простыми словами", () => {
  it("собственник, район, бюджет, цена к району, давность", () => {
    const r = row({ pricePerSqmTjs: 8_800, publishedAt: new Date(NOW - 3 * DAY) });
    expect(buyerListingReason(r, wants, { medianPerSqmTjs: 10_000 }, NOW)).toBe(
      "Собственник, ваш район, в бюджете, на 12% дешевле типичной по району, размещено 3 дня назад"
    );
  });

  it("агентство, район не указан, выше бюджета, размещено сегодня; ровная цена не упоминается", () => {
    const r = row({ isAgency: true, districtName: null, priceTjs: 630_000, pricePerSqmTjs: 10_100, publishedAt: new Date(NOW - 3600_000), firstSeenAt: new Date(NOW - 3600_000) });
    expect(buyerListingReason(r, wants, { medianPerSqmTjs: 10_000 }, NOW)).toBe("Агентство, район не указан, чуть выше бюджета, размещено сегодня");
  });

  it("без бюджета и района у клиента — только продавец и давность", () => {
    const w2: BuyerWants = { ...wants, districtName: null, budgetMinTjs: null, budgetMaxTjs: null };
    expect(buyerListingReason(row({ publishedAt: new Date(NOW - 5 * DAY) }), w2, {}, NOW)).toBe("Собственник, размещено 5 дней назад");
  });
});
