import { REFUSAL_REASON_LABELS, type RefusalReason } from "@royal-home/shared";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeDateString } from "../dushanbeTime.js";
import { plainHumanText } from "./plainText.js";
import { subscribersOf } from "./subscriptions.js";

/**
 * РАЗБОР ПОТЕРЯННЫХ КЛИЕНТОВ РАЗ В НЕДЕЛЮ (28.11.2026, бриф E п.6). Понедельник, директору и РОП (подписка
 * «разбор потерянных клиентов»): сколько ушло за неделю, на каком шаге (без контакта / после звонка / после показа),
 * у кого чаще и почему.
 *
 * ИСТОЧНИК «УШЁЛ» (ревью 28.11.2026). Client.lostAt после отмены статусов (16.11.2026) никто не ставит — по нему
 * отчёт каждый понедельник врал бы «потерянных нет». Настоящий след ухода — завершение работы с клиентом с причиной
 * (lib/clientRefuse.ts): assignmentRefusedAt + refusalReason («купил через другое агентство», «перестал выходить на
 * связь», «дорого»…). Корзину не берём: туда же уходят склеенные дубли (clientMerge), это не потеря.
 * Совет — правилом по самому большому шагу, цифры — из базы. Имена клиентов не нужны: только коды и счёт.
 */
export type LostStep = "no_contact" | "after_call" | "after_showing";
const STEP_LABEL: Record<LostStep, string> = { no_contact: "без разговора", after_call: "после звонка", after_showing: "после показа" };
const ADVICE: Record<LostStep, string> = {
  no_contact: "Больше всего теряем до первого разговора: важна скорость первого звонка и повторный набор в тот же день.",
  after_call: "Теряем после звонка: в конце разговора договаривайтесь о показе с конкретным временем.",
  after_showing: "Теряем после показа: в тот же день предлагайте ещё два похожих варианта и спрашивайте, что не понравилось.",
};

export interface LostSummary {
  from: string;
  to: string;
  total: number;
  bySteps: Record<LostStep, number>;
  byAgent: Array<{ name: string; n: number }>;
  topReasons: Array<{ text: string; n: number }>;
}

export async function collectLostClients(now = new Date()): Promise<LostSummary> {
  const from = new Date(now.getTime() - 7 * 86_400_000);
  const lost = await prisma.client.findMany({
    where: { assignmentRefusedAt: { gte: from, lte: now }, refusalReason: { not: null } },
    select: {
      id: true, refusalReason: true, assignmentRefusedByAgentId: true, assignedAgent: { select: { fullName: true } },
      interactions: { where: { type: { in: ["CALL", "SHOWING"] }, archiveReview: false }, select: { type: true, completedAt: true }, take: 50 },
    },
    take: 1000,
  });
  const ids = lost.map((c) => c.id);
  const [calls, post] = await Promise.all([
    prisma.callAnalysis.findMany({ where: { interaction: { clientId: { in: ids } } }, select: { objections: true }, take: 3000 }),
    prisma.postShowingCall.findMany({ where: { clientId: { in: ids }, talkedAt: { not: null } }, select: { redFlags: true }, take: 1000 }),
  ]);
  const bySteps: Record<LostStep, number> = { no_contact: 0, after_call: 0, after_showing: 0 };
  const agents = new Map<string, number>();
  const refusedBy = await prisma.agent.findMany({
    where: { id: { in: [...new Set(lost.map((c) => c.assignmentRefusedByAgentId).filter((x): x is string => !!x))] } },
    select: { id: true, fullName: true },
  });
  const nameOf = new Map(refusedBy.map((a) => [a.id, a.fullName]));
  for (const c of lost) {
    const step: LostStep = c.interactions.some((i) => i.type === "SHOWING" && i.completedAt) ? "after_showing" : c.interactions.some((i) => i.type === "CALL") ? "after_call" : "no_contact";
    bySteps[step]++;
    // Чей клиент ушёл — тот, кто завершил работу (карточка после отказа могла уйти другому).
    const name = (c.assignmentRefusedByAgentId && nameOf.get(c.assignmentRefusedByAgentId)) || c.assignedAgent?.fullName || "без агента";
    agents.set(name, (agents.get(name) ?? 0) + 1);
  }
  const reasons = new Map<string, number>();
  for (const c of lost) {
    const label = REFUSAL_REASON_LABELS[c.refusalReason as RefusalReason]?.split(" (")[0] ?? c.refusalReason ?? "";
    if (label) reasons.set(label.toLowerCase(), (reasons.get(label.toLowerCase()) ?? 0) + 1);
  }
  for (const t of [...calls.flatMap((c) => c.objections), ...post.flatMap((p) => p.redFlags)]) {
    const k = t.trim().toLowerCase();
    if (k) reasons.set(k, (reasons.get(k) ?? 0) + 1);
  }
  return {
    from: dushanbeDateString(from), to: dushanbeDateString(now), total: lost.length, bySteps,
    byAgent: [...agents.entries()].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n).slice(0, 6),
    topReasons: [...reasons.entries()].map(([text, n]) => ({ text, n })).sort((a, b) => b.n - a.n).slice(0, 5),
  };
}

export function lostClientsText(s: LostSummary): string {
  if (s.total === 0) return plainHumanText(`Разбор недели ${s.from}–${s.to}: потерянных клиентов нет. Так держать.`);
  const steps = (Object.keys(s.bySteps) as LostStep[]).filter((k) => s.bySteps[k] > 0).sort((a, b) => s.bySteps[b] - s.bySteps[a]);
  const lines = [
    `<b>Кого потеряли за неделю</b> (${s.from}–${s.to}): ${s.total}.`,
    `На каком шаге: ${steps.map((k) => `${STEP_LABEL[k]} ${s.bySteps[k]}`).join(", ")}.`,
    `У кого чаще: ${s.byAgent.map((a) => `${escapeHtml(a.name)} ${a.n}`).join(", ")}.`,
  ];
  if (s.topReasons.length) lines.push(`Что говорили клиенты: ${s.topReasons.map((r) => `${escapeHtml(r.text)} (${r.n})`).join(", ")}.`);
  lines.push(ADVICE[steps[0]!]);
  return plainHumanText(lines.join("\n"));
}

export async function sendLostClientsReport(now = new Date()): Promise<number> {
  if (!(await automationSwitchOn("shabnamLostClientsEnabled"))) return cronSkipped("off", "выключатель", 0);
  const recipients = await subscribersOf("lost_clients");
  if (recipients.length === 0) return 0;
  const summary = await collectLostClients(now);
  const html = lostClientsText(summary);
  let sent = 0;
  for (const r of recipients) {
    if ((await sendStaffNotice({ agentId: r.id, kind: "shabnam_lost_clients", html, dedupKey: `shabnam-lost:${summary.to}:${r.id}`, subject: "Потерянные клиенты" })) === "sent") sent++;
  }
  return sent;
}
