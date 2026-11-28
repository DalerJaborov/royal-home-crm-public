import { formatPropertyCode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { fmtNum, plainHumanText } from "./plainText.js";
import { isSubscribed } from "./subscriptions.js";

/**
 * «ВАШ ОБЪЕКТ ВИСИТ НА SOMON/PAYDO» ОТ ШАБНАМ (28.11.2026). Зовётся из lib/market/ownMatch.ts только для «точных»
 * совпадений (телефон собственника или фото + два признака): «возможно» агенту не пишем. Один повод — одно
 * сообщение (dedupKey по паре). Телефон продавца в тексте не появляется никогда.
 */
export interface MarketMatchNoticeInput {
  matchId: string;
  agentId: string;
  propertyShortId: number;
  propertyTitle: string;
  site: string;
  listingUrl: string;
  listingPriceTjs: number | null;
  ourPriceTjs: number | null;
  /** Почему уверены, словами: «совпали фото, телефон собственника, комнаты, площадь». */
  why: string;
}

export function marketMatchText(i: MarketMatchNoticeInput): string {
  const code = formatPropertyCode(i.propertyShortId);
  let price = "";
  if (i.listingPriceTjs != null && i.ourPriceTjs != null) {
    const diff = i.listingPriceTjs - i.ourPriceTjs;
    price = diff === 0
      ? ` за ту же цену, ${fmtNum(i.listingPriceTjs)} с.`
      : ` за ${fmtNum(i.listingPriceTjs)} с., это на ${fmtNum(Math.abs(diff))} ${diff < 0 ? "дешевле" : "дороже"}, чем у нас (${fmtNum(i.ourPriceTjs)}).`;
  } else if (i.listingPriceTjs != null) price = ` за ${fmtNum(i.listingPriceTjs)} с.`;
  const lines = [
    `Ваш ${code} «${escapeHtml(i.propertyTitle)}» висит на ${escapeHtml(i.site)}${price}`,
    `Уверена, потому что ${escapeHtml(i.why || "совпали признаки")}.`,
    `<a href="${escapeHtml(i.listingUrl)}">Объявление</a>. Стоит поговорить с собственником.`,
  ];
  return plainHumanText(lines.join("\n"));
}

export async function notifyShabnamMarketMatch(i: MarketMatchNoticeInput): Promise<boolean> {
  if (!(await automationSwitchOn("shabnamMarketMatchEnabled"))) return false;
  const agent = await prisma.agent.findUnique({ where: { id: i.agentId }, select: { role: true } });
  if (!agent || !(await isSubscribed(i.agentId, agent.role, "market_match"))) return false;
  const status = await sendStaffNotice({
    agentId: i.agentId,
    kind: "shabnam_market_match",
    html: marketMatchText(i),
    dedupKey: `shabnam-market-match:${i.matchId}`,
    subject: formatPropertyCode(i.propertyShortId),
  });
  return status === "sent";
}
