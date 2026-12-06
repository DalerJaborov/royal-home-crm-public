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
 * → цена объекта сейчас не выше рынка / похожа на ошибку в карточке (409) → повтор за сутки (alreadySent).
 */
import type { MarketPriceReviewResponse } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { sendPushToAgent } from "../../push.js";
import { findOverpricedPropertiesCached } from "./overpriced.js";

export const PRICE_REVIEW_REPEAT_MS = 24 * 3600_000;

export type PriceReviewResult =
  | { ok: true; body: MarketPriceReviewResponse; recipientId: string; diffPercent: number }
  | { ok: false; status: 400 | 404 | 409; error: string };

/** Что уже отправили в этом процессе: propertyId → время. Подстраховка к строке ленты, см. шапку файла. */
const sentAt = new Map<string, number>();

export function resetPriceReviewMemory(): void {
  sentAt.clear();
}

export const priceReviewTag = (propertyId: string): string => `market-price-review:${propertyId}`;

export async function requestPriceReview(propertyId: string, requesterId: string, now: number = Date.now()): Promise<PriceReviewResult> {
  for (const [id, at] of sentAt) if (now - at >= PRICE_REVIEW_REPEAT_MS) sentAt.delete(id);

  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: { id: true, shortId: true, status: true, deletedAt: true, assignedAgentId: true, intakeAgentId: true },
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

  // Отклонение берём из того же списка, что видит экран: в тексте то же число, на которое нажали.
  const list = await findOverpricedPropertiesCached();
  const item = list.items.find((i) => i.propertyId === propertyId);
  if (!item) return { ok: false, status: 409, error: "Сейчас цена объекта не выше рынка" };
  if (item.suspect) return { ok: false, status: 409, error: "Цена похожа на ошибку в карточке: сначала проверьте данные объекта" };

  const tag = priceReviewTag(propertyId);
  const already: PriceReviewResult = { ok: true, body: { alreadySent: true, recipientName }, recipientId, diffPercent: item.diffPercent };
  const lastInMemory = sentAt.get(propertyId);
  if (lastInMemory != null && now - lastInMemory < PRICE_REVIEW_REPEAT_MS) return already;
  // Метку ставим СРАЗУ, до первого await: параллельный второй клик увидит её и не отправит второй раз.
  sentAt.set(propertyId, now);
  try {
    const recent = await prisma.notification.findFirst({
      where: { agentId: recipientId, tag, createdAt: { gte: new Date(now - PRICE_REVIEW_REPEAT_MS) } },
      select: { id: true },
    });
    if (recent) return already;
    await sendPushToAgent(recipientId, {
      kind: "market_price_review",
      title: `Цена выше рынка: №${property.shortId}`,
      body: `Просят на ${item.diffPercent}% выше похожих объявлений. Обсудите цену с собственником.`,
      url: `/properties/${property.shortId}`,
      tag,
    });
  } catch (err) {
    sentAt.delete(propertyId);
    throw err;
  }
  return { ok: true, body: { alreadySent: false, recipientName }, recipientId, diffPercent: item.diffPercent };
}
