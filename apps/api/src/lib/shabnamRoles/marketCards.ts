import { prisma } from "../../db.js";
import { sendPhotoBuffer } from "../../telegram/api.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { pickVariant, renderCard } from "./card.js";
import type { compareMarket } from "./marketCompare.js";
import { fmtNum } from "./plainText.js";

/**
 * КАРТОЧКИ РЫНКА RU + TJ (28.11.2026, бриф A2 п.8–9). Те же числа, что ответ compare_market, две карточки:
 * по-русски и по-таджикски, оформление чередуется (pickVariant по дню и сегменту). Шлём спросившему в личку —
 * дальше он пересылает сам. Таджикские подписи короткие и простые; носителю показать перед широкой рассылкой.
 */
type Compare = Awaited<ReturnType<typeof compareMarket>>;

function segmentName(q: Compare["query"], lang: "ru" | "tj"): string {
  const parts: string[] = [];
  if (q.district) parts.push(q.district);
  if (q.rooms) parts.push(lang === "ru" ? `${q.rooms}-комн.` : `${q.rooms}-хонагӣ`);
  if (q.building) parts.push(lang === "ru" ? (q.building === "new" ? "новостройка" : "вторичка") : (q.building === "new" ? "бинои нав" : "бинои кӯҳна"));
  return parts.join(", ") || (lang === "ru" ? "весь Душанбе" : "тамоми Душанбе");
}

export async function marketCardImages(res: Compare, now = new Date()): Promise<Buffer[]> {
  const crm = res.methods.find((m) => m.method === "crm")!;
  const base = pickVariant(`market:${dushanbeDateString(now)}:${segmentName(res.query, "ru")}`);
  const source = `Somon и Paydo, n = ${res.all.n}, ${res.from ?? ""}–${res.to ?? ""}`;
  const ru = await renderCard({
    kicker: "Рынок квартир · Душанбе",
    title: `${segmentName(res.query, "ru")}: ${fmtNum(res.all.medianPerSqmTjs ?? 0)} с. за м²`,
    metrics: [
      { label: "медиана за м²", value: fmtNum(res.all.medianPerSqmTjs ?? 0) },
      { label: "медиана квартиры", value: fmtNum(res.all.medianPriceTjs ?? 0) },
      { label: "собственники за м²", value: crm.owners.medianPerSqmTjs ? fmtNum(crm.owners.medianPerSqmTjs) : "мало данных" },
      { label: "риэлторы за м²", value: crm.realtors.medianPerSqmTjs ? fmtNum(crm.realtors.medianPerSqmTjs) : "мало данных" },
    ],
    lines: ["Цены объявлений, не сделок. Собственник: " + crm.label + "."],
    source: `Источник: ${source}`,
    variant: base,
    at: now,
  });
  const tj = await renderCard({
    kicker: "Бозори хонаҳо · Душанбе",
    title: `${segmentName(res.query, "tj")}: ${fmtNum(res.all.medianPerSqmTjs ?? 0)} сомонӣ барои 1 м²`,
    metrics: [
      { label: "нархи миёна барои 1 м²", value: fmtNum(res.all.medianPerSqmTjs ?? 0) },
      { label: "нархи миёнаи хона", value: fmtNum(res.all.medianPriceTjs ?? 0) },
      { label: "соҳибхона, барои 1 м²", value: crm.owners.medianPerSqmTjs ? fmtNum(crm.owners.medianPerSqmTjs) : "маълумот кам" },
      { label: "риелторҳо, барои 1 м²", value: crm.realtors.medianPerSqmTjs ? fmtNum(crm.realtors.medianPerSqmTjs) : "маълумот кам" },
    ],
    lines: ["Нархҳои эълонҳо, на нархи фурӯш."],
    source: `Манбаъ: ${source}`,
    variant: (base + 1) % 4,
    at: now,
  });
  return [ru, tj];
}

export async function sendMarketCards(agentId: string, res: Compare): Promise<boolean> {
  if (!(await automationSwitchOn("shabnamMarketCardsEnabled"))) return false;
  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { telegramChatId: true } });
  if (!agent?.telegramChatId) return false;
  const [ru, tj] = await marketCardImages(res);
  await sendPhotoBuffer(agent.telegramChatId, ru!);
  await sendPhotoBuffer(agent.telegramChatId, tj!);
  return true;
}
