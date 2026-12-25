import { formatClientCode, formatPropertyCode } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { currentBuyerMatchingCriteria } from "../clientPropertyMatching.js";
import { conductedShowingWhere } from "../conductedShowing.js";
import { dushanbeTimeString } from "../dushanbeTime.js";
import { buyerWantsFromCriteria, describeBuyerCriteria } from "../market/buyerMatch.js";
import { findOverpricedPropertiesCached } from "../market/overpriced.js";
import { hasExactTime } from "../meetingReminders.js";
import { plainHumanText } from "./plainText.js";
import { isSubscribed } from "./subscriptions.js";
import { hidePhonesCompletely } from "../phoneTextMask.js";

/**
 * ПОДСКАЗКА АГЕНТУ ПЕРЕД ПОКАЗОМ (28.11.2026, бриф E п.5). Примерно за час до показа (окно 45–75 минут) Шабнам
 * пишет агенту: что клиент хотел, что уже смотрел, цена объекта против рынка, что спрашивал и что смущало (из
 * оценок звонков и звонков после прошлых показов). Один показ — одно сообщение. Телефон клиента не пишем: он в CRM.
 */
const FROM_MS = 45 * 60_000;
const TO_MS = 75 * 60_000;

export async function runShowingBriefs(now = new Date()): Promise<number> {
  if (!(await automationSwitchOn("shabnamShowingBriefEnabled"))) return cronSkipped("off", "выключатель", 0);
  const showings = await prisma.interaction.findMany({
    where: {
      type: "SHOWING", completedAt: null, taskCancelledAt: null, agentId: { not: null },
      nextActionDate: { gte: new Date(now.getTime() + FROM_MS), lte: new Date(now.getTime() + TO_MS) },
    },
    select: { id: true, agentId: true, clientId: true, propertyId: true, nextActionDate: true, agent: { select: { role: true } } },
    take: 100,
  });
  if (showings.length === 0) return 0;
  const overpriced = await findOverpricedPropertiesCached().catch(() => null);
  let sent = 0;
  for (const s of showings) {
    if (!s.agentId || !s.nextActionDate || !hasExactTime(s.nextActionDate)) continue;
    if (!(await isSubscribed(s.agentId, s.agent?.role ?? "AGENT", "showing_brief"))) continue;
    const [client, property, seen, objections, flags] = await Promise.all([
      prisma.client.findUnique({ where: { id: s.clientId }, include: { desiredPlaces: true } }),
      s.propertyId ? prisma.property.findUnique({ where: { id: s.propertyId }, select: { shortId: true, title: true } }) : null,
      prisma.interaction.findMany({
        where: { ...conductedShowingWhere(s.clientId, now), id: { not: s.id } },
        select: { property: { select: { shortId: true } } }, orderBy: { nextActionDate: { sort: "desc", nulls: "last" } }, take: 6,
      }),
      prisma.callAnalysis.findMany({ where: { interaction: { clientId: s.clientId } }, select: { objections: true }, orderBy: { createdAt: "desc" }, take: 5 }),
      prisma.postShowingCall.findMany({ where: { clientId: s.clientId, talkedAt: { not: null } }, select: { redFlags: true, quote: true }, orderBy: { talkedAt: "desc" }, take: 3 }),
    ]);
    if (!client) continue;
    const wants = describeBuyerCriteria(await buyerWantsFromCriteria(currentBuyerMatchingCriteria(client))).join(", ");
    const lines = [
      `<b>Через час показ</b>, в ${dushanbeTimeString(s.nextActionDate)}: ${formatClientCode(client.shortId, client.kind)}${property ? `, ${formatPropertyCode(property.shortId)} «${escapeHtml(hidePhonesCompletely(property.title))}»` : ""}.`,
    ];
    if (wants) lines.push(`Хотел(а): ${escapeHtml(wants)}.`);
    const seenCodes = seen.map((x) => (x.property ? formatPropertyCode(x.property.shortId) : null)).filter(Boolean);
    lines.push(seenCodes.length ? `Уже смотрел(а): ${seenCodes.join(", ")}.` : "Это первый показ у клиента.");
    const over = overpriced?.items.find((i) => i.propertyId === s.propertyId);
    if (over) lines.push(`Цена объекта на ${over.diffPercent}% выше похожих объявлений (n = ${over.sampleSize}). Будьте готовы к торгу.`);
    const obj = [...new Set(objections.flatMap((o) => o.objections))].slice(0, 3);
    if (obj.length) lines.push(`В звонках спрашивал(а) и сомневался(ась): ${escapeHtml(obj.join("; "))}.`);
    const red = [...new Set(flags.flatMap((f) => f.redFlags))].slice(0, 3);
    if (red.length) lines.push(`После прошлых показов смущало: ${escapeHtml(red.join("; "))}.`);
    const html = plainHumanText(lines.join("\n"));
    if ((await sendStaffNotice({ agentId: s.agentId, kind: "shabnam_showing_brief", html, dedupKey: `shabnam-showing-brief:${s.id}`, subject: "Перед показом" })) === "sent") sent++;
  }
  return sent;
}
