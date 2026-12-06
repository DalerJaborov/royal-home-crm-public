/**
 * «ПРЕДЛОЖИТЬ СНИЗИТЬ ЦЕНУ» (06.12.2026): руководитель нажимает кнопку на карточке «Наши объекты дороже рынка», и
 * ответственному агенту уходит одно уведомление «обсудите цену с собственником». Это просьба, а не автомат:
 * шлёт человек, не чаще раза в сутки на объект («редко беспокоить»).
 *
 * Единственная дверь отправки — sendPushToAgent (лента + колокольчик + тихие часы + маска телефона + личное
 * отключение вида `market_price_review`). Повтор гасится по строке ленты с тем же tag: проверка идёт по базе
 * (переживает перезапуск) и по памяти процесса (запись в ленту делается «в отрыве», без await, и двойной клик
 * успел бы проскочить в это окно).
 *
 * Отказы — по шагам, от дешёвых к дорогим: нет объекта в продаже (404) → нет ответственного (409) → сам себе (400)
 * → цена объекта СЕЙЧАС (свежая из базы, не из кэша списка) не выше рынка / похожа на ошибку в карточке (409) →
 * повтор за сутки по паре (объект, получатель) (alreadySent) → отправка; sendPushToAgent вернул 0 — честно «не доставлено», без метки.
 */
import type { MarketPriceReviewResponse } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { loadMoneyContext, toTjs } from "../money.js";
import { sendPushToAgent } from "../../push.js";
import { findOverpricedPropertiesCached } from "./overpriced.js";
import { verdictFor } from "./similarComps.js";

export const PRICE_REVIEW_REPEAT_MS = 24 * 3600_000;

export type PriceReviewResult =
  | { ok: true; body: MarketPriceReviewResponse; recipientId: string; diffPercent: number }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Что уже отправили в этом процессе: «объект|получатель» → время. Подстраховка к строке ленты, см. шапку файла. */
const sentAt = new Map<string, number>();

export function resetPriceReviewMemory(): void {
  sentAt.clear();
}

export const priceReviewTag = (propertyId: string): string => `market-price-review:${propertyId}`;
const memoryKey = (propertyId: string, recipientId: string): string => `${propertyId}|${recipientId}`;

export async function requestPriceReview(propertyId: string, requesterId: string, now: number = Date.now()): Promise<PriceReviewResult> {
  for (const [key, at] of sentAt) if (now - at >= PRICE_REVIEW_REPEAT_MS) sentAt.delete(key);

  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: {
      id: true, shortId: true, status: true, deletedAt: true, assignedAgentId: true, intakeAgentId: true, price: true, currency: true,
    },
  });
  if (!property || property.deletedAt || property.status !== "AVAILABLE") {
    return { ok: false, status: 404, error: "Объект не найден или уже не в продаже" };
  }
  const recipientId = property.assignedAgentId ?? property.intakeAgentId;
  if (!recipientId) return { ok: false, status: 409, error: "У объекта нет ответственного агента" };
  if (recipientId === requesterId) return { ok: false, status: 400, error: "Это ваш объект: разберите цену в его карточке" };

  const recipient = await prisma.agent.findUnique({ where: { id: recipientId }, select: { fullName: true, isActive: true } });
  if (!recipient || !recipient.isActive) return { ok: false, status: 409, error: "У объекта нет ответственного агента" };
  const recipientName = recipient.fullName.trim().split(/\s+/)[0] || recipient.fullName;

  // Ориентир рынка берём из списка, что видит экран (кэш 10 минут), а ЦЕНУ объекта читаем свежую из базы:
  // за эти минуты агент мог её снизить, и тогда просьба «снизьте» уже не к месту.
  const list = await findOverpricedPropertiesCached();
  const item = list.items.find((i) => i.propertyId === propertyId);
  if (!item) return { ok: false, status: 409, error: "Сейчас цена объекта не выше рынка" };
  const money = await loadMoneyContext();
  const freshAsking = property.price == null ? 0 : Math.round(toTjs(property.price as never, property.currency, money));
  const fresh = verdictFor(freshAsking, item.estimatedPriceTjs);
  if (fresh.diffPercent == null || !(fresh.verdict === "above" || (fresh.verdict === "suspect" && fresh.diffPercent > 0))) {
    return { ok: false, status: 409, error: "Цена уже в рынке" };
  }
  if (fresh.verdict === "suspect") return { ok: false, status: 409, error: "Цена похожа на ошибку в карточке: сначала проверьте данные объекта" };
  const diffPercent = fresh.diffPercent;

  const tag = priceReviewTag(propertyId);
  const key = memoryKey(propertyId, recipientId);
  const already: PriceReviewResult = { ok: true, body: { alreadySent: true, delivered: true, recipientName }, recipientId, diffPercent };
  const lastInMemory = sentAt.get(key);
  if (lastInMemory != null && now - lastInMemory < PRICE_REVIEW_REPEAT_MS) return already;
  // Метку ставим СРАЗУ, до первого await: параллельный второй клик увидит её и не отправит второй раз.
  sentAt.set(key, now);
  let delivered: number;
  try {
    const recent = await prisma.notification.findFirst({
      where: { agentId: recipientId, tag, createdAt: { gte: new Date(now - PRICE_REVIEW_REPEAT_MS) } },
      select: { id: true },
    });
    if (recent) return already;
    delivered = await sendPushToAgent(recipientId, {
      kind: "market_price_review",
      title: `Цена выше рынка: №${property.shortId}`,
      body: `Просят на ${diffPercent}% выше похожих объявлений. Обсудите цену с собственником.`,
      url: `/properties/${property.shortId}`,
      tag,
    });
  } catch (err) {
    sentAt.delete(key);
    throw err;
  }
  // 0 — агент отключил этот вид уведомлений (или тихие часы/нет устройств): не говорим «Отправлено» и не гасим повтор.
  if (delivered <= 0) sentAt.delete(key);
  return { ok: true, body: { alreadySent: false, delivered: delivered > 0, recipientName }, recipientId, diffPercent };
}
