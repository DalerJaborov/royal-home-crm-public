import { normalizeCompanyHolidays, normalizeDaysOff, normalizeRedialPressOneMode, REDIAL_MAX_DIALS, type RedialPressOneMode } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { closeAutoTasks, upsertAutoTask } from "../autoTasks.js";
import { MUST_REACH_TASK_KIND, mustReachStationHold, mustReachTaskTextFrom } from "../mustReachTask.js";
import { describeError } from "../describeError.js";
import { dushanbeDateString, dushanbeStartOfToday } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import {
  normalizeRedialReason,
  planRedialStep,
  redialDailyLimitReached,
  REDIAL_PROMISE_PREFIX,
  redialTaskDate,
  redialTaskText,
  type RedialReason,
  type RedialStep,
} from "./outboundRedialPlan.js";
import type { RedialCalendar } from "./redialSchedule.js";

/**
 * ОЧЕРЕДЬ АВТОДОЗВОНА АГЕНТА: план, постановка и закрытие строк (17.12.2026). Без телефонии и карты звонков:
 * этот файл читают callTracker и noAnswerStreak, а тик (outboundRedial.ts) читает их, круговой импорт не нужен.
 */

export interface OutboundRedialSettings {
  enabled: boolean;
  clientFirst: boolean;
  dailyMax: number;
  /** «Нажмите один» агенту (redialPressOne.ts): off | pilot | all и список пробы. */
  pressOne: RedialPressOneMode;
  pressOneAgentIds: string[];
  workStart: string;
  workEnd: string;
  /** Общие выходные (дни недели) и праздники компании: в эти дни автодозвон не звонит. */
  companyDaysOff: number[];
  companyHolidays: string[];
}

export async function loadOutboundRedialSettings(): Promise<OutboundRedialSettings> {
  const s = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: {
      outboundRedialEnabled: true,
      outboundRedialClientFirst: true,
      outboundRedialDailyMax: true,
      outboundRedialPressOne: true,
      outboundRedialPressOneAgentIds: true,
      workHoursStart: true,
      workHoursEnd: true,
      companyDaysOff: true,
      companyHolidays: true,
    },
  });
  return {
    enabled: s?.outboundRedialEnabled === true,
    clientFirst: s?.outboundRedialClientFirst === true,
    // Настройка может только уменьшить предел: больше REDIAL_MAX_DIALS клиенту за сутки не звоним.
    dailyMax: Math.min(s?.outboundRedialDailyMax ?? REDIAL_MAX_DIALS, REDIAL_MAX_DIALS),
    // «Нажмите один» агенту (24.12.2026, redialPressOne.ts): по умолчанию и при мусоре в базе — выключено.
    pressOne: normalizeRedialPressOneMode(s?.outboundRedialPressOne),
    pressOneAgentIds: s?.outboundRedialPressOneAgentIds ?? [],
    workStart: s?.workHoursStart ?? "09:30",
    workEnd: s?.workHoursEnd ?? "18:00",
    companyDaysOff: normalizeDaysOff(s?.companyDaysOff),
    companyHolidays: normalizeCompanyHolidays(s?.companyHolidays),
  };
}

/** Календарь звонков: выходные и праздники компании плюс личные выходные агента (если известен). */
export function redialCalendar(settings: OutboundRedialSettings, agentDaysOff?: readonly number[] | null): RedialCalendar {
  return { companyDaysOff: settings.companyDaysOff, companyHolidays: settings.companyHolidays, agentDaysOff: normalizeDaysOff(agentDaysOff) };
}

/** Личные выходные агента (Agent.weeklyDaysOff). Нет агента — выходных нет. */
export async function loadAgentDaysOff(agentId: string | null | undefined): Promise<number[]> {
  if (!agentId) return [];
  const a = await prisma.agent.findUnique({ where: { id: agentId }, select: { weeklyDaysOff: true } });
  return normalizeDaysOff(a?.weeklyDaysOff);
}

export interface RedialAgent {
  id: string;
  fullName: string;
  sipExtension: string;
  phone: string | null;
  weeklyDaysOff: number[];
}

/** Кому звонит станция: ответственный по клиенту, иначе тот, кто звонил. Звонить можно активному, с внутренним номером. */
export async function resolveRedialAgent(clientId: string, hintAgentId?: string | null): Promise<RedialAgent | null> {
  const client = await prisma.client.findFirst({ where: { id: clientId, deletedAt: null }, select: { assignedAgentId: true } });
  if (!client) return null;
  for (const id of [client.assignedAgentId, hintAgentId]) {
    if (!id) continue;
    const a = await prisma.agent.findUnique({
      where: { id },
      select: { id: true, fullName: true, sipExtension: true, phone: true, isActive: true, isTrainee: true, frozenAt: true, weeklyDaysOff: true },
    });
    if (a && a.isActive && !a.isTrainee && !a.frozenAt && a.sipExtension) {
      return { id: a.id, fullName: a.fullName, sipExtension: a.sipExtension, phone: a.phone, weeklyDaysOff: normalizeDaysOff(a.weeklyDaysOff) };
    }
  }
  return null;
}

export interface NoAnswerRedialPlan {
  step: RedialStep;
  agentId: string;
  reason: RedialReason;
  phone: string;
  /** Текст задачи агенту по этому плану («CRM перезвонит сама в 14:30»): по нему же задачу находят и снимают обещание. */
  taskText: string;
  taskDate: Date;
}

/** Задача агенту, когда обещать звонок станции нельзя (очередь не встала, рубильник выключили, серия устарела). */
export const REDIAL_FALLBACK_TASK_TEXT = "Перезвонить клиенту: он не ответил, автодозвон не запущен";

/**
 * План для недозвона, который только что случился (звонил агент сам). null: автодозвон выключен или звонить
 * некому, и вызывающий оставляет прежнюю задачу «попытка N из 3». Ничего не пишет.
 * `source: "ai_outcome"`: недозвон определил разбор записи (станция сказала «поговорили»). Если серия этого
 * клиента сегодня уже кончилась разговором, новую не начинаем: это автоответчик, а не клиент (находка 7, 17.12).
 */
export async function planOutboundRedialForNoAnswer(input: {
  clientId: string;
  hintAgentId?: string | null;
  phone?: string | null;
  dialStatus?: string | null;
  now?: Date;
  source?: "call" | "manual" | "ai_outcome";
}): Promise<NoAnswerRedialPlan | null> {
  try {
    const settings = await loadOutboundRedialSettings();
    if (!settings.enabled) return null;
    const now = input.now ?? new Date();
    if (input.source === "ai_outcome") {
      const answeredToday = await prisma.outboundRedial.count({
        where: { clientId: input.clientId, status: "done", closedReason: "answered", settledAt: { gte: dushanbeStartOfToday(now) } },
      });
      if (answeredToday > 0) return null;
    }
    const agent = await resolveRedialAgent(input.clientId, input.hintAgentId);
    if (!agent) return null;
    const client = await prisma.client.findUnique({ where: { id: input.clientId }, select: { phone: true } });
    const phone = (input.phone ?? client?.phone ?? "").trim();
    if (!phone) return null;
    const existing = await prisma.outboundRedial.findFirst({ where: { clientId: input.clientId, status: "pending" }, select: { attempts: true, agentNoPickups: true } });
    const reason = normalizeRedialReason(input.dialStatus);
    const planned = planRedialStep({
      reason,
      phone,
      callsDone: existing?.attempts ?? 0,
      agentMisses: existing?.agentNoPickups ?? 0,
      from: now,
      workStart: settings.workStart,
      workEnd: settings.workEnd,
      calendar: redialCalendar(settings, agent.weeklyDaysOff),
    });
    // Клиенту сегодня уже звонили сколько можно (в прошлой серии): новую не обещаем, дальше человек.
    const step: RedialStep =
      planned.kind === "call" && redialDailyLimitReached(await redialCallsToday(input.clientId, now), settings.dailyMax)
        ? { kind: "whatsapp", why: "exhausted" }
        : planned;
    return { step, agentId: agent.id, reason, phone, taskText: redialTaskText(step, now), taskDate: redialTaskDate(step, now) };
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: план не построен: ${describeError(err)}`, { dedupKey: "outbound-redial-plan" });
    return null;
  }
}

/** Сколько раз CRM сама уже звонила этому клиенту сегодня (по Душанбе): по недозвону агента и по пропущенным. */
export async function redialCallsToday(clientId: string, now: Date): Promise<number> {
  const rows = await prisma.outboundRedial.findMany({ where: { clientId, dayKey: dushanbeDateString(now) }, select: { dayCalls: true } });
  const missed = await prisma.missedCallRedial.findMany({
    where: { clientId, lastAttemptAt: { gte: dushanbeStartOfToday(now) } },
    select: { attempts: true },
  });
  return rows.reduce((sum, r) => sum + r.dayCalls, 0) + missed.reduce((sum, r) => sum + r.attempts, 0);
}

/** Текст и срок задачи агенту по плану (для вызывающих, у которых уже есть nextAction). */
export function redialTaskFor(plan: NoAnswerRedialPlan): { nextAction: string; nextActionDate: Date } {
  return { nextAction: plan.taskText, nextActionDate: plan.taskDate };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

/**
 * Снять обещание «CRM перезвонит сама»: открытые задачи клиента с таким текстом получают «перезвоните сами» и срок
 * «сейчас». Задача и очередь живут в связке: без живой строки очереди задача звонок не обещает (находка 6, 17.12).
 */
export async function withdrawRedialPromise(clientId: string, now: Date = new Date()): Promise<number> {
  const open = { clientId, nextAction: { startsWith: REDIAL_PROMISE_PREFIX }, completedAt: null, taskCancelledAt: null };
  const res = await prisma.interaction.updateMany({
    where: { ...open, OR: [{ autoTaskKind: null }, { autoTaskKind: { not: MUST_REACH_TASK_KIND } }] },
    data: { nextAction: REDIAL_FALLBACK_TASK_TEXT, nextActionDate: now },
  });
  // Задача «Дозвониться» остаётся задачей «Дозвониться» (lib/mustReach.ts): тот же смысл, её слово впереди.
  const reach = await prisma.interaction.updateMany({
    where: { ...open, autoTaskKind: MUST_REACH_TASK_KIND },
    data: { nextAction: mustReachTaskTextFrom(REDIAL_FALLBACK_TASK_TEXT), nextActionDate: now },
  });
  return res.count + reach.count;
}

/**
 * Серия кончилась разговором (или клиент сам вышел на связь): снять «перезвонить» этого клиента. Автозадача
 * no_answer_retry плюс обещание «CRM перезвонит сама», записанное без вида (итог от разбора записи, aiCallOutcome).
 */
export async function closeRedialPromises(clientId: string, now: Date = new Date()): Promise<void> {
  await closeAutoTasks(clientId, ["no_answer_retry"], now);
  await prisma.interaction.updateMany({
    where: { clientId, nextAction: { startsWith: REDIAL_PROMISE_PREFIX }, completedAt: null, taskCancelledAt: null,
      OR: [{ autoTaskKind: null }, { autoTaskKind: { not: MUST_REACH_TASK_KIND } }] },
    data: { nextAction: null, nextActionDate: null, completedAt: now },
  });
  // Задача «Дозвониться» с обещанием станции не закрывается вместе с серией (её закрывает только разговор
  // и другие причины в lib/mustReach.ts): обещания звонка больше нет — агент звонит сам.
  await prisma.interaction.updateMany({
    where: { clientId, autoTaskKind: MUST_REACH_TASK_KIND, nextAction: { startsWith: REDIAL_PROMISE_PREFIX }, completedAt: null, taskCancelledAt: null },
    data: { nextAction: mustReachTaskTextFrom(REDIAL_FALLBACK_TASK_TEXT), nextActionDate: now },
  });
}

/** Не переписываем задачу ради сдвига меньше этого: «агент занят, через 2 минуты» не должен дёргать её каждый тик. */
const PROMISE_REFRESH_MIN_SHIFT_MS = 5 * 60 * 1000;

/**
 * Звонок станции перенесён (выходной, суточный предел, очередь пропущенных, агент занят или не снял): открытая задача
 * «CRM перезвонит сама в ЧЧ:ММ» получает новое время (второе ревью 17.12, п.6). Только обновляет: закрытую агентом
 * задачу не воскрешает. Сдвиг меньше 5 минут не пишет.
 */
export async function refreshRedialPromise(clientId: string, at: Date, now: Date = new Date()): Promise<number> {
  const res = await prisma.interaction.updateMany({
    where: {
      clientId,
      nextAction: { startsWith: REDIAL_PROMISE_PREFIX },
      completedAt: null,
      taskCancelledAt: null,
      OR: [
        { nextActionDate: null },
        { nextActionDate: { lt: new Date(at.getTime() - PROMISE_REFRESH_MIN_SHIFT_MS) } },
        { nextActionDate: { gt: new Date(at.getTime() + PROMISE_REFRESH_MIN_SHIFT_MS) } },
      ],
    },
    data: { nextAction: redialTaskText({ kind: "call", at }, now), nextActionDate: at },
  });
  return res.count;
}

/**
 * Агент сам записал «не ответил» и назвал свой срок или текст (второе ревью 17.12, п.5): его слово сильнее
 * расписания, идущая серия закрывается, обещание «CRM перезвонит сама» снимается. Нет живой строки — ничего не
 * трогает (при выключенном рубильнике строк нет, задачи «попытка N из 3» остаются как были).
 */
export async function closeOutboundRedialByAgent(clientId: string, reason: string, now: Date = new Date()): Promise<boolean> {
  const row = await prisma.outboundRedial.findFirst({ where: { clientId, status: "pending" }, select: { id: true } });
  if (!row) return false;
  const closed = await prisma.outboundRedial.updateMany({
    where: { id: row.id, status: "pending" },
    data: { status: "done", closedReason: reason, settledAt: now },
  });
  if (closed.count === 0) return false;
  await closeRedialPromises(clientId, now);
  return true;
}

/**
 * Поставить план в очередь. Шаг «WhatsApp»: очередь закрывается (звонить больше не будем), задача агенту уже
 * написана вызывающим. Не бросает: недозвон и его запись важнее. false: очередь не встала, и обещание звонка
 * в задаче агента уже заменено на «перезвоните сами» (находка 6, 17.12).
 */
export async function enqueueOutboundRedial(clientId: string, plan: NoAnswerRedialPlan): Promise<boolean> {
  try {
    // Задача «Дозвониться»: 3 рабочих дня без ответа или «не звоните» — станция этому клиенту не звонит (mustReachTask.ts).
    // Обычно план уже без звонка (noAnswerStreak.ts); здесь — вторая стена: обещание снимается, очереди нет.
    if (plan.step.kind === "call" && (await mustReachStationHold(clientId))) {
      await withdrawRedialPromise(clientId);
      return false;
    }
    const existing = await prisma.outboundRedial.findFirst({ where: { clientId, status: "pending" }, select: { id: true } });
    if (plan.step.kind === "whatsapp") {
      if (existing) await closeRow(existing.id, "gave_up", `whatsapp_${plan.step.why}`);
      return true;
    }
    const data = { agentId: plan.agentId, phone: plan.phone, reason: plan.reason, nextAttemptAt: plan.step.at };
    if (existing) {
      await prisma.outboundRedial.update({ where: { id: existing.id }, data });
      return true;
    }
    try {
      await prisma.outboundRedial.create({ data: { clientId, ...data } });
    } catch (err) {
      // Параллельный недозвон успел раньше: живая строка уже есть.
      if (!isUniqueViolation(err)) throw err;
    }
    return true;
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: не поставлен в очередь: ${describeError(err)}`, { dedupKey: "outbound-redial-enqueue" });
    if (plan.step.kind === "call") {
      await withdrawRedialPromise(clientId).catch((e) =>
        logSystemError("telephony", `Автодозвон агента: обещание звонка не снято: ${describeError(e)}`, { dedupKey: "outbound-redial-withdraw" })
      );
    }
    return false;
  }
}

/** Сколько автодозвонов набрано за `days` дней: строка «включено, набрано N» в реестре функций (functionStatus.ts). */
export async function countOutboundRedialDialed(days = 7, now: Date = new Date()): Promise<number> {
  return prisma.outboundRedial.count({ where: { lastAttemptAt: { gte: new Date(now.getTime() - days * 24 * 60 * 60 * 1000) } } });
}

export type Row =NonNullable<Awaited<ReturnType<typeof prisma.outboundRedial.findFirst>>>;

export async function closeRow(id: string, status: "done" | "gave_up" | "skipped", reason: string, extra: Record<string, unknown> = {}): Promise<void> {
  await prisma.outboundRedial.update({ where: { id }, data: { status, closedReason: reason, settledAt: new Date(), ...extra } });
}

/** Задача агенту: серия кончилась, дальше человек. Одна на клиента (дедуп по виду «no_answer_retry»).
 *  `now` здесь срок задачи: «сейчас» для «перезвоните сами», время звонка для «CRM перезвонит сама». */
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

