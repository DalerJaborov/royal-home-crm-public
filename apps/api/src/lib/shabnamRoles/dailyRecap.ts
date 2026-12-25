import { formatPropertyCode } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { sendHtmlMessage, sendPhotoBuffer, type TelegramInlineButton } from "../../telegram/api.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { buildAdSpendReport } from "../ads/adSpendReport.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeDateString, dushanbeDayRange } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { pickVariant, renderCard } from "./card.js";
import { fmtNum, plainHumanText } from "./plainText.js";
import { subscribersOf } from "./subscriptions.js";
import { heldShowingsWhere, upcomingShowingsWhere } from "../conductedShowing.js";

/**
 * ИТОГ ДНЯ ОТ ШАБНАМ В 22:00 ПО ДУШАНБЕ (28.11.2026, бриф A2 п.3). Директору, РОП и всем, кто подписался словами
 * («присылай мне каждый день итог»). Числа — из базы одним проходом на всех получателей (не по запросу на
 * человека), текст — короткий живой, картинка — фирменная карточка. Один день = одно сообщение (dedupKey).
 */

/** Объект без показов столько дней — «завис». */
export const STALE_PROPERTY_DAYS = 14;

export interface DailyRecapNumbers {
  day: string;
  newClients: number;
  showingsDone: number;
  showingsTomorrow: number;
  dealsClosed: Array<{ property: string; agent: string }>;
  calls: number;
  rated: number;
  avgScore: number | null;
  bestCaller: { name: string; avg: number; n: number } | null;
  weakestSkill: string | null;
  staleProperties: number;
  adSpendTjs: number;
  adConversations: number;
}

const SKILLS: Record<string, string> = {
  greeted: "приветствие",
  foundNeed: "выяснить потребность",
  presentedValue: "рассказать о ценности",
  handledObjection: "отработать возражение",
  agreedNextStep: "договориться о следующем шаге",
};

export async function collectDailyRecap(now = new Date()): Promise<DailyRecapNumbers> {
  const { start, end } = dushanbeDayRange(now);
  const tomorrow = dushanbeDayRange(new Date(end.getTime() + 60_000));
  const staleSince = new Date(now.getTime() - STALE_PROPERTY_DAYS * 86_400_000);
  const [newClients, showingsDone, showingsTomorrow, deals, calls, analyses, staleProperties, ads] = await Promise.all([
    prisma.client.count({ where: { createdAt: { gte: start, lte: end }, deletedAt: null } }),
    prisma.interaction.count({ where: heldShowingsWhere({ gte: start, lte: end }, now) }),
    prisma.interaction.count({ where: { AND: [upcomingShowingsWhere(now), { nextActionDate: { gte: tomorrow.start, lte: tomorrow.end } }] } }),
    prisma.deal.findMany({
      where: { stage: "COMPLETED", closedAt: { gte: start, lte: end } },
      select: { property: { select: { shortId: true } }, agent: { select: { fullName: true } } },
      take: 20,
    }),
    prisma.interaction.count({ where: { type: "CALL", archiveReview: false, createdAt: { gte: start, lte: end } } }),
    prisma.callAnalysis.findMany({
      where: { createdAt: { gte: start, lte: end } },
      select: { score: true, agentId: true, greeted: true, foundNeed: true, presentedValue: true, handledObjection: true, agreedNextStep: true, agent: { select: { fullName: true } } },
      take: 2000,
    }),
    prisma.property.count({
      where: { status: "AVAILABLE", deletedAt: null, createdAt: { lt: staleSince }, interactions: { none: heldShowingsWhere({ gte: staleSince }, now) } },
    }),
    buildAdSpendReport({ from: start, to: end }).catch(() => null),
  ]);
  const byAgent = new Map<string, { name: string; n: number; sum: number }>();
  for (const a of analyses) {
    const cur = byAgent.get(a.agentId) ?? { name: a.agent.fullName, n: 0, sum: 0 };
    cur.n++;
    cur.sum += a.score;
    byAgent.set(a.agentId, cur);
  }
  const best = [...byAgent.values()].filter((a) => a.n >= 2).sort((a, b) => b.sum / b.n - a.sum / a.n)[0];
  let weakestSkill: string | null = null;
  if (analyses.length >= 3) {
    const share = (k: keyof typeof SKILLS) => analyses.filter((a) => a[k as "greeted"]).length / analyses.length;
    const worst = (Object.keys(SKILLS) as Array<keyof typeof SKILLS>).sort((a, b) => share(a) - share(b))[0]!;
    if (share(worst) < 0.6) weakestSkill = SKILLS[worst]!;
  }
  return {
    day: dushanbeDateString(now),
    newClients,
    showingsDone,
    showingsTomorrow,
    dealsClosed: deals.map((d) => ({ property: formatPropertyCode(d.property.shortId), agent: d.agent.fullName })),
    calls,
    rated: analyses.length,
    avgScore: analyses.length ? Math.round(analyses.reduce((s, a) => s + a.score, 0) / analyses.length) : null,
    bestCaller: best ? { name: best.name, avg: Math.round(best.sum / best.n), n: best.n } : null,
    weakestSkill,
    staleProperties,
    adSpendTjs: Math.round(ads?.totals.spendTjs ?? 0),
    adConversations: ads?.totals.conversations ?? 0,
  };
}

/** Текст итога: коротко, как человек в мессенджере. Пустой день — честно одной строкой. */
export function dailyRecapText(n: DailyRecapNumbers): string {
  const lines: string[] = [];
  const quiet = n.newClients + n.showingsDone + n.dealsClosed.length + n.calls === 0;
  if (quiet) return plainHumanText(`Итог дня ${n.day}: тихо, ни заявок, ни показов, ни звонков в CRM. Завтра показов: ${n.showingsTomorrow}.`);
  lines.push(`<b>Итог дня, ${n.day}</b>`);
  lines.push(`Новых заявок ${n.newClients}, показов ${n.showingsDone}, на завтра запланировано ${n.showingsTomorrow}.`);
  if (n.dealsClosed.length) {
    lines.push(`Сделки: ${n.dealsClosed.map((d) => `${d.property} (${escapeHtml(d.agent)})`).join(", ")}. Это главное за день.`);
  }
  if (n.calls) {
    let calls = `Звонков ${n.calls}`;
    if (n.avgScore != null) calls += `, ИИ оценил ${n.rated}, средний балл ${n.avgScore} из 100`;
    lines.push(`${calls}.`);
    if (n.bestCaller) lines.push(`Лучше всех звонил(а) ${escapeHtml(n.bestCaller.name)}: ${n.bestCaller.avg} в среднем за ${n.bestCaller.n} звонка.`);
    if (n.weakestSkill) lines.push(`Слабое место команды сегодня: ${n.weakestSkill}.`);
  }
  if (n.staleProperties) lines.push(`Без показов ${STALE_PROPERTY_DAYS}+ дней: ${n.staleProperties} объектов. Могу назвать каждый.`);
  if (n.adSpendTjs > 0) {
    lines.push(n.adConversations > 0
      ? `Реклама: ${fmtNum(n.adSpendTjs)} с., переписок ${n.adConversations}, примерно ${fmtNum(n.adSpendTjs / n.adConversations)} с. за переписку.`
      : `Реклама потратила ${fmtNum(n.adSpendTjs)} с. и пока без переписок.`);
  }
  return plainHumanText(lines.join("\n"));
}

export async function sendDailyRecap(now = new Date()): Promise<{ sent: number; recipients: number }> {
  if (!(await automationSwitchOn("shabnamDailyRecapEnabled"))) return cronSkipped("off", "выключатель", { sent: 0, recipients: 0 });
  const day = dushanbeDateString(now);
  // Повторный тик (22:15, 22:30…) досылает только тем, до кого не дошло: остальным уже есть ключ повода.
  const all = await subscribersOf("daily_recap");
  const done = new Set((await prisma.staffNotice.findMany({
    where: { dedupKey: { in: all.map((r) => `shabnam-daily-recap:${day}:${r.id}`) } },
    select: { agentId: true },
  })).map((x) => x.agentId));
  const recipients = all.filter((r) => !done.has(r.id));
  if (recipients.length === 0) return { sent: 0, recipients: 0 };
  const n = await collectDailyRecap(now);
  const text = dailyRecapText(n);
  let image: Buffer | null = null;
  try {
    image = await renderCard({
      kicker: `Итог дня · ${n.day}`,
      title: n.dealsClosed.length ? `Сделок сегодня: ${n.dealsClosed.length}` : `Показов сегодня: ${n.showingsDone}`,
      metrics: [
        { label: "новых заявок", value: String(n.newClients) },
        { label: "показов", value: String(n.showingsDone) },
        { label: "звонков", value: String(n.calls) },
        { label: "средний балл звонка", value: n.avgScore != null ? String(n.avgScore) : "нет" },
        { label: "сделок", value: String(n.dealsClosed.length) },
        { label: `без показов ${STALE_PROPERTY_DAYS}+ дней`, value: String(n.staleProperties) },
      ],
      source: `Источник: CRM Royal Home, записи за ${n.day} (звонков с оценкой n = ${n.rated})`,
      variant: pickVariant(`recap:${n.day}`),
      at: now,
    });
  } catch (err) {
    void logSystemError("telegram", `Картинка итога дня не нарисовалась: ${String(err)}`, { dedupKey: "shabnam-recap-card" });
  }
  let sent = 0;
  for (const r of recipients) {
    const status = await sendStaffNotice({
      agentId: r.id,
      kind: "shabnam_daily_recap",
      dedupKey: `shabnam-daily-recap:${n.day}:${r.id}`,
      subject: `Итог дня ${n.day}`,
      ...(image
        ? { deliver: (chatId: string, rows, mask) => deliverWithCaptionLimit(chatId, image!, mask(text), rows) }
        : { html: text }),
    });
    if (status === "sent") sent++;
  }
  return { sent, recipients: recipients.length };
}

/** Подпись к фото в Telegram — до 1024 знаков. Длинный итог: под фото первая строка, весь текст следом. */
export const CAPTION_LIMIT = 1024;

export async function deliverWithCaptionLimit(chatId: string, image: Buffer, html: string, rows: TelegramInlineButton[][]): Promise<unknown> {
  if (html.length <= CAPTION_LIMIT) return sendPhotoBuffer(chatId, image, html, rows, { parseMode: "HTML" });
  const firstLine = html.split(String.fromCharCode(10))[0] ?? "";
  await sendPhotoBuffer(chatId, image, firstLine.slice(0, CAPTION_LIMIT), undefined, { parseMode: "HTML" });
  return sendHtmlMessage(chatId, html, undefined, rows.length ? rows : undefined);
}
