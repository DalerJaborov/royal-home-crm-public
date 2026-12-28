/**
 * ТЕКСТ МОНТАЖЁРУ «ЦЕНА НА КАРТИНКЕ» (28.12.2026). Отдельный модуль без связей с публикацией: его зовут и перемонтаж
 * (lib/publishedVideoFix.ts — кнопка без комментария), и дверь после смены цены (lib/priceChangeFollowUp.ts).
 * Исходники ещё лежат на сервере — уйдут файлами обычной отправкой, и про «прошлую передачу в чате» не пишем (ревью #678).
 */
import { propertyPriceTjs } from "@royal-home/shared";
import { prisma } from "../db.js";
import { loadUsdRateInfo } from "./money.js";

const sum = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/gu, " ");

export const PRICE_IN_PICTURE_REMAKE_COMMENT = (price: string, opts: { sourcesOnServer?: boolean } = {}) =>
  `Цена нарисована на самой картинке ролика, CRM не может её заменить. Новая цена: ${price}. Уберите цену с картинки (или поставьте новую).` +
  (opts.sourcesOnServer ? "" : " Исходники возьмите из прошлой передачи в этом чате.");

/** Текст монтажёру для перемонтажа «цена на картинке» с ценой карточки сейчас (кнопка в карточке шлёт без комментария). */
export async function priceInPictureComment(propertyId: string): Promise<string> {
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { price: true, currency: true, _count: { select: { videos: true } } } });
  const rate = p?.currency === "USD" ? (await loadUsdRateInfo()).rate : null;
  const card = p ? propertyPriceTjs(p.price.toString(), p.currency, rate) : null;
  const price = p?.currency === "USD" ? `$${sum(Number(p.price.toString()))}${card != null ? ` (${sum(card)} сомони)` : ""}` : card != null ? `${sum(card)} сомони` : "в карточке объекта";
  return PRICE_IN_PICTURE_REMAKE_COMMENT(price, { sourcesOnServer: (p?._count.videos ?? 0) > 0 });
}
