import { prisma } from "../../db.js";
import { upsertAutoTask } from "../autoTasks.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import {
  normalizeRedialReason,
  planRedialStep,
  redialTaskDate,
  redialTaskText,
  type RedialReason,
  type RedialStep,
} from "./outboundRedialPlan.js";

/**
 * ОЧЕРЕДЬ АВТОДОЗВОНА АГЕНТА: план, постановка и закрытие строк (17.12.2026). Без телефонии и карты звонков:
 * этот файл читают callTracker и noAnswerStreak, а тик (outboundRedial.ts) читает их, круговой импорт не нужен.
 */

export interface OutboundRedialSettings {
  enabled: boolean;
  clientFirst: boolean;
  dailyMax: number;
  workStart: string;
  workEnd: string;
}

export async function loadOutboundRedialSettings(): Promise<OutboundRedialSettings> {
  const s = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { outboundRedialEnabled: true, outboundRedialClientFirst: true, outboundRedialDailyMax: true, workHoursStart: true, workHoursEnd: true },
  });
  return {
    enabled: s?.outboundRedialEnabled === true,
    clientFirst: s?.outboundRedialClientFirst === true,
    dailyMax: s?.outboundRedialDailyMax ?? 3,
    workStart: s?.workHoursStart ?? "09:30",
    workEnd: s?.workHoursEnd ?? "18:00",
  };
}

export interface RedialAgent {
  id: string;
  fullName: string;
  sipExtension: string;
  phone: string | null;
}

/** Кому звонит станция: ответственный по клиенту, иначе тот, кто звонил. Звонить можно активному, с внутренним номером. */
export async function resolveRedialAgent(clientId: string, hintAgentId?: string | null): Promise<RedialAgent | null> {
  const client = await prisma.client.findFirst({ where: { id: clientId, deletedAt: null }, select: { assignedAgentId: true } });
  if (!client) return null;
  for (const id of [client.assignedAgentId, hintAgentId]) {
    if (!id) continue;
    const a = await prisma.agent.findUnique({
      where: { id },
      select: { id: true, fullName: true, sipExtension: true, phone: true, isActive: true, isTrainee: true, frozenAt: true },
    });
    if (a && a.isActive && !a.isTrainee && !a.frozenAt && a.sipExtension) {
      return { id: a.id, fullName: a.fullName, sipExtension: a.sipExtension, phone: a.phone };
    }
  }
  return null;
}

export interface NoAnswerRedialPlan {
  step: RedialStep;
  agentId: string;
  reason: RedialReason;
  phone: string;
}

/**
 * План для недозвона, который только что случился (звонил агент сам). null: автодозвон выключен или звонить
 * некому, и вызывающий оставляет прежнюю задачу «попытка N из 3». Ничего не пишет.
 */
export async function planOutboundRedialForNoAnswer(input: {
  clientId: string;
  hintAgentId?: string | null;
  phone?: string | null;
  dialStatus?: string | null;
  now?: Date;
}): Promise<NoAnswerRedialPlan | null> {
  try {
    const settings = await loadOutboundRedialSettings();
    if (!settings.enabled) return null;
    const agent = await resolveRedialAgent(input.clientId, input.hintAgentId);
    if (!agent) return null;
    const client = await prisma.client.findUnique({ where: { id: input.clientId }, select: { phone: true } });
    const phone = (input.phone ?? client?.phone ?? "").trim();
    if (!phone) return null;
    const existing = await prisma.outboundRedial.findFirst({ where: { clientId: input.clientId, status: "pending" }, select: { attempts: true } });
    const reason = normalizeRedialReason(input.dialStatus);
    const now = input.now ?? new Date();
    const step = planRedialStep({ reason, phone, callsDone: existing?.attempts ?? 0, from: now, workStart: settings.workStart, workEnd: settings.workEnd });
    return { step, agentId: agent.id, reason, phone };
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: план не построен: ${describeError(err)}`, { dedupKey: "outbound-redial-plan" });
    return null;
  }
}

/** Текст и срок задачи агенту по плану (для вызывающих, у которых уже есть nextAction). */
export function redialTaskFor(plan: NoAnswerRedialPlan, now: Date): { nextAction: string; nextActionDate: Date } {
  return { nextAction: redialTaskText(plan.step, now), nextActionDate: redialTaskDate(plan.step, now) };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

/**
 * Поставить план в очередь, ПОСЛЕ того как недозвон записан. Шаг «WhatsApp»: очередь закрывается (звонить больше
 * не будем), задача агенту уже написана вызывающим. Не бросает: недозвон и его запись важнее.
 */
export async function enqueueOutboundRedial(clientId: string, plan: NoAnswerRedialPlan): Promise<void> {
  try {
    const existing = await prisma.outboundRedial.findFirst({ where: { clientId, status: "pending" }, select: { id: true } });
    if (plan.step.kind === "whatsapp") {
      if (existing) await prisma.outboundRedial.update({ where: { id: existing.id }, data: { status: "gave_up", closedReason: `whatsapp_${plan.step.why}` } });
      return;
    }
    const data = { agentId: plan.agentId, phone: plan.phone, reason: plan.reason, nextAttemptAt: plan.step.at };
    if (existing) {
      await prisma.outboundRedial.update({ where: { id: existing.id }, data });
      return;
    }
    try {
      await prisma.outboundRedial.create({ data: { clientId, ...data } });
    } catch (err) {
      if (isUniqueViolation(err)) return;
      throw err;
    }
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: не поставлен в очередь: ${describeError(err)}`, { dedupKey: "outbound-redial-enqueue" });
  }
}

export type Row = NonNullable<Awaited<ReturnType<typeof prisma.outboundRedial.findFirst>>>;

export async function closeRow(id: string, status: "done" | "gave_up" | "skipped", reason: string, extra: Record<string, unknown> = {}): Promise<void> {
  await prisma.outboundRedial.update({ where: { id }, data: { status, closedReason: reason, settledAt: new Date(), ...extra } });
}

/** Задача агенту: серия кончилась, дальше человек. Одна на клиента (дедуп по виду «no_answer_retry»). */
export async function leaveAgentTask(clientId: string, text: string, now: Date): Promise<void> {
  try {
    await upsertAutoTask({
      clientId,
      kind: "no_answer_retry",
      actor: { kind: "system", source: "outbound-redial" },
      type: "SYSTEM",
      notes: text,
      nextAction: text,
      nextActionDate: now,
    });
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: задача агенту не записана: ${describeError(err)}`, { dedupKey: "outbound-redial-task" });
  }
}

