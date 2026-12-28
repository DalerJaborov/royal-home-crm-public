/**
 * ТЕКСТ МОНТАЖЁРУ «ЦЕНА НА КАРТИНКЕ» (28.12.2026). Отдельный модуль без связей с публикацией: его зовут и перемонтаж
 * (lib/publishedVideoFix.ts — кнопка без комментария), и дверь после смены цены (lib/priceChangeFollowUp.ts).
 */
import { propertyPriceTjs } from "@royal-home/shared";
import { prisma } from "../db.js";
import { loadUsdRateInfo } from "./money.js";

const sum = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/gu, " ");

export const PRICE_IN_PICTURE_REMAKE_COMMENT = (price: string) =>
  `Цена нарисована на самой картинке ролика, CRM не может её заменить. Новая цена: ${price}. Уберите цену с картинки (или поставьте новую). ` +
  "Исходники возьмите из прошлой передачи в этом чате.";

/** Текст монтажёру для перемонтажа «цена на картинке» с ценой карточки сейчас (кнопка в карточке шлёт без комментария). */
export async function priceInPictureComment(propertyId: string): Promise<string> {
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { price: true, currency: true } });
  const rate = p?.currency === "USD" ? (await loadUsdRateInfo()).rate : null;
  const card = p ? propertyPriceTjs(p.price.toString(), p.currency, rate) : null;
  return PRICE_IN_PICTURE_REMAKE_COMMENT(card != null ? `${sum(card)} сомони` : "в карточке объекта");
}
