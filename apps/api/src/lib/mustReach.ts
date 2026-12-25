import {
  formatClientName,
  MUST_REACH_PROPOSE_AFTER_DAYS,
  type MustReachCardView,
  type MustReachCloseReason,
  type MustReachStatsRow,
} from "@royal-home/shared";
import { cronSkipped } from "./cronTickContext.js";
import { Prisma } from "../generated/prisma/client.js";
import { prisma, type TxClient } from "../db.js";
import { COUNTED_SHOWING_WHERE } from "./tasks.js";
import { dushanbeDateString, dushanbeInputToDate, dushanbeStartOfToday } from "./dushanbeTime.js";
import { alignToRedialWindow, type RedialCalendar } from "./telephony/redialSchedule.js";
import { closeOutboundRedialByAgent } from "./telephony/outboundRedialQueue.js";
import { fetchLastCallContactByClient } from "./botPauseWatch.js";
import { clientOptedOutOfCalls, hasOptedOutOfContact } from "./robotCallPolicy.js";
import { lastAgentContactPromise, PROMISE_GRACE_MS } from "./agentContactPromise.js";
import { REDIAL_PROMISE_PREFIX } from "./telephony/outboundRedialPlan.js";
import { findAgentsWithPermission } from "./recipients.js";
import { notifyFeedOnly } from "./notifications.js";
import { logTimeline } from "./timeline.js";
import { phoneLooksWrong } from "./clientPhoneSuspect.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { customerLinesSince, isEmptyCustomerMessage } from "./customerContentfulMessage.js";
import { HANDOVER_ASSIGN_REASON } from "./leadReason.js";
import {
  calendarOf, loadMustReachSettings, MUST_REACH_ABSORBED_KINDS, MUST_REACH_TASK_KIND, MUST_REACH_TEXT_PREFIX, mustReachTaskTextFrom,
  mustReachWindow, taskAssigneeWhere, reopenProposedMustReach, type Hours, type MustReachSettings,
} from "./mustReachTask.js";

import type { ConversationMessage } from "@royal-home/shared";

export { mustReachWindow, reopenProposedMustReach };

/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА ОБЯЗАТЕЛЕН — ОДНА ДВЕРЬ (24.12.2026, поток P охоты на ошибки 22.12).
 *
 * ФАКТЫ (прод, 24.12): 17.12 одним UPDATE закрыты 40 задач «перезвонить», 18 клиентам после этого не звонил никто;
 * за 30 дней 216 первых недозвонов, у 55 ни одного нового набора; медиана первого звонка 0–1 мин — проваливается
 * второй. Владелец 24.12: «в тот же день, если это рабочий день… вечер — можно на следующий день, но обязательно
 * надо дозвониться»; «старые не нужны, это только для новых»; «не будет ли мешать людям?».
 *
 * Что делает (всё за рубильником `mustReachEnabled`, ВКЛ):
 *  - открывает ОДНУ задачу «Дозвониться» (Interaction, autoTaskKind = must_reach) на заявку, пришедшую после
 *    `mustReachSince`, и на старого клиента, который сам написал или позвонил после долгой тишины;
 *  - срок: в рабочее время — сегодня, вечером и в выходной — утро следующего рабочего дня (часы и выходные из
 *    Настроек, личные выходные агента);
 *  - задачи того же смысла не плодятся, а пишутся в неё (lib/mustReachTask.ts, дверь автозадач);
 *  - закрывают её только: разговор, ответ клиента сотруднику в переписке, показ, отказ (в т.ч. «не пишите мне»),
 *    Корзина или заявка на неё, конец работы по клиенту, отметка агента «отметил выполненной» (в базе personal_phone). Недозвон
 *    её не закрывает, а переносит по причине (`planMustReachMiss`). Чужие уборщики задачу не гасят (триггер базы);
 *  - в конце рабочего дня: руководителю одна сводка «кому не дозвонились» (пусто — молчим), задача переезжает на
 *    утро; после 3 рабочих дней без ответа станция и напоминания останавливаются, задача становится предложением
 *    «закрыть» (решает человек, клиенту ничего не уходит).
 * Новых пушей агенту нет: задача видна в «Сегодня». Станция не набирает чаще прежнего (2 набора, решение 22.12).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Старый клиент «вернулся», если сотрудник не связывался с ним столько до его сообщения или звонка (ОЦЕНКА). */
export const MUST_REACH_RETURN_QUIET_MS = 7 * DAY_MS;
/** Задача закрыта меньше этого назад — новое сообщение клиента продолжает тот же разговор, новой не будет. */
export const MUST_REACH_REOPEN_COOLDOWN_MS = 7 * DAY_MS;
const OPEN_BATCH = 100;
const SETTLE_BATCH = 500;
/** Предложение «закрыть» проверяется реже: раз в час (там ждут только нового обращения клиента или решения человека). */
const PROPOSED_CHECK_EVERY_MS = 60 * 60_000;
/** Карточка «Прочее» без обещания звонка задачу не получает; обещание ищем столько после её создания (ОЦЕНКА). */
const OTHER_PROMISE_LOOKBACK_MS = 3 * DAY_MS;
/** Агент завёл клиента сам или получил «Передачей дел»: он уже говорил с человеком (то же, что у первого звонка). */
const NO_DUTY_ASSIGN_REASONS = ["self_created", HANDOVER_ASSIGN_REASON];

export type MustReachCause = "new_lead" | "returning";

// ── Срок (чистые функции) ────────────────────────────────────────────────────────────────────────────

/** Следующий рабочий день после срока, который прошёл. */
export function nextMustReachWindow(deadline: Date, hours: Hours, cal: RedialCalendar = {}): { start: Date; deadline: Date } {
  return mustReachWindow(new Date(deadline.getTime() + 60_000), hours, cal);
}

export type MustReachMissReason = "BUSY" | "NOANSWER" | "CHANUNAVAIL" | "CONGESTION";

/**
 * Недозвон не закрывает задачу, а переносит её по причине (владелец 24.12, схема п.3). Когда станция не звонит сама:
 *  - занято: через 5 минут, потом через 30;
 *  - не ответил: в другое время дня (через 3 часа или следующим рабочим утром);
 *  - выключен: через 2 часа, потом следующим утром;
 *  - сеть не пропустила или номер не набирается: сразу, написать клиенту в переписке.
 * `missesBefore` — сколько недозвонов уже было по этой задаче (без текущего).
 */
export function planMustReachMiss(input: {
  reason: MustReachMissReason;
  missesBefore: number;
  from: Date;
  hours: Hours;
  cal?: RedialCalendar;
  /** Номер, скорее всего, записан с ошибкой (не та длина или сеть уже не пропускала звонок): см. phoneLooksWrong. */
  numberSuspect?: boolean;
}): { text: string; at: Date } {
  const align = (at: Date) => alignToRedialWindow(at, input.hours.start, input.hours.end, input.cal ?? {});
  const morning = () => nextMustReachWindow(dushanbeInputToDate(dushanbeDateString(input.from), input.hours.end), input.hours, input.cal).start;
  const min = (m: number) => new Date(input.from.getTime() + m * 60_000);
  switch (input.reason) {
    case "BUSY":
      return { text: `${MUST_REACH_TEXT_PREFIX}: было занято, перезвоните`, at: align(min(input.missesBefore === 0 ? 5 : 30)) };
    case "CHANUNAVAIL":
      return { text: `${MUST_REACH_TEXT_PREFIX}: телефон был выключен, перезвоните`, at: input.missesBefore === 0 ? align(min(120)) : morning() };
    case "CONGESTION":
      return {
        // Номер под подозрением (24.12.2026): просить в переписке не «написать», а уточнить номер — задача та же, одна.
        text: input.numberSuspect
          ? `${MUST_REACH_TEXT_PREFIX}: звонок не прошёл, уточните номер в переписке`
          : `${MUST_REACH_TEXT_PREFIX}: звонок не прошёл (сеть). Напишите клиенту в переписке`,
        at: input.from,
      };
    default: {
      const later = align(min(180));
      return { text: `${MUST_REACH_TEXT_PREFIX}: не ответил, позвоните в другое время дня`, at: input.missesBefore === 0 ? later : morning() };
    }
  }
}

// ── Открыть ──────────────────────────────────────────────────────────────────────────────────────────

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError ? err.code === "P2002" : (err as { code?: string } | null)?.code === "P2002";
}

const REOPEN_TEXT = `${MUST_REACH_TEXT_PREFIX} до клиента: он снова обратился сам`;

function openText(cause: MustReachCause): string {
  return cause === "new_lead" ? `${MUST_REACH_TEXT_PREFIX} до клиента: новая заявка` : `${MUST_REACH_TEXT_PREFIX} до клиента: он снова обратился сам`;
}

/**
 * Открыть обязанность (идемпотентно: одна живая на клиента). Уже открытая задача того же смысла («перезвонить»,
 * «клиент звонил сам»…) не дублируется: она и становится задачей «Дозвониться», остальные такие закрываются.
 * null — уже есть живая или открывать нечего.
 */
export async function openMustReachDuty(input: { clientId: string; cause: MustReachCause; triggerAt: Date; now?: Date }): Promise<string | null> {
  const now = input.now ?? new Date();
  const settings = await loadMustReachSettings();
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Client" WHERE id = ${input.clientId} FOR UPDATE`;
      const client = await tx.client.findUnique({
        where: { id: input.clientId },
        select: { id: true, deletedAt: true, assignedAgentId: true, assignmentCompletedAt: true, assignmentRefusedAt: true,
          assignedAgent: { select: { weeklyDaysOff: true, isActive: true, frozenAt: true } } },
      });
      if (!client || client.deletedAt || !client.assignedAgentId || client.assignmentCompletedAt || client.assignmentRefusedAt) return null;
      // Агент уволен или заморожен: задачу «Дозвониться» ему не ставим; передадут карточку — откроется у нового.
      if (!client.assignedAgent?.isActive || client.assignedAgent.frozenAt) return null;
      const live = await tx.mustReachDuty.findFirst({ where: { clientId: client.id, status: { not: "closed" } }, select: { id: true } });
      if (live) return null;
      const window = mustReachWindow(input.triggerAt.getTime() > now.getTime() ? input.triggerAt : now, settings.hours, calendarOf(settings, client.assignedAgent));

      const similar = await tx.interaction.findMany({
        // Только задачи агента карточки: чужие (консультант назвал другого, общая задача руководства) не трогаем (ревью 24.12, п.5).
        where: { clientId: client.id, autoTaskKind: { in: [...MUST_REACH_ABSORBED_KINDS] }, nextAction: { not: null }, completedAt: null, taskCancelledAt: null,
          ...taskAssigneeWhere(client.assignedAgentId) },
        orderBy: { createdAt: "desc" },
        select: { id: true, autoTaskKind: true, nextAction: true, nextActionDate: true },
      });
      // Обещание станции живёт в «перезвонить по недозвону»: его и берём, чтобы очередь автодозвона его видела.
      const adopt = similar.find((t) => t.autoTaskKind === "no_answer_retry") ?? similar[0];
      let interactionId: string;
      if (adopt) {
        const due = adopt.nextActionDate && adopt.nextActionDate.getTime() < window.start.getTime() ? adopt.nextActionDate : window.start;
        await tx.interaction.update({
          where: { id: adopt.id },
          data: { autoTaskKind: MUST_REACH_TASK_KIND, nextAction: mustReachTaskTextFrom(adopt.nextAction ?? openText(input.cause)), nextActionDate: due,
            subjectAgentId: client.assignedAgentId },
        });
        const rest = similar.filter((t) => t.id !== adopt.id).map((t) => t.id);
        if (rest.length) {
          await tx.interaction.updateMany({ where: { id: { in: rest }, completedAt: null }, data: { nextAction: null, nextActionDate: null, completedAt: now } });
        }
        interactionId = adopt.id;
      } else {
        const row = await logTimeline({
          clientId: client.id,
          actor: { kind: "system", source: "must-reach", subjectAgentId: client.assignedAgentId },
          type: "SYSTEM",
          notes: openText(input.cause),
          nextAction: openText(input.cause),
          nextActionDate: window.start,
          autoTaskKind: MUST_REACH_TASK_KIND,
          tx,
        });
        interactionId = row.id;
      }
      const duty = await tx.mustReachDuty.create({
        data: { clientId: client.id, cause: input.cause, triggerAt: input.triggerAt, interactionId, agentId: client.assignedAgentId, deadlineAt: window.deadline },
        select: { id: true },
      });
      return duty.id;
    });
  } catch (err) {
    if (isUniqueViolation(err)) return null; // параллельное открытие успело раньше
    throw err;
  }
}

// ── Закрыть ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Закрыть живую обязанность клиента с причиной (единственный путь закрыть задачу «Дозвониться»). Идемпотентно:
 * второй вызов (гонка двух событий) ничего не делает и вернёт false. Автодозвон клиента останавливается.
 */
export async function closeMustReachDuty(
  clientId: string,
  reason: MustReachCloseReason,
  opts: { actorId?: string | null; now?: Date } = {}
): Promise<boolean> {
  const now = opts.now ?? new Date();
  const closed = await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<Array<{ id: string; interactionId: string | null }>>`
      SELECT "id","interactionId" FROM "MustReachDuty" WHERE "clientId" = ${clientId} AND "status" <> 'closed' FOR UPDATE`;
    if (!row) return null;
    await tx.mustReachDuty.update({
      where: { id: row.id },
      data: { status: "closed", closedAt: now, closeReason: reason, closedById: opts.actorId ?? null },
    });
    if (row.interactionId) {
      await tx.interaction.updateMany({
        where: { id: row.interactionId, completedAt: null },
        data: { nextAction: null, nextActionDate: null, completedAt: now },
      });
    }
    return row.id;
  });
  if (!closed) return false;
  await afterMustReachClosed(clientId, reason, now);
  return true;
}

/** После закрытия: разговор серия автодозвона видит сама; остальные причины — «больше не звоните». */
export async function afterMustReachClosed(clientId: string, reason: MustReachCloseReason, now: Date): Promise<void> {
  // Разговор серия видит сама; правило выключили — станция работает как раньше, без правила.
  if (reason === "talked" || reason === "switched_off") return;
  await closeOutboundRedialByAgent(clientId, `must_reach_${reason}`, now).catch((err) =>
    logSystemError("telephony", `Дозвон до клиента: автодозвон не остановлен: ${describeError(err)}`, { dedupKey: "must-reach-redial-stop" }));
}

/**
 * «Отметить выполненной» у задачи «Дозвониться» (lib/taskCompletion.ts): закрыть строку обязанности причиной
 * «отметил выполненной» (в базе personal_phone) в той же транзакции, саму задачу закрывает вызывающий. false — закрывать нечего.
 */
export async function markMustReachClosedByTask(db: Pick<TxClient, "mustReachDuty">, interactionId: string, actorId: string | null, now: Date): Promise<boolean> {
  const done = await db.mustReachDuty.updateMany({
    where: { interactionId, status: { not: "closed" } },
    data: { status: "closed", closedAt: now, closeReason: "personal_phone", closedById: actorId },
  });
  return done.count > 0;
}

/**
 * ТРУБКУ ВЗЯЛ РОБОТ (24.12.2026, lib/telephony/robotAnsweredSettle.ts). Задача «Дозвониться» закрылась как «поговорили»
 * звонком, где говорил автоответчик, — открыть ту же задачу снова, срок сегодня, с текстом для агента. Открытая задача
 * получает тот же текст. false — задачу не трогаем, и тогда звонящий пишет только строку в историю (ревью #648, п.4):
 *  - правило выключено, клиент в Корзине, клиент уже у другого агента;
 *  - задача ждёт решения руководителя о закрытии (proposed) или закрыта по другой причине;
 *  - после этого звонка уже был настоящий контакт (разговор, итог агента, показ);
 *  - у клиента уже есть новая живая задача.
 * Пропущенные дни (missedDays) не обнуляются: робот — не новая задача, а та же, не исполненная.
 */
/** После звонка с клиентом уже говорили: разговор без отметки робота, итог агента (не «не ответил») или показ. */
export async function contactAfterCall(clientId: string, callId: string, callAt: Date): Promise<boolean> {
  const laterContact = await prisma.interaction.count({
    where: {
      clientId,
      id: { not: callId },
      createdAt: { gt: callAt },
      OR: [
        { type: "CALL", archiveReview: false, callAttempt: "TALKED", answeredByRobot: null },
        { type: "CALL", archiveReview: false, callAttempt: null, AND: [{ outcome: { not: null } }, { outcome: { not: "NO_ANSWER" } }] },
        { type: "SHOWING" },
      ],
    },
  });
  return laterContact > 0;
}

export async function reopenMustReachAfterRobot(clientId: string, callId: string, callAt: Date, text: string, now: Date = new Date()): Promise<boolean> {
  const settings = await loadMustReachSettings();
  if (!settings.enabled) return false;
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { deletedAt: true, assignedAgentId: true } });
  if (!client || client.deletedAt) return false;
  const duty = await prisma.mustReachDuty.findFirst({ where: { clientId }, orderBy: { createdAt: "desc" },
    select: { id: true, status: true, closeReason: true, closedAt: true, interactionId: true, agentId: true } });
  if (!duty?.interactionId || duty.status === "proposed") return false;
  if (duty.agentId && duty.agentId !== client.assignedAgentId) return false;
  if (duty.status === "closed" && !(duty.closeReason === "talked" && duty.closedAt && duty.closedAt.getTime() >= callAt.getTime())) return false;
  if (await contactAfterCall(clientId, callId, callAt)) return false;
  const agent = duty.agentId ? await prisma.agent.findUnique({ where: { id: duty.agentId }, select: { weeklyDaysOff: true } }) : null;
  const window = mustReachWindow(now, settings.hours, calendarOf(settings, agent));
  return prisma.$transaction(async (tx) => {
    // Сначала задача (строка ещё закрыта — сторож задачи не мешает), потом сама строка.
    await tx.interaction.updateMany({ where: { id: duty.interactionId! },
      data: { completedAt: null, nextAction: text, nextActionDate: window.start } });
    if (duty.status === "open") return true;
    const done = await tx.mustReachDuty.updateMany({
      where: { id: duty.id, status: duty.status, closedAt: duty.closedAt },
      data: { status: "open", closedAt: null, closeReason: null, closedById: null, proposedAt: null,
        deadlineAt: window.deadline, signalledAt: null, lastCheckedAt: now },
    });
    return done.count > 0;
  }).catch((err) => {
    if (isUniqueViolation(err)) return false; // у клиента уже есть новая живая задача
    throw err;
  });
}

// ── Недозвон ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Что написать в задачу после недозвона, если у клиента открыта задача «Дозвониться», а станция сама не звонит.
 * Вызывает lib/noAnswerStreak.ts::planNoAnswerStep — единственное место, где решается «что дальше после недозвона».
 * Ничего не пишет (план может быть пересчитан). null — обязанности нет: всё как раньше.
 */
export async function mustReachMissStep(clientId: string, dialStatus: string | null | undefined, now: Date): Promise<{ text: string; at: Date } | null> {
  const duty = await prisma.mustReachDuty.findFirst({
    where: { clientId, status: "open" },
    select: { triggerAt: true, agentId: true },
  });
  if (!duty) return null;
  const settings = await loadMustReachSettings();
  if (!settings.enabled) return null;
  // Недозвоны СЕГОДНЯ (ревью 24.12, п.9): вчерашние два «не ответил» не отправляют первый сегодняшний сразу на завтра.
  const today = dushanbeStartOfToday(now);
  const from = today.getTime() > duty.triggerAt.getTime() ? today : duty.triggerAt;
  const [agent, missesBefore] = await Promise.all([
    duty.agentId ? prisma.agent.findUnique({ where: { id: duty.agentId }, select: { weeklyDaysOff: true } }) : null,
    prisma.interaction.count({ where: { clientId, type: "CALL", archiveReview: false, outcome: "NO_ANSWER", createdAt: { gte: from, lt: now } } }),
  ]);
  const reason: MustReachMissReason = dialStatus === "BUSY" || dialStatus === "CHANUNAVAIL" || dialStatus === "CONGESTION" ? dialStatus : "NOANSWER";
  const numberSuspect = reason === "CONGESTION" && (await phoneLooksWrong(clientId, now));
  return planMustReachMiss({ reason, missesBefore, from: now, hours: settings.hours, cal: calendarOf(settings, agent), numberSuspect });
}

/** Открыта ли у клиента задача «Дозвониться», срок которой уже прошёл (для бота: обещание не исполнено). */
export async function mustReachPromiseOverdue(clientId: string, now: Date = new Date()): Promise<boolean> {
  const duty = await prisma.mustReachDuty.findFirst({
    where: { clientId, status: { not: "closed" } },
    select: { status: true, deadlineAt: true, missedDays: true },
  });
  if (!duty || !(await loadMustReachSettings()).enabled) return false;
  return duty.status === "proposed" || duty.missedDays > 0 || duty.deadlineAt.getTime() <= now.getTime();
}

/**
 * Клиент сам напомнил о себе при просроченном обещании (lib/clientWaitingAlert.ts, сигнал «обещали связаться»): один
 * сигнал на обязанность; следующий — только если с прошлого сигнала прошёл ещё рабочий день (перенос срока) и клиент
 * снова напомнил (ревью 24.12, п.4). "none" — обязанности нет или правило выключено: сигнал решает прежнее правило.
 */
export async function claimMustReachSignal(clientId: string, now: Date = new Date()): Promise<"none" | "claimed" | "already"> {
  if (!(await mustReachPromiseOverdue(clientId, now))) return "none";
  const rows = await prisma.$executeRaw`
    UPDATE "MustReachDuty" SET "signalledAt" = ${now}, "updatedAt" = ${now}
    WHERE "clientId" = ${clientId} AND "status" <> 'closed'
      AND ("signalledAt" IS NULL OR ("lastRolledAt" IS NOT NULL AND "signalledAt" < "lastRolledAt"))`;
  return rows > 0 ? "claimed" : "already";
}

// ── Тик ──────────────────────────────────────────────────────────────────────────────────────────────

export interface MustReachTickResult { opened: number; closed: number; rolled: number; proposed: number; summary: boolean }

/**
 * Раз в 5 минут: рубильник, закрыть по факту, открыть новые, перенести просроченные, в конце дня — сводка. Повторный
 * запуск безопасен. `settleBatch` — размер порции проверки (тесты).
 */
export async function runMustReachTick(now: Date = new Date(), opts: { settleBatch?: number } = {}): Promise<MustReachTickResult> {
  const result: MustReachTickResult = { opened: 0, closed: 0, rolled: 0, proposed: 0, summary: false };
  let settings = await loadMustReachSettings();
  settings = await syncSwitchMoment(settings, now);
  if (!settings.enabled || !settings.since) return cronSkipped("off", "выключатель", result);
  result.closed = await settleLiveDuties(now, opts.settleBatch ?? SETTLE_BATCH);
  result.opened = await openDueDuties(settings.since, now);
  const eod = await rollOverdueDuties(settings, now);
  result.rolled = eod.rolled;
  result.proposed = eod.proposed;
  result.summary = await maybeSendEndOfDaySummary(settings, now);
  return result;
}

/**
 * Включили — «с этой минуты»; выключили — дата снимается, живые обязанности закрываются причиной «правило выключено»,
 * их задачи становятся обычными «перезвонить» (ведут себя как раньше: их закрывают прежние пути). Включат снова —
 * снова «с этой минуты»: накопленное за время выключения не нахлынет (ревью 24.12, п.6).
 */
async function syncSwitchMoment(s: MustReachSettings, now: Date): Promise<MustReachSettings> {
  if (s.enabled && !s.since) {
    await prisma.settings.updateMany({ where: { id: "singleton", mustReachEnabled: true, mustReachSince: null }, data: { mustReachSince: now } });
    return { ...s, since: now };
  }
  if (!s.enabled) {
    if (s.since) await prisma.settings.updateMany({ where: { id: "singleton", mustReachEnabled: false }, data: { mustReachSince: null } });
    await releaseLiveDuties(now);
    return { ...s, since: null };
  }
  return s;
}

/**
 * Рубильник выключили: живые обязанности отпускаются. Рубильник перечитывается под замком строки настроек в каждой
 * транзакции (ревью PR 642): включили обратно, пока шла порция, — остальные задачи не закрываются.
 */
async function releaseLiveDuties(now: Date): Promise<void> {
  const live = await prisma.mustReachDuty.findMany({ where: { status: { not: "closed" } }, select: { id: true, interactionId: true }, take: SETTLE_BATCH });
  for (const d of live) {
    const switchedOn = await prisma.$transaction(async (tx) => {
      const [setting] = await tx.$queryRaw<Array<{ on: boolean }>>`
        SELECT "mustReachEnabled" AS "on" FROM "Settings" WHERE "id" = 'singleton' FOR SHARE`;
      if (setting?.on ?? true) return true;
      const done = await tx.mustReachDuty.updateMany({ where: { id: d.id, status: { not: "closed" } },
        data: { status: "closed", closedAt: now, closeReason: "switched_off" } });
      if (done.count === 0 || !d.interactionId) return false;
      await tx.interaction.updateMany({ where: { id: d.interactionId, autoTaskKind: MUST_REACH_TASK_KIND, completedAt: null },
        data: { autoTaskKind: "no_answer_retry" } });
      return false;
    }).catch((err) => {
      void logSystemError("api", `Дозвон до клиента: правило выключено, задача не отпущена: ${describeError(err)}`, { dedupKey: "must-reach-release" });
      return false;
    });
    if (switchedOn) return;
  }
}

async function openDueDuties(since: Date, now: Date): Promise<number> {
  // Новые заявки после включения. Старые карточки сюда не попадают никогда: createdAt раньше `since`.
  // «Прочее» (реклама, работа, чужой город) — без задачи, как у первого звонка (services/leads/firstCall.ts); если бот
  // пообещал такому звонок — задача нужна (ниже, отдельная выборка за 3 дня).
  const fresh = await prisma.$queryRaw<Array<{ id: string; createdAt: Date }>>`
    SELECT c."id", c."createdAt" FROM "Client" c
    WHERE c."createdAt" >= ${since} AND c."deletedAt" IS NULL AND c."assignedAgentId" IS NOT NULL AND c."isTraining" = false
      AND c."kind" <> 'OTHER'
      AND c."assignmentRefusedAt" IS NULL AND c."assignmentCompletedAt" IS NULL
      AND (c."assignReason" IS NULL OR c."assignReason" <> ALL(${NO_DUTY_ASSIGN_REASONS}::text[]))
      AND NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."clientId" = c."id")
    ORDER BY c."createdAt" ASC LIMIT ${OPEN_BATCH}`;
  const otherFrom = new Date(Math.max(since.getTime(), now.getTime() - OTHER_PROMISE_LOOKBACK_MS));
  const others = await prisma.$queryRaw<Array<{ id: string; createdAt: Date }>>`
    SELECT c."id", c."createdAt" FROM "Client" c
    WHERE c."createdAt" >= ${otherFrom} AND c."kind" = 'OTHER' AND c."deletedAt" IS NULL AND c."assignedAgentId" IS NOT NULL
      AND c."isTraining" = false AND c."assignmentRefusedAt" IS NULL AND c."assignmentCompletedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."clientId" = c."id")
    ORDER BY c."createdAt" ASC LIMIT ${OPEN_BATCH}`;
  const promised = await clientsPromisedCall(others, now);
  // Старый клиент сам написал или позвонил после долгой тишины — новое обращение (решение владельца 24.12).
  const returning = await prisma.$queryRaw<Array<{ id: string; eventAt: Date }>>`
    SELECT x."id", x."eventAt" FROM (
      SELECT c."id", c."lastContactAt",
        GREATEST(c."lastClientMessageAt", c."returnedAt",
          (SELECT max(ic."startedAt") FROM "IncomingCall" ic WHERE ic."clientId" = c."id" AND ic."startedAt" >= ${since})) AS "eventAt"
      FROM "Client" c
      WHERE c."deletedAt" IS NULL AND c."assignedAgentId" IS NOT NULL AND c."isTraining" = false AND c."kind" <> 'OTHER'
        AND c."assignmentRefusedAt" IS NULL AND c."assignmentCompletedAt" IS NULL
        AND (c."lastClientMessageAt" >= ${since} OR c."returnedAt" >= ${since}
          OR EXISTS (SELECT 1 FROM "IncomingCall" ic WHERE ic."clientId" = c."id" AND ic."startedAt" >= ${since}))
    ) x
    WHERE x."eventAt" >= ${since}
      AND x."lastContactAt" < x."eventAt" - ${MUST_REACH_RETURN_QUIET_MS / 1000} * interval '1 second'
      AND NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."clientId" = x."id"
        AND (d."status" <> 'closed' OR d."closedAt" > x."eventAt" - ${MUST_REACH_REOPEN_COOLDOWN_MS / 1000} * interval '1 second'))
    ORDER BY x."eventAt" ASC LIMIT ${OPEN_BATCH}`;
  let opened = 0;
  for (const c of [...fresh, ...promised]) if (await openMustReachDuty({ clientId: c.id, cause: "new_lead", triggerAt: c.createdAt, now }).catch(logOpenError)) opened++;
  for (const c of returning) if (await openMustReachDuty({ clientId: c.id, cause: "returning", triggerAt: c.eventAt, now }).catch(logOpenError)) opened++;
  return opened;
}

/** Карточки «Прочее», которым бот в переписке пообещал звонок или связь (тот же словарь, что у сторожа обещаний). */
async function clientsPromisedCall<T extends { id: string; createdAt: Date }>(rows: T[], now: Date): Promise<T[]> {
  if (rows.length === 0) return [];
  const chats = await prisma.botConversation.findMany({ where: { clientId: { in: rows.map((r) => r.id) } }, select: { clientId: true, messages: true } });
  return rows.filter((r) => chats.some((c) => {
    if (c.clientId !== r.id || !Array.isArray(c.messages)) return false;
    const botOnly = (c.messages as Array<{ role?: unknown; by?: { kind?: unknown } | null }>)
      .filter((m) => !(m?.role === "assistant" && (m.by?.kind === "agent" || m.by?.kind === "manual"))) as unknown as ConversationMessage[];
    // Свежее обещание тоже обещание: «ещё рано звать человека» (PROMISE_GRACE_MS) здесь ни при чём.
    const promise = lastAgentContactPromise(botOnly, null, new Date(now.getTime() + PROMISE_GRACE_MS));
    return !!promise && promise.at.getTime() >= r.createdAt.getTime() - 60 * 60_000;
  }));
}

function logOpenError(err: unknown): null {
  void logSystemError("api", `Дозвон до клиента: задача не открыта: ${describeError(err)}`, { dedupKey: "must-reach-open" });
  return null;
}

type LiveDuty = { id: string; clientId: string; triggerAt: Date; agentId: string | null; interactionId: string | null; status: string;
  proposedAt: Date | null; lastCheckedAt: Date | null };

/**
 * Закрыть по факту: разговор, ответ в переписке, показ, отказ клиента, Корзина, конец работы. Сеть безопасности для
 * всех путей (звонок, чат, бот, руками) — одна выборка на порцию живых обязанностей, без правок в каждом канале.
 * Порции по кругу (ревью 24.12, п.8): открытые — давно не проверенные первыми, 501-я дождётся следующего тика;
 * предложения «закрыть» — отдельно и раз в час. Переписки читаются только те, где что-то менялось после прошлой проверки.
 */
async function settleLiveDuties(now: Date, batch: number): Promise<number> {
  const select = { id: true, clientId: true, triggerAt: true, agentId: true, interactionId: true, status: true, proposedAt: true, lastCheckedAt: true } as const;
  const open = await prisma.mustReachDuty.findMany({
    where: { status: "open" }, select,
    orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    take: batch,
  });
  const proposed = await prisma.mustReachDuty.findMany({
    where: { status: "proposed", OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(now.getTime() - PROPOSED_CHECK_EVERY_MS) } }] },
    select, orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
    take: batch,
  });
  const duties: LiveDuty[] = [...open, ...proposed];
  if (duties.length === 0) return 0;
  await prisma.mustReachDuty.updateMany({ where: { id: { in: duties.map((d) => d.id) } }, data: { lastCheckedAt: now } });
  const ids = [...new Set(duties.map((d) => d.clientId))];
  const [clients, talked, inbound, anyInbound, showings, botHeads, telegramHeads, directHeads, deleteRequests] = await Promise.all([
    prisma.client.findMany({
      where: { id: { in: ids } },
      select: { id: true, deletedAt: true, assignedAgentId: true, assignmentRefusedAt: true, assignmentRefusedByAgentId: true,
        assignmentCompletedAt: true, lostAt: true, lastClientMessageAt: true },
    }),
    fetchLastCallContactByClient(ids),
    prisma.incomingCall.groupBy({
      by: ["clientId"],
      where: { clientId: { in: ids }, answered: true, answeredByConsultant: false, talkSeconds: { gt: 0 } },
      _max: { startedAt: true },
    }),
    prisma.incomingCall.groupBy({ by: ["clientId"], where: { clientId: { in: ids } }, _max: { startedAt: true } }),
    prisma.interaction.groupBy({
      by: ["clientId"],
      where: { clientId: { in: ids }, type: "SHOWING", ...COUNTED_SHOWING_WHERE },
      _max: { createdAt: true },
    }),
    prisma.botConversation.findMany({ where: { clientId: { in: ids } }, select: { id: true, clientId: true, updatedAt: true } }),
    prisma.telegramConversation.findMany({ where: { clientId: { in: ids } }, select: { id: true, clientId: true, updatedAt: true } }),
    prisma.telegramDirectConversation.findMany({ where: { clientId: { in: ids } }, select: { id: true, clientId: true, updatedAt: true } }),
    prisma.clientDeleteRequest.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, status: { in: ["PENDING", "APPROVED"] } }, _max: { createdAt: true } }),
  ]);
  // Переписку читаем, только если она менялась после прошлой проверки этой обязанности (минута запаса на часы).
  const checkedAt = new Map(duties.map((d) => [d.clientId, d.lastCheckedAt]));
  const history = (heads: typeof botHeads) => {
    const ids = heads.filter(c => {
      const last = c.clientId ? checkedAt.get(c.clientId) : null;
      return !last || c.updatedAt.getTime() >= last.getTime() - 60_000;
    }).map(c => c.id);
    return { where: { id: { in: ids } }, select: { clientId: true, messages: true } } as const;
  };
  // 25.12.2026 — ответ засчитываем только внутри одного диалога.
  const chats = (await Promise.all([
    prisma.botConversation.findMany(history(botHeads)),
    prisma.telegramConversation.findMany(history(telegramHeads)),
    prisma.telegramDirectConversation.findMany(history(directHeads)),
  ])).flat();
  const byClient = new Map(clients.map((c) => [c.id, c]));
  const inboundAt = new Map(inbound.map((r) => [r.clientId as string, r._max.startedAt]));
  const lastCallAt = new Map(anyInbound.map((r) => [r.clientId as string, r._max.startedAt]));
  const showingAt = new Map(showings.map((r) => [r.clientId, r._max.createdAt]));
  const deleteAt = new Map(deleteRequests.map((r) => [r.clientId, r._max.createdAt]));
  const hasBotChat = new Set(botHeads.map((c) => c.clientId).filter((id): id is string => !!id));
  const chatsBy = new Map<string, unknown[]>();
  for (const c of chats) if (c.clientId) chatsBy.set(c.clientId, [...(chatsBy.get(c.clientId) ?? []), c.messages]);

  let closed = 0;
  for (const duty of duties) {
    const client = byClient.get(duty.clientId);
    const after = (at: Date | null | undefined) => !!at && at.getTime() >= duty.triggerAt.getTime();
    let reason: MustReachCloseReason | null = null;
    if (!client) reason = "client_gone";
    else if (client.deletedAt || after(deleteAt.get(client.id))) reason = "trash";
    else if (client.assignmentCompletedAt) reason = "work_done";
    // «Без сделки» закрывает, только если карточка осталась у того же агента: передали другому или в очередь — обязанность
    // идёт за карточкой, звонить будет новый (ревью 24.12, п.7). Отказ клиента от переписки — ниже, той же дверью, что станция.
    else if ((client.assignmentRefusedAt && client.assignedAgentId && client.assignedAgentId === client.assignmentRefusedByAgentId) || after(client.lostAt)) reason = "refused";
    else if (after(talked.get(client.id)) || after(inboundAt.get(client.id))) reason = "talked";
    else if (after(showingAt.get(client.id))) reason = "showing";
    else if ((chatsBy.get(client.id) ?? []).some((messages) => clientAnsweredStaff(messages, duty.triggerAt))) reason = "chat_reply";
    else if (await clientRefusedContact(client.id)) reason = "refused";
    if (reason) {
      if (await closeMustReachDuty(duty.clientId, reason, { now }).catch((err) => {
        void logSystemError("api", `Дозвон до клиента: задача не закрыта: ${describeError(err)}`, { dedupKey: "must-reach-close" });
        return false;
      })) closed++;
      continue;
    }
    if (!client) continue;
    // Предложение «закрыть», а клиент сам написал или позвонил — задача снова в работе, срок от сейчас (ревью 24.12, п.2).
    if (duty.status === "proposed" && duty.proposedAt) {
      const since = duty.proposedAt.getTime();
      // Звонок или содержательное сообщение; «ок», смайлик и «спасибо» задачу не будят (ревью PR 642). Судит переписка
      // бота; по одной отметке времени — только если переписки бота у клиента нет вовсе (Telegram и т.п.). Переписка есть,
      // но с прошлой проверки не менялась — её «ок» уже судили, отметка его второй раз не будит (ревью 24.12, п.3).
      const fresh = chatsBy.get(client.id) ?? [];
      const wrote = !!client.lastClientMessageAt && client.lastClientMessageAt.getTime() > since && (!hasBotChat.has(client.id) ||
        fresh.some((messages) => customerLinesSince(messages, duty.proposedAt!).some((line) => !isEmptyCustomerMessage(line))));
      const called = (lastCallAt.get(client.id)?.getTime() ?? 0) > since;
      if (wrote || called) {
        const reopened = await reopenProposedMustReach(prisma, duty.id, now);
        if (reopened && duty.interactionId) {
          await prisma.interaction.updateMany({ where: { id: duty.interactionId, completedAt: null },
            data: { nextAction: REOPEN_TEXT, nextActionDate: reopened.start } });
        }
      }
    }
    // «Не звоните» (без «не пишите»): задача не закрывается, а становится «напишите клиенту» — станция ему не звонит
    // (дверь отказа, lib/robotCallPolicy.ts), агент переписывается (решение 24.12, поток O). Без нижней границы по времени:
    // просьба до обращения тоже в силе, пока клиент её не снял (новый номер или «позвоните»).
    if (duty.interactionId && (await clientAskedNoCalls(client.id))) {
      await prisma.interaction.updateMany({
        where: { id: duty.interactionId, completedAt: null, NOT: { nextAction: MUST_REACH_NO_CALL_TEXT } },
        data: { nextAction: MUST_REACH_NO_CALL_TEXT },
      });
    }
    // Карточку передали другому агенту или в очередь — задача уходит вместе с ней (сама передача — существующим путём).
    if (client.assignedAgentId !== duty.agentId) {
      await prisma.mustReachDuty.update({ where: { id: duty.id }, data: { agentId: client.assignedAgentId } });
      if (duty.interactionId) await prisma.interaction.updateMany({ where: { id: duty.interactionId }, data: { subjectAgentId: client.assignedAgentId } });
    }
  }
  return closed;
}

/**
 * ОТКАЗ КЛИЕНТА — ОДНА ТОЧКА ДЛЯ ЭТОГО ПРАВИЛА. «Не пишите мне» (BotConversation.optedOutAt) закрывает задачу причиной
 * «отказался» — без нижней границы по времени (ревью 24.12, п.3): просьба, сказанная до обращения, в силе, пока её не
 * сняло новое обращение клиента по делу (правило PR 641, lib/customerOptOut.ts снимает отметку само).
 */
async function clientRefusedContact(clientId: string): Promise<boolean> {
  return hasOptedOutOfContact({ clientId }).catch(() => false);
}

/** Клиент просил не звонить — та же проверка, что у станции (robotCallPolicy.ts); «не пишите» уже обработано выше. */
async function clientAskedNoCalls(clientId: string): Promise<boolean> {
  return clientOptedOutOfCalls(clientId).catch(() => false);
}

export const MUST_REACH_NO_CALL_TEXT = `${MUST_REACH_TEXT_PREFIX}: клиент просит не звонить — напишите ему в переписке`;
const ROLLED_PROMISE_TEXT = `${MUST_REACH_TEXT_PREFIX} до клиента: прошлый срок прошёл без разговора, позвоните`;

/** В переписке сотрудник написал клиенту после обращения, и клиент ему ответил. Чистая. */
export function clientAnsweredStaff(messages: unknown, since: Date): boolean {
  if (!Array.isArray(messages)) return false;
  let staffAt: number | null = null;
  for (const raw of messages) {
    const m = raw as { role?: unknown; at?: unknown; by?: { kind?: unknown } | null } | null;
    if (!m || typeof m.at !== "string") continue;
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || at < since.getTime()) continue;
    const kind = m.by && typeof m.by === "object" ? m.by.kind : undefined;
    if (m.role === "assistant" && (kind === "agent" || kind === "manual")) staffAt ??= at;
    else if (m.role === "user" && staffAt !== null && at > staffAt) return true;
  }
  return false;
}

/**
 * Перенос просроченных: новый срок считается от max(старый срок, сейчас) — после простоя воркера задача не «проматывает»
 * пропущенные дни за три тика (ревью 24.12, п.1). Пропущенный рабочий день засчитывается, только если тик пришёл вовремя:
 * не позже конца следующего рабочего дня (иначе система стояла, и день агенту не ставится). После 3 засчитанных дней —
 * предложение «закрыть», станция и напоминания останавливаются. Условие на старый срок: второй тик ничего не удвоит.
 */
async function rollOverdueDuties(settings: MustReachSettings, now: Date): Promise<{ rolled: number; proposed: number }> {
  const due = await prisma.mustReachDuty.findMany({
    where: { status: "open", deadlineAt: { lte: now } },
    select: { id: true, clientId: true, agentId: true, deadlineAt: true, missedDays: true, interactionId: true },
    orderBy: { deadlineAt: "asc" },
    take: SETTLE_BATCH,
  });
  if (due.length === 0) return { rolled: 0, proposed: 0 };
  const agentIds = [...new Set(due.map((d) => d.agentId).filter((id): id is string => !!id))];
  const agents = new Map((await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, weeklyDaysOff: true } })).map((a) => [a.id, a]));
  let rolled = 0;
  let proposed = 0;
  for (const d of due) {
    const cal = calendarOf(settings, d.agentId ? agents.get(d.agentId) : null);
    const onTime = now.getTime() < nextMustReachWindow(d.deadlineAt, settings.hours, cal).deadline.getTime();
    // Карточка в очереди без агента (уволен, снята в раздачу): день не засчитывается, звонить было некому (ревью PR 642).
    const days = d.missedDays + (onTime && d.agentId ? 1 : 0);
    if (days >= MUST_REACH_PROPOSE_AFTER_DAYS) {
      const done = await prisma.mustReachDuty.updateMany({
        where: { id: d.id, status: "open", deadlineAt: d.deadlineAt },
        data: { status: "proposed", missedDays: days, proposedAt: now, lastRolledAt: now },
      });
      if (done.count === 0) continue;
      // Станция больше не звонит. Сначала остановить серию: она снимает обещание «CRM перезвонит сама».
      await closeOutboundRedialByAgent(d.clientId, "must_reach_proposed", now).catch(() => false);
      if (d.interactionId) {
        await prisma.interaction.updateMany({
          where: { id: d.interactionId, completedAt: null },
          data: { nextAction: `${MUST_REACH_TEXT_PREFIX} не вышло за ${MUST_REACH_PROPOSE_AFTER_DAYS} рабочих дня: закройте карточку (в Корзину) или отметьте разговор`, nextActionDate: now },
        });
      }
      // Клиенту здесь ничего не отправляем: текст последнего сообщения ещё не согласован с владельцем (24.12.2026).
      proposed++;
      continue;
    }
    const next = nextMustReachWindow(new Date(Math.max(d.deadlineAt.getTime(), now.getTime())), settings.hours, cal);
    const done = await prisma.mustReachDuty.updateMany({
      where: { id: d.id, status: "open", deadlineAt: d.deadlineAt },
      data: { deadlineAt: next.deadline, missedDays: days, lastRolledAt: now },
    });
    if (done.count === 0) continue;
    // Задача переезжает на утро, чтобы быть в «Сегодня»; более позднее время (живое обещание станции) не трогаем, а
    // прошедшее «CRM перезвонит сама в 14:30» убираем: звонка в 14:30 уже не будет (ревью 24.12, п.9).
    if (d.interactionId) {
      const stale = { id: d.interactionId, completedAt: null, OR: [{ nextActionDate: null }, { nextActionDate: { lt: next.start } }] };
      await prisma.interaction.updateMany({ where: { ...stale, nextAction: { startsWith: REDIAL_PROMISE_PREFIX } },
        data: { nextAction: ROLLED_PROMISE_TEXT, nextActionDate: next.start } });
      await prisma.interaction.updateMany({ where: stale, data: { nextActionDate: next.start } });
    }
    rolled++;
  }
  return { rolled, proposed };
}

/**
 * Одна сводка в день в колокольчик руководства (без пуша, как «Показ не отмечен»): после конца рабочего дня, когда
 * перенос дошёл до конца, — кому сегодня не дозвонились. Ключ — день отправки, не больше одной в сутки (ревью 24.12,
 * п.1). Утренний догон после простоя сводку не шлёт: эти клиенты попадут в вечернюю, если и днём не дозвонились. Пусто — молчим.
 */
async function maybeSendEndOfDaySummary(settings: MustReachSettings, now: Date): Promise<boolean> {
  const day = dushanbeDateString(now);
  if (now.getTime() < dushanbeInputToDate(day, settings.hours.end).getTime()) return false;
  if (await prisma.processedMessage.findFirst({ where: { channel: "must-reach-eod", messageId: day }, select: { id: true } })) return false;
  if (await prisma.mustReachDuty.count({ where: { status: "open", deadlineAt: { lte: now } } })) return false; // перенос ещё идёт
  const missed = await prisma.mustReachDuty.findMany({
    where: { status: { not: "closed" }, lastRolledAt: { gte: dushanbeStartOfToday(now) } },
    select: { agentId: true, clientId: true },
    take: 5_000,
  });
  if (missed.length === 0) return false;
  try {
    await prisma.processedMessage.create({ data: { channel: "must-reach-eod", messageId: day, completedAt: now } });
  } catch (err) {
    if (isUniqueViolation(err)) return false; // сводка за этот день уже ушла
    throw err;
  }
  const agentIds = [...new Set(missed.map((m) => m.agentId).filter((id): id is string => !!id))];
  const agents = new Map((await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, fullName: true } })).map((a) => [a.id, a]));
  const clients = new Map((await prisma.client.findMany({ where: { id: { in: missed.map((m) => m.clientId) } }, select: { id: true, fullName: true, kind: true, shortId: true } })).map((c) => [c.id, c]));
  const groups = new Map<string, string[]>();
  for (const m of missed) {
    const name = (m.agentId && agents.get(m.agentId)?.fullName) || "Без агента";
    const c = clients.get(m.clientId);
    if (c) groups.set(name, [...(groups.get(name) ?? []), formatClientName(c)]);
  }
  const body = [...groups.entries()].map(([agent, list]) => `${agent} (${list.length}): ${list.join(", ")}`).join("\n");
  const recipients = await findAgentsWithPermission("clients.assign");
  await notifyFeedOnly(recipients, {
    kind: "oversight",
    title: `Не дозвонились сегодня: ${missed.length}`,
    body,
    url: "/oversight",
    tag: `must-reach-eod-${day}`,
  });
  return true;
}


// ── Чтение: карточка и счётчик первой недели ─────────────────────────────────────────────────────────

export async function mustReachCardView(clientId: string): Promise<MustReachCardView | null> {
  const duty = await prisma.mustReachDuty.findFirst({
    where: { clientId, status: { not: "closed" } },
    select: { status: true, cause: true, deadlineAt: true, missedDays: true },
  });
  if (!duty) return null;
  return {
    status: duty.status as MustReachCardView["status"],
    cause: duty.cause as MustReachCardView["cause"],
    deadlineAt: duty.deadlineAt.toISOString(),
    missedDays: duty.missedDays,
    suggestedTrashReason: duty.status === "proposed" ? "NO_CONTACT_EVER" : null,
  };
}

/** Сколько задач «Дозвониться» на агента в день и чем закрыты — контроль первой недели (без нового экрана). */
export async function mustReachStats(days: number, now: Date = new Date()): Promise<MustReachStatsRow[]> {
  const from = new Date(now.getTime() - Math.max(1, Math.min(31, days)) * DAY_MS);
  const rows = await prisma.mustReachDuty.findMany({
    where: { createdAt: { gte: from } },
    select: { createdAt: true, agentId: true, status: true, closeReason: true },
    take: 20_000,
  });
  const agentIds = [...new Set(rows.map((r) => r.agentId).filter((id): id is string => !!id))];
  const names = new Map((await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, fullName: true } })).map((a) => [a.id, a.fullName]));
  const out = new Map<string, MustReachStatsRow>();
  for (const r of rows) {
    const day = dushanbeDateString(r.createdAt);
    const key = `${day}|${r.agentId ?? ""}`;
    const row = out.get(key) ?? { day, agentId: r.agentId, agentName: r.agentId ? names.get(r.agentId) ?? null : null, opened: 0, stillOpen: 0, proposed: 0, closed: {} };
    row.opened++;
    if (r.status === "open") row.stillOpen++;
    else if (r.status === "proposed") row.proposed++;
    else if (r.closeReason) {
      const reason = r.closeReason as MustReachCloseReason;
      row.closed[reason] = (row.closed[reason] ?? 0) + 1;
    }
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => (a.day === b.day ? (a.agentName ?? "").localeCompare(b.agentName ?? "") : a.day < b.day ? 1 : -1));
}
