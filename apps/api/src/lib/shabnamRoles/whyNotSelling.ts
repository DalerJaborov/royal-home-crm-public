import { formatPropertyCode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { sendPhotoBuffer } from "../../telegram/api.js";
import { conductedShowingBaseWhere } from "../conductedShowing.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { toOverpricedCandidate } from "../market/overpriced.js";
import { loadSegmentRows } from "../market/segments.js";
import { loadMoneyContext } from "../money.js";
import { pickVariant, renderCard } from "./card.js";
import { fmtNum, plainHumanText } from "./plainText.js";
import { PRICE_ALERT_PERCENT, priceCard, segmentPosition } from "./priceWatch.js";
import { hidePhonesCompletely } from "../phoneTextMask.js";

/**
 * «ПОЧЕМУ НЕ ПРОДАЁТСЯ» ДЛЯ СОБСТВЕННИКА (28.11.2026, бриф E п.3). Агент просит — Шабнам собирает две карточки:
 * цена против рынка сегмента (распределение цен, медиана, n) и интерес к объекту (сколько дней в продаже, просмотры
 * на сайте, показы, что смущало после показов) + совет. Шлёт агенту в личку, пересылает собственнику он сам.
 * Телефонов и имён клиентов в карточках нет. Цифры — из базы.
 */
export interface WhyNotSellingFacts {
  code: string;
  title: string;
  daysListed: number;
  views30: number;
  contactClicks30: number;
  showings: number;
  redFlags: string[];
  diffPercent: number | null;
  medianPerSqm: number | null;
  n: number | null;
}

export function whyAdvice(f: WhyNotSellingFacts): string {
  if (f.diffPercent != null && f.diffPercent >= PRICE_ALERT_PERCENT) return `Главное: цена на ${f.diffPercent}% выше похожих объявлений. Снижение до рынка обычно даёт показы в первые две недели.`;
  if (f.views30 > 100 && f.showings === 0) return "Объект смотрят, но не звонят: стоит обновить фото и описание, первым фото поставить самую светлую комнату.";
  if (f.showings >= 3 && f.redFlags.length) return `Показы есть, но после них смущает: ${f.redFlags.slice(0, 2).join(", ")}. Об этом стоит честно поговорить с собственником.`;
  if (f.views30 < 30) return "Объект мало видят: нужна реклама или новый ролик.";
  return "Цена в рынке, объект видят. Дайте ещё немного времени и держите связь с теми, кто смотрел.";
}

export async function collectWhyNotSelling(propertyId: string, now = new Date()): Promise<{ facts: WhyNotSellingFacts; price: Awaited<ReturnType<typeof segmentPosition>> } | null> {
  const p = await prisma.property.findUnique({
    where: { id: propertyId },
    select: {
      id: true, shortId: true, title: true, rooms: true, areaSqm: true, price: true, currency: true, condition: true, createdAt: true, assignedAgentId: true,
      district: { select: { name: true, city: true } },
    },
  });
  if (!p) return null;
  const since30 = new Date(now.getTime() - 30 * 86_400_000);
  const [site, showings, post, money] = await Promise.all([
    prisma.sitePropertyDay.aggregate({ where: { propertyId: p.id, day: { gte: since30 } }, _sum: { views: true, phoneClicks: true, whatsappClicks: true, telegramClicks: true } }),
    prisma.interaction.count({ where: { propertyId: p.id, ...conductedShowingBaseWhere(now) } }),
    prisma.postShowingCall.findMany({ where: { propertyId: p.id, talkedAt: { not: null } }, select: { redFlags: true }, take: 20 }),
    loadMoneyContext(),
  ]);
  const cand = toOverpricedCandidate(p, money);
  const price = cand ? segmentPosition({ ...cand, agentId: p.assignedAgentId ?? "" }, (await loadSegmentRows({ city: p.district?.city ?? "Душанбе" })).rows) : null;
  return {
    price,
    facts: {
      code: formatPropertyCode(p.shortId),
      // В подсказку модели и в текст сотруднику: номер собственника закрыт целиком.
      title: hidePhonesCompletely(p.title),
      daysListed: Math.max(0, Math.floor((now.getTime() - p.createdAt.getTime()) / 86_400_000)),
      views30: site._sum.views ?? 0,
      contactClicks30: (site._sum.phoneClicks ?? 0) + (site._sum.whatsappClicks ?? 0) + (site._sum.telegramClicks ?? 0),
      showings,
      redFlags: [...new Set(post.flatMap((x) => x.redFlags))].slice(0, 4),
      diffPercent: price?.diffPercent ?? null,
      medianPerSqm: price?.medianPerSqm ?? null,
      n: price?.n ?? null,
    },
  };
}

/** Карточки агенту в личку. Возвращает краткий текст фактов для ответа модели. */
export async function sendWhyNotSelling(agentChatId: string, propertyId: string, now = new Date()): Promise<WhyNotSellingFacts | null> {
  const data = await collectWhyNotSelling(propertyId, now);
  if (!data) return null;
  const f = data.facts;
  if (data.price) await sendPhotoBuffer(agentChatId, await priceCard(data.price, now));
  const card = await renderCard({
    kicker: "Почему объект ещё не продан",
    title: `${f.code}: ${f.daysListed} дн. в продаже`,
    metrics: [
      { label: "просмотров на сайте за 30 дней", value: fmtNum(f.views30) },
      { label: "нажатий «позвонить/написать»", value: fmtNum(f.contactClicks30) },
      { label: "показов", value: String(f.showings) },
      { label: "цена против рынка", value: f.diffPercent == null ? "мало данных" : `${f.diffPercent > 0 ? "+" : ""}${f.diffPercent}%` },
    ],
    lines: [plainHumanText(whyAdvice(f))],
    source: `Источник: CRM Royal Home и сайт, ${dushanbeDateString(now)}${f.n ? `; рынок: объявлений n = ${f.n}` : ""}`,
    variant: pickVariant(`why:${propertyId}:${dushanbeDateString(now)}`),
    at: now,
  });
  await sendPhotoBuffer(agentChatId, card, plainHumanText(`${f.code} для собственника. Перешлите ему, телефонов и имён клиентов здесь нет.`));
  return f;
}
