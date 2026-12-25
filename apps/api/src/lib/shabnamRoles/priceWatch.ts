import { formatPropertyCode, MARKET_REPAIR_LABEL } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { sendPhotoBuffer } from "../../telegram/api.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { CONDITION_TO_REPAIR } from "../market/propertyMarket.js";
import { toOverpricedCandidate, type OverpricedCandidate } from "../market/overpriced.js";
import { buildMarketIndex, loadSegmentRows, lookupMarketSegment, type SegmentRow } from "../market/segments.js";
import { loadMoneyContext } from "../money.js";
import { CARD_VARIANTS, pickVariant, priceDistributionSvg, renderCard } from "./card.js";
import { fmtNum, plainHumanText } from "./plainText.js";
import { isSubscribed, subscribersOf } from "./subscriptions.js";

/**
 * ЦЕНА НЕ ПО РЫНКУ (28.11.2026, бриф E п.2). Раз в день сверяем цену каждой нашей квартиры в продаже с её
 * сегментом рынка (район × комнаты, при известном ремонте ещё и ремонт; сегменты и выбросы — те же, что у экрана
 * «Рынок», lib/market/segments.ts; одна дверь). Сильно дороже или дешевле — агенту объекта картинка: где цена
 * объекта на распределении цен сегмента, медиана, n. Раз в 30 дней на объект. Руководству — одна сводка в день.
 *
 * Честность: меньше PRICE_ALERT_MIN_N объявлений в сегменте — молчим. Цены объявлений, не сделок: говорим это.
 */

/** Насколько разойтись с медианой сегмента, чтобы предупредить (карточка объекта красит уже с 10%). */
export const PRICE_ALERT_PERCENT = 15;
/** Меньше объявлений в сегменте — не предупреждаем: по пяти объявлениям «рынок» не виден. */
export const PRICE_ALERT_MIN_N = 10;
const REPEAT_DAYS = 30;

export interface PriceAlert {
  candidate: OverpricedCandidate;
  agentId: string;
  medianPerSqm: number;
  oursPerSqm: number;
  estimatedTjs: number;
  diffPercent: number;
  n: number;
  segment: string;
  values: number[];
}

/** Позиция объекта в своём сегменте (без порога). null — сегмента нет или в нём меньше PRICE_ALERT_MIN_N. */
export function segmentPosition(c: OverpricedCandidate & { agentId: string }, rows: SegmentRow[], index = buildMarketIndex(rows)): PriceAlert | null {
  const repair = CONDITION_TO_REPAIR[c.condition ?? ""] ?? null;
  const hit = lookupMarketSegment(index, c.districtName, c.rooms, repair);
  if (!hit || hit.stat.medianPerSqmTjs == null || hit.stat.count < PRICE_ALERT_MIN_N) return null;
  const median = hit.stat.medianPerSqmTjs;
  const oursPerSqm = c.askingPriceTjs / c.areaSqm;
  const values = rows
    .filter((r) => r.districtName === c.districtName && r.rooms === c.rooms && (!hit.byRepair || r.repair === repair) && r.pricePerSqmTjs != null)
    .map((r) => r.pricePerSqmTjs as number);
  return {
    candidate: c, agentId: c.agentId, medianPerSqm: Math.round(median), oursPerSqm: Math.round(oursPerSqm),
    estimatedTjs: Math.round(median * c.areaSqm), diffPercent: Math.round(((oursPerSqm - median) / median) * 100), n: hit.stat.count, values,
    segment: `${c.districtName}, ${c.rooms}-комн.${hit.byRepair && repair ? `, ${MARKET_REPAIR_LABEL[repair]}` : ""}`,
  };
}

/** Чистая часть: кандидаты + строки рынка → предупреждения (без БД, тестируется отдельно). */
export function pickPriceAlerts(candidates: Array<OverpricedCandidate & { agentId: string }>, rows: SegmentRow[]): PriceAlert[] {
  const index = buildMarketIndex(rows);
  return candidates
    .map((c) => segmentPosition(c, rows, index))
    .filter((a): a is PriceAlert => a !== null && Math.abs(a.diffPercent) >= PRICE_ALERT_PERCENT);
}

export function priceAlertText(a: PriceAlert): string {
  const code = formatPropertyCode(a.candidate.shortId);
  const dir = a.diffPercent > 0 ? "дороже" : "дешевле";
  const lines = [
    `<b>${code}</b> «${escapeHtml(a.candidate.title)}» на ${Math.abs(a.diffPercent)}% ${dir} похожих объявлений.`,
    `У вас ${fmtNum(a.oursPerSqm)} с. за м², типичная цена в сегменте ${escapeHtml(a.segment)}: ${fmtNum(a.medianPerSqm)} (n = ${a.n}).`,
    a.diffPercent > 0
      ? `По рынку квартира стоит около ${fmtNum(a.estimatedTjs)} с. Если показов мало, это хороший повод поговорить с собственником о цене.`
      : `По рынку она стоит около ${fmtNum(a.estimatedTjs)} с. Проверьте, не ошибка ли в цене, и не продешевит ли собственник.`,
    "Это цены объявлений, не сделок.",
  ];
  return plainHumanText(lines.join("\n"));
}

export async function priceCard(a: PriceAlert, now: Date): Promise<Buffer> {
  const variant = pickVariant(`price:${a.candidate.id}:${dushanbeDateString(now)}`);
  const v = CARD_VARIANTS[variant]!;
  return renderCard({
    kicker: "Цена против рынка",
    title: `${formatPropertyCode(a.candidate.shortId)}: на ${Math.abs(a.diffPercent)}% ${a.diffPercent > 0 ? "дороже" : "дешевле"} рынка`,
    metrics: [
      { label: "у нас, с. за м²", value: fmtNum(a.oursPerSqm) },
      { label: "медиана сегмента", value: fmtNum(a.medianPerSqm) },
    ],
    extraSvg: priceDistributionSvg(a.values, a.oursPerSqm, v, { ours: "наш объект", median: "медиана" }),
    lines: [a.segment],
    source: `Источник: Somon и Paydo, объявлений n = ${a.n}`,
    variant,
    at: now,
  });
}

/** Отпечаток списка сводки: объекты и направление (дороже/дешевле). Проценты в отпечаток не входят: дрожь на 1% не повод. */
export function summaryListKey(alerts: ReadonlyArray<Pick<PriceAlert, "candidate" | "diffPercent">>): string {
  const items = alerts.map((a) => `${a.candidate.shortId}${a.diffPercent > 0 ? "+" : "-"}`).sort().join(",");
  let h = 0;
  for (const ch of items) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h.toString(36);
}

export async function runPriceWatch(now = new Date()): Promise<{ alerts: number; sent: number }> {
  if (!(await automationSwitchOn("shabnamPropertyWatchEnabled"))) return cronSkipped("off", "выключатель", { alerts: 0, sent: 0 });
  const [props, money] = await Promise.all([
    prisma.property.findMany({
      where: { status: "AVAILABLE", deletedAt: null, type: "APARTMENT", assignedAgentId: { not: null } },
      select: {
        id: true, shortId: true, title: true, rooms: true, areaSqm: true, price: true, currency: true, condition: true, assignedAgentId: true,
        district: { select: { name: true, city: true } },
      },
      take: 2000,
    }),
    loadMoneyContext(),
  ]);
  const byCity = new Map<string, Array<OverpricedCandidate & { agentId: string }>>();
  for (const p of props) {
    const c = toOverpricedCandidate(p, money);
    if (!c || !p.assignedAgentId) continue;
    const city = p.district?.city ?? "Душанбе";
    byCity.set(city, [...(byCity.get(city) ?? []), { ...c, agentId: p.assignedAgentId }]);
  }
  const alerts: PriceAlert[] = [];
  for (const [city, list] of byCity) alerts.push(...pickPriceAlerts(list, (await loadSegmentRows({ city })).rows));

  // Окно 30 дней — скользящее от ПОСЛЕДНЕЙ отправки по объекту (ревью 28.11.2026), а не календарный отрезок.
  const recentKeys = await prisma.staffNotice.findMany({
    where: { dedupKey: { startsWith: "shabnam-price:" }, createdAt: { gte: new Date(now.getTime() - REPEAT_DAYS * 86_400_000) } },
    select: { dedupKey: true },
    take: 5000,
  });
  const recentlyTold = new Set(recentKeys.map((k) => k.dedupKey?.split(":")[1]).filter(Boolean));
  let sent = 0;
  for (const a of alerts) {
    if (recentlyTold.has(a.candidate.id)) continue;
    const agent = await prisma.agent.findUnique({ where: { id: a.agentId }, select: { role: true } });
    if (!agent || !(await isSubscribed(a.agentId, agent.role, "price_watch"))) continue;
    const html = priceAlertText(a);
    let image: Buffer | null = null;
    image = await priceCard(a, now).catch(() => null);
    const status = await sendStaffNotice({
      agentId: a.agentId,
      kind: "shabnam_price_watch",
      dedupKey: `shabnam-price:${a.candidate.id}:${now.getTime()}`,
      subject: formatPropertyCode(a.candidate.shortId),
      ...(image ? { deliver: (chatId: string, rows, mask) => sendPhotoBuffer(chatId, image!, mask(html), rows, { parseMode: "HTML" }) } : { html }),
    });
    if (status === "sent") sent++;
  }

  // Руководству — одна строка на объект, одна сводка в день.
  if (alerts.length) {
    const day = dushanbeDateString(now);
    const above = alerts.filter((a) => a.diffPercent > 0).sort((x, y) => y.diffPercent - x.diffPercent);
    const below = alerts.filter((a) => a.diffPercent < 0).sort((x, y) => x.diffPercent - y.diffPercent);
    const line = (a: PriceAlert) => `${formatPropertyCode(a.candidate.shortId)} ${a.diffPercent > 0 ? "+" : ""}${a.diffPercent}% (n = ${a.n})`;
    const text = plainHumanText([
      `<b>Цена не по рынку, ${day}</b>`,
      above.length ? `Дороже рынка на ${PRICE_ALERT_PERCENT}%+: ${above.slice(0, 12).map(line).join(", ")}.` : "",
      below.length ? `Дешевле рынка: ${below.slice(0, 8).map(line).join(", ")}.` : "",
      "Агентам объектов я написала сама.",
    ].filter(Boolean).join("\n"));
    // Повтор сводки — только если список изменился (ревью 28.11.2026): отпечаток списка в ключе повода.
    const listKey = summaryListKey(alerts);
    const leaders = (await subscribersOf("price_watch")).filter((r) => r.role === "DIRECTOR" || r.role === "HEAD_OF_SALES");
    for (const r of leaders) {
      const last = await prisma.staffNotice.findFirst({
        where: { agentId: r.id, dedupKey: { startsWith: "shabnam-price-summary:" } },
        orderBy: { createdAt: "desc" },
        select: { dedupKey: true },
      });
      if (last?.dedupKey?.split(":")[1] === listKey) continue;
      await sendStaffNotice({ agentId: r.id, kind: "shabnam_price_watch", html: text, dedupKey: `shabnam-price-summary:${listKey}:${r.id}:${now.getTime()}`, subject: "Цена не по рынку" });
    }
  }
  return { alerts: alerts.length, sent };
}
