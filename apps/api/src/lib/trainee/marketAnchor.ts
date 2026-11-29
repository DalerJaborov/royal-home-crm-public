/**
 * БЮДЖЕТ УЧЕБНОГО КЛИЕНТА — ОТ РЕАЛЬНЫХ ЦЕН, А НЕ ВЫДУМАННЫЙ (режим «Стажёр», 29.11.2026).
 *
 * Сначала наши объекты в продаже (тот же тип и комнаты, в сомони), если похожих хотя бы три;
 * иначе рынок (MarketListing, только продажа, цена уже в сомони); нет и там — бюджета нет,
 * клиент говорит «назовите сами, что есть». Медиана умножается на `budgetFactor` личности и
 * округляется до тысячи. Ни клиентов, ни их телефонов здесь не читается.
 */
import { prisma } from "../../db.js";
import { marketCatalogWhere } from "../market/somonRubrics.js";
import type { TraineePersona } from "./personas.js";

function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export interface MarketAnchor {
  budgetTjs: number | null;
  source: "properties" | "market" | "none";
  sample: number;
}

export async function anchorBudget(persona: Pick<TraineePersona, "propertyType" | "rooms" | "districtHint" | "budgetFactor">): Promise<MarketAnchor> {
  const district = persona.districtHint ? { district: { name: { contains: persona.districtHint, mode: "insensitive" as const } } } : {};
  const ours = await prisma.property.findMany({
    where: {
      status: "AVAILABLE",
      deletedAt: null,
      type: persona.propertyType,
      currency: "TJS",
      ...(persona.rooms ? { rooms: persona.rooms } : {}),
      ...district,
    },
    select: { price: true },
    take: 200,
    orderBy: { createdAt: "desc" },
  });
  let source: MarketAnchor["source"] = "properties";
  let prices = ours.map((p) => Number(p.price));
  if (prices.length < 3) {
    const market = await prisma.marketListing.findMany({
      where: {
        // Только объявления из рубрик продажи жилья (то же правило, что у цен и подбора): мусор Somon в бюджет не идёт.
        AND: [marketCatalogWhere()],
        dealType: "SALE",
        propertyType: persona.propertyType,
        priceTjs: { not: null },
        ...(persona.rooms ? { rooms: persona.rooms } : {}),
        ...(persona.districtHint ? { districtName: { contains: persona.districtHint, mode: "insensitive" as const } } : {}),
      },
      select: { priceTjs: true },
      take: 300,
      orderBy: { firstSeenAt: "desc" },
    });
    source = "market";
    prices = market.map((m) => Number(m.priceTjs));
  }
  const m = median(prices);
  if (m === null || prices.length < 3) return { budgetTjs: null, source: "none", sample: prices.length };
  return { budgetTjs: Math.round((m * persona.budgetFactor) / 1000) * 1000, source, sample: prices.length };
}
