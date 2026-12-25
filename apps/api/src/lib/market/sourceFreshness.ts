import type { MarketStaleSource } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { platformName } from "./ownMatch.js";
import { PAYDO_SOURCE } from "./paydoParser.js";
import { marketCatalogWhere, SOMON_SOURCE } from "./somonRubrics.js";

/**
 * ДАННЫЕ ПЛОЩАДКИ УСТАРЕЛИ: ГОВОРИМ ОБ ЭТОМ ТАМ, ГДЕ ПОКАЗЫВАЕМ ЦЕНЫ (25.12.2026, №19).
 *
 * Сбор стоит, а экран «Цены рынка» и Шабнам продолжали называть числа, будто они сегодняшние. Инкременты видят
 * каждую площадку каждые 10–15 минут, поэтому двое суток без единого увиденного объявления значат, что сбор стоит.
 */
export const STALE_SOURCE_AFTER_MS = 48 * 60 * 60_000;

export async function loadStaleSources(now: Date = new Date()): Promise<MarketStaleSource[]> {
  const rows = await Promise.all([SOMON_SOURCE, PAYDO_SOURCE].map(async (source) => ({
    source,
    // По индексу lastSeenAt: у живой площадки это первая же строка. Правило рубрик: чужой мусор «свежесть» не изображает.
    last: await prisma.marketListing.findFirst({ where: { source, AND: [marketCatalogWhere()] }, orderBy: { lastSeenAt: "desc" }, select: { lastSeenAt: true } }),
  })));
  return rows.flatMap(({ source, last }) =>
    last && now.getTime() - last.lastSeenAt.getTime() > STALE_SOURCE_AFTER_MS ? [{ source, lastSeenAt: last.lastSeenAt.toISOString() }] : []
  );
}

/** «данные Somon от 14.11.2026»: одна подпись на все места. */
export function staleSourceText(s: MarketStaleSource): string {
  return `данные ${platformName(s.source)} от ${dushanbeDateString(new Date(s.lastSeenAt)).split("-").reverse().join(".")}`;
}

/** Для Шабнам: поле ответа инструмента, только когда есть о чём сказать. Сбой проверки ответ не роняет. */
export async function staleDataNote(now: Date = new Date()): Promise<{ staleData?: string }> {
  const stale = await loadStaleSources(now).catch(() => []);
  if (stale.length === 0) return {};
  return { staleData: `Внимание, ${stale.map(staleSourceText).join(", ")}: новых объявлений с этой площадки с тех пор нет, цены могли измениться. Обязательно скажи это вместе с цифрами.` };
}
