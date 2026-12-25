import { formatClientCode } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { dushanbeDateString, dushanbeWallClock } from "../dushanbeTime.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { claimNoticeKeys, releaseNoticeKeys, sendStaffNotice } from "../../telegram/staffNotice.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { plainHumanText } from "./plainText.js";
import { isSubscribed } from "./subscriptions.js";

/**
 * ТРЕНЕР ПО ЗВОНКАМ (28.11.2026, бриф A2 п.4). ИИ уже оценивает каждый звонок (CallAnalysis: балл 0–100, пять
 * навыков, совет) — платно, и раньше этого никто не читал в Telegram. Теперь слабый звонок (балл ниже порога, есть
 * совет) Шабнам коротко разбирает агенту в личку: что получилось, где ошибка, что сказать в следующий раз.
 *
 * Без спама (06.12.2026): по умолчанию ОДНА сводка в день в конце рабочего дня по Душанбе (настройка
 * shabnamCallCoachMode, «сразу» — прежнее поведение). Только слабые звонки, один звонок — один раз (ключ повода). Агент отписывается словами («не присылай разбор звонков») или кнопкой «Не присылать такое».
 * Директору и РОП сводка по звонкам приходит в итоге дня, а не по каждому звонку.
 */

/** Звонок слабее этого балла (из 100) — «слабый». */
export const WEAK_CALL_SCORE = 50;
/** Смотрим оценки не старше этого: старые звонки разбирать поздно. */
const LOOKBACK_MS = 3 * 60 * 60 * 1000;
/** Сводка раз в день: звонки после вчерашней сводки не теряются (с запасом на простой сервера). */
const DAILY_LOOKBACK_MS = 48 * 60 * 60 * 1000;
/** Час сводки по Душанбе (18:00–18:59): позже вечером не пишем вовсе. */
export const DIGEST_HOUR = 18;

const GOOD: Record<string, string> = {
  greeted: "поздоровались и представились",
  foundNeed: "выяснили, что нужно клиенту",
  presentedValue: "рассказали, чем объект хорош",
  handledObjection: "ответили на возражение",
  agreedNextStep: "договорились о следующем шаге",
};
const MISS: Record<string, string> = {
  greeted: "не представились",
  foundNeed: "не выяснили, что нужно клиенту",
  presentedValue: "не рассказали, чем объект хорош",
  handledObjection: "возражение осталось без ответа",
  agreedNextStep: "не договорились о следующем шаге",
};

export interface CoachCall {
  id: string;
  score: number;
  clientCode: string | null;
  flags: Record<keyof typeof GOOD, boolean>;
  coaching: string;
}

export function coachText(calls: CoachCall[]): string {
  const parts = calls.slice(0, 3).map((c) => {
    const keys = Object.keys(GOOD) as Array<keyof typeof GOOD>;
    const good = keys.filter((k) => c.flags[k]).map((k) => GOOD[k]);
    const miss = keys.filter((k) => !c.flags[k]).map((k) => MISS[k]);
    const who = c.clientCode ? `Звонок с ${c.clientCode}` : "Звонок";
    const lines = [`📞 <b>${who}</b>, балл ${c.score} из 100`];
    if (good.length) lines.push(`👍 Хорошо: ${good.slice(0, 2).join(", ")}`);
    if (miss.length) lines.push(`👀 Где потеряли: ${miss.slice(0, 2).join(", ")}`);
    lines.push(`💡 Совет: ${escapeHtml(c.coaching)}`);
    return lines.join("\n");
  });
  const head = calls.length > 1 ? `Разобрала ваши звонки, их ${calls.length}. Коротко по главному.` : "Послушала ваш звонок, вот что заметила.";
  const tail = calls.length > 3 ? `\n\nОстальные ${calls.length - 3} покажу, если спросите «разбери мои звонки».` : "";
  return plainHumanText([head, ...parts].join("\n\n") + tail);
}

export async function runCallCoach(now = new Date()): Promise<{ agents: number; sent: number }> {
  if (!(await automationSwitchOn("shabnamCallCoachEnabled"))) return cronSkipped("off", "выключатель", { agents: 0, sent: 0 });
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamCallCoachMode: true } });
  const daily = settings?.shabnamCallCoachMode !== "instant";
  if (daily && dushanbeWallClock(now).getUTCHours() !== DIGEST_HOUR) return cronSkipped("hours", "не тот час", { agents: 0, sent: 0 });
  const lookback = daily ? DAILY_LOOKBACK_MS : LOOKBACK_MS;
  const rows = await prisma.callAnalysis.findMany({
    where: { createdAt: { gte: new Date(now.getTime() - lookback) }, score: { lt: WEAK_CALL_SCORE }, coaching: { not: null } },
    select: {
      id: true, agentId: true, score: true, coaching: true, greeted: true, foundNeed: true, presentedValue: true, handledObjection: true, agreedNextStep: true,
      agent: { select: { role: true, isActive: true, telegramChatId: true } },
      interaction: { select: { client: { select: { shortId: true, kind: true } } } },
    },
    orderBy: { createdAt: "asc" },
    take: 2000,
  });
  const byAgent = new Map<string, typeof rows>();
  for (const r of rows) if (r.agent.isActive && r.agent.telegramChatId) byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r]);
  let sent = 0;
  for (const [agentId, calls] of byAgent) {
    if (!(await isSubscribed(agentId, calls[0]!.agent.role, "call_coach"))) continue;
    // Раз в день — значит раз: ключ суток занимается один раз, поздний звонок ждёт завтрашней сводки.
    const dayKey = `shabnam-coach-day:${agentId}:${dushanbeDateString(now)}`;
    if (daily && (await claimNoticeKeys(agentId, "shabnam_call_coach", [dayKey], () => "Разбор звонков за день")).length === 0) continue;
    const claimed = await claimNoticeKeys(agentId, "shabnam_call_coach", calls.map((c) => `shabnam-coach:${c.id}`), () => "Разбор звонка");
    const fresh = calls.filter((c) => claimed.includes(`shabnam-coach:${c.id}`));
    // Нечего слать — ключ суток отдаём: звонок, разобранный чуть позже в тот же час, ещё успеет.
    if (fresh.length === 0) { if (daily) await releaseNoticeKeys([dayKey]); continue; }
    const html = coachText(fresh.map((c) => ({
      id: c.id, score: c.score, coaching: c.coaching ?? "",
      clientCode: c.interaction?.client ? formatClientCode(c.interaction.client.shortId, c.interaction.client.kind) : null,
      flags: { greeted: c.greeted, foundNeed: c.foundNeed, presentedValue: c.presentedValue, handledObjection: c.handledObjection, agreedNextStep: c.agreedNextStep },
    })));
    const status = await sendStaffNotice({ agentId, kind: "shabnam_call_coach", html, attachKeys: daily ? [dayKey, ...claimed] : claimed, subject: "Разбор звонка" });
    if (status === "sent") sent++;
  }
  return { agents: byAgent.size, sent };
}
