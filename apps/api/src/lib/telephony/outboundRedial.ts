import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { REDIAL_MAX_DIALS } from "@royal-home/shared";
import { dushanbeDateString } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { cardHasPhone, phoneTail } from "../clientPhones.js";
import { beginOrigination, endOrigination, hasLiveCall } from "./callTracker.js";
import { AUTO_CONNECT_MAX_AGE_MS, dialOperatorThenClient } from "./callbackConnect.js";
import {
  chooseRedialOrder,
  clientFirstSkipLogLine,
  clientFirstSkipReason,
  normalizeRedialReason,
  OUTBOUND_REDIAL_NOTE_PREFIX,
  planRedialStep,
  redialDailyLimitReached,
  redialTaskText,
  type RedialStep,
  notDialableWhy,
} from "./outboundRedialPlan.js";
import {
  closeRedialPromises,
  closeRow,
  leaveAgentTask,
  loadAgentDaysOff,
  loadOutboundRedialSettings,
  redialCalendar,
  redialCallsToday,
  refreshRedialPromise,
  resolveRedialAgent,
  withdrawRedialPromise,
  type OutboundRedialSettings,
  type RedialAgent,
  type Row,
} from "./outboundRedialQueue.js";
import { missedRedialPendingFor } from "./redialCrossQueue.js";
import { alignToRedialWindow, isRedialWorkingTime } from "./redialSchedule.js";
import { pressOneForRedial, pressOneSkipLogLine } from "./redialPressOne.js";

/**
 * АВТОДОЗВОН АГЕНТА (17.12.2026, владелец: «чтобы ни один клиент не ушёл без ответа»).
 *
 * Агент позвонил клиенту, клиент не ответил. Раньше агенту ставилась задача «Перезвонить — клиент не ответил
 * (попытка N из 3)», и перезванивал он сам. Теперь (рубильник Settings.outboundRedialEnabled, по умолчанию ВЫКЛ)
 * перезванивает станция по расписанию из outboundRedialPlan.ts, а агент видит «CRM перезвонит сама в ЧЧ:ММ».
 *
 * ОДИН ПУТЬ ЗВОНКА. «Сначала агент»: dialOperatorThenClient (тот же, что у автоперезвона пропущенным и кнопки
 * «Позвонить»), только звонит не дежурному, а агенту этого клиента: запись, расшифровка, исход и хронология те же.
 * «Сначала клиент» (рубильник outboundRedialClientFirst): outboundRedialClientFirst.ts, робот набирает клиента
 * и соединяет с агентом на мобильный путём станции royalhome-redial-connect. Путь не установлен на станции, агенту
 * некуда звонить или робот не готов: «сначала агент», причина одной строкой в журнал процесса.
 *
 * ЗАДАЧА И ОЧЕРЕДЬ В СВЯЗКЕ. «CRM перезвонит сама» висит у агента, только пока живёт строка очереди: серия
 * закрылась без разговора (устарела, рубильник выключили, звонить некому) — задача становится «перезвоните сами».
 *
 * ГРАНИЦЫ. Тик живёт в процессе api (карта живых звонков, callMemoryTicks.ts). Руководству ничего не шлёт
 * (решение 27.11). Звонок автодозвона не заводит цепочку «попытка N из 3» (call.redial) и не считается
 * недозвоном агента в тревоге «у сотрудника не звонит телефон». С очередью пропущенных не пересекается
 * (redialCrossQueue.ts): пока у клиента живая строка пропущенных, автодозвон ждёт.
 */

/** Агент занят или бронь не легла: возвращаемся через это время, попытку не тратим. */
export const OUTBOUND_REDIAL_BUSY_RETRY_MS = 2 * 60 * 1000;
/** Агент не снял трубку на автодозвоне: следующая проба через это время. */
export const OUTBOUND_REDIAL_AGENT_NO_PICKUP_RETRY_MS = 10 * 60 * 1000;
/** Сколько ждём итог набранного звонка, прежде чем закрыть попытку «итог не виден». */
export const OUTBOUND_REDIAL_OUTCOME_WAIT_MS = 15 * 60 * 1000;
/** Агент ещё в разговоре: итог ждём дольше, но не бесконечно. */
export const OUTBOUND_REDIAL_OUTCOME_WAIT_LIVE_MS = 90 * 60 * 1000;
/** У клиента живая очередь пропущенных: автодозвон смотрит снова через это время. */
export const OUTBOUND_REDIAL_CROSS_QUEUE_RETRY_MS = 30 * 60 * 1000;
/** Сколько держим агента «занятым» после набора робота «сначала клиент», если итог робота не пришёл раньше. */
export const OUTBOUND_REDIAL_ROBOT_HOLD_MS = 5 * 60 * 1000;
/** Сколько строк очереди разбираем за тик в поисках той, до которой можно дозвониться. */
const CANDIDATES_PER_TICK = 10;

const dialGuard = new Map<string, number>();
/**
 * Агент, к которому робот «сначала клиент» сейчас ведёт клиента: в карте живых звонков его нет (звонит робот),
 * поэтому тик сам не набирает этому агенту другого клиента, пока итог робота не пришёл (находка 2, 17.12).
 * Ручной звонок агента из карточки эта бронь не держит: тогда перевод получит «занят», и клиент станет задачей.
 */
const robotHold = new Map<string, { until: number; redialId: string }>();

/** Обновить время в открытой задаче «CRM перезвонит сама в ЧЧ:ММ» после переноса. */
async function refreshAgentTask(clientId: string, step: RedialStep, now: Date): Promise<void> {
  await leaveAgentTask(clientId, redialTaskText(step, now), step.kind === "call" ? step.at : now);
}

function releaseRobotHold(redialId: string): void {
  for (const [agentId, hold] of robotHold) if (hold.redialId === redialId) robotHold.delete(agentId);
}

/** Перенести звонок строки и время в задаче «CRM перезвонит сама» (второе ревью 17.12, п.6). */
async function postpone(row: Row, at: Date, now: Date): Promise<void> {
  await prisma.outboundRedial.update({ where: { id: row.id }, data: { nextAttemptAt: at } });
  await refreshRedialPromise(row.clientId, at, now);
}

/**
 * «Поговорили» по звонку через CRM: станция сказала TALKED, и разбор записи не поставил «не ответил» (второе ревью
 * 17.12, п.3: станция считает разговором и автоответчик). Исход ещё пуст (разбор не дошёл) — считаем разговором:
 * лишний звонок клиенту, который только что говорил, хуже; если разбор потом поставит «не ответил», aiCallOutcome
 * заведёт серию заново.
 */
const TALKED_CALL_WHERE = { callAttempt: "TALKED" as const, OR: [{ outcome: null }, { outcome: { not: "NO_ANSWER" as const } }] };

async function settleRow(row: Row, settings: OutboundRedialSettings, now: Date): Promise<void> {
  const outcome = row.lastOutcome;
  const lastAt = row.lastAttemptAt ?? now;
  releaseRobotHold(row.id);
  if (outcome === "answered") {
    await closeRow(row.id, "done", "answered");
    await closeRedialPromises(row.clientId, now);
    return;
  }
  if (outcome === "transferred") {
    // Робот передал клиента агенту. Взял ли агент, станция роботу не говорит: разговор агента виден по записи звонка.
    const talked = await prisma.interaction.count({
      where: { clientId: row.clientId, type: "CALL", archiveReview: false, createdAt: { gte: lastAt }, ...TALKED_CALL_WHERE },
    });
    if (talked > 0) {
      await closeRow(row.id, "done", "answered");
      await closeRedialPromises(row.clientId, now);
      return;
    }
    await closeRow(row.id, "done", "transferred_unconfirmed");
    await leaveAgentTask(row.clientId, "Автодозвон соединял клиента с вами: если не поговорили, перезвоните ему", now);
    return;
  }
  if (outcome === "unseen") {
    // «Нажмите один», а связь со станцией прерывалась: агент мог нажать и уже поговорить. Снова не звоним — тот же
    // итог, что «итог не виден» ниже, задача агенту (ревью 24.12.2026).
    await closeRow(row.id, "gave_up", "outcome_unseen");
    await leaveAgentTask(row.clientId, "Автодозвон звонил вам, но связь со станцией прерывалась и итог не виден: проверьте историю и свяжитесь с клиентом сами", now);
    return;
  }
  if (outcome === "client_waiting") {
    // Клиент ответил роботу и услышал «специалист наберёт сам»: это обещание, его выполняет человек.
    await closeRow(row.id, "gave_up", "robot_not_transferred");
    await leaveAgentTask(row.clientId, "Клиент ответил автодозвону и ждёт вашего звонка: перезвоните ему сейчас", now);
    return;
  }
  // Агент не снял или снял и не нажал 1 («нажмите один», 24.12.2026): клиенту не звонили. Один счёт и одни окна:
  // повтор через OUTBOUND_REDIAL_AGENT_NO_PICKUP_RETRY_MS, вместе с попытками клиента не больше REDIAL_MAX_DIALS.
  if (outcome === "agent_no_pickup" || outcome === "agent_unconfirmed") {
    const misses = row.agentNoPickups + 1;
    // Попытка клиента не потрачена: клиенту не звонили.
    const attempts = Math.max(0, row.attempts - 1);
    // Наборы, где агент не снял, тоже в общем пределе: по одному случаю не больше REDIAL_MAX_DIALS.
    if (attempts + misses >= REDIAL_MAX_DIALS) {
      await closeRow(row.id, "gave_up", outcome === "agent_unconfirmed" ? "agent_unconfirmed" : "agent_unreachable", { attempts, agentNoPickups: misses });
      await leaveAgentTask(
        row.clientId,
        outcome === "agent_unconfirmed"
          ? "Автодозвон звонил вам, но 1 не нажали, и клиенту не звонили: позвоните ему сами или напишите в WhatsApp"
          : "Автодозвон не смог соединить вас с клиентом: позвоните ему сами или напишите в WhatsApp",
        now
      );
      return;
    }
    const cal = redialCalendar(settings, await loadAgentDaysOff(row.agentId));
    const retryAt = alignToRedialWindow(new Date(now.getTime() + OUTBOUND_REDIAL_AGENT_NO_PICKUP_RETRY_MS), settings.workStart, settings.workEnd, cal);
    await prisma.outboundRedial.update({
      where: { id: row.id },
      data: {
        attempts,
        agentNoPickups: misses,
        // Агент не снял: клиенту не звонили, суточный предел клиента не тратим.
        ...(row.dayKey === dushanbeDateString(lastAt) && row.dayCalls > 0 ? { dayCalls: row.dayCalls - 1 } : {}),
        settledAt: now,
        nextAttemptAt: retryAt,
      },
    });
    await refreshRedialPromise(row.clientId, retryAt, now);
    return;
  }
  // no_answer
  const reason = normalizeRedialReason(row.reason);
  const step = planRedialStep({
    reason,
    phone: row.phone,
    callsDone: row.attempts,
    agentMisses: row.agentNoPickups,
    from: lastAt,
    workStart: settings.workStart,
    workEnd: settings.workEnd,
    calendar: redialCalendar(settings, await loadAgentDaysOff(row.agentId)),
  });
  if (
    step.kind === "call" &&
    dushanbeDateString(step.at) === dushanbeDateString(now) &&
    redialDailyLimitReached(await redialCallsToday(row.clientId, now), settings.dailyMax)
  ) {
    // Сегодня клиенту уже звонили сколько можно: звонок на сегодня не обещаем, дальше человек.
    await closeRow(row.id, "gave_up", "daily_limit");
    await leaveAgentTask(row.clientId, redialTaskText({ kind: "whatsapp", why: "exhausted" }, now), now);
    return;
  }
  if (step.kind === "call") {
    await prisma.outboundRedial.update({ where: { id: row.id }, data: { settledAt: now, nextAttemptAt: step.at } });
    await refreshAgentTask(row.clientId, step, now);
    return;
  }
  await closeRow(row.id, "gave_up", `whatsapp_${step.why}`);
  await leaveAgentTask(row.clientId, redialTaskText(step, now), now);
}

/** Итоги попыток: у кого итог пришёл от звонка, и у кого так и не пришёл. */
async function settleOutcomes(settings: OutboundRedialSettings, now: Date): Promise<void> {
  const withOutcome = await prisma.outboundRedial.findMany({
    where: { status: "pending", lastAttemptAt: { not: null }, lastOutcome: { not: null }, settledAt: null },
    orderBy: { lastAttemptAt: "asc" },
    take: 20,
  });
  for (const row of withOutcome) {
    try {
      await settleRow(row, settings, now);
    } catch (err) {
      void logSystemError("telephony", `Автодозвон агента: итог попытки не разобран: ${describeError(err)}`, { dedupKey: "outbound-redial-settle" });
    }
  }
  // Итога нет: звонок оборвался без следа. Не повторяем вслепую. Агент ещё говорит (разговор длиннее 15 минут):
  // ждём конца разговора, но не дольше OUTBOUND_REDIAL_OUTCOME_WAIT_LIVE_MS (находка 9, 17.12).
  const silent = await prisma.outboundRedial.findMany({
    where: { status: "pending", lastAttemptAt: { lt: new Date(now.getTime() - OUTBOUND_REDIAL_OUTCOME_WAIT_MS) }, lastOutcome: null },
    take: 20,
  });
  for (const row of silent) {
    const stillTalking = hasLiveCall(row.agentId) && row.lastAttemptAt! > new Date(now.getTime() - OUTBOUND_REDIAL_OUTCOME_WAIT_LIVE_MS);
    if (stillTalking) continue;
    releaseRobotHold(row.id);
    await closeRow(row.id, "gave_up", "outcome_unseen");
    await leaveAgentTask(row.clientId, "Автодозвон набрал клиента, итог не виден: проверьте историю и свяжитесь с клиентом сами", now);
  }
}

/**
 * Серии, которые закрываются не разговором, а снаружи (рубильник выключили, серия устарела): открытая задача
 * агента «CRM перезвонит сама» становится «перезвоните сами» (находка 6, 17.12). Закрытую агентом не воскрешаем.
 * Не больше 50 за тик.
 */
async function closePendingWithTask(where: object, reason: string, now: Date): Promise<number> {
  const rows = await prisma.outboundRedial.findMany({ where: { status: "pending", ...where }, select: { id: true, clientId: true }, take: 50 });
  for (const row of rows) {
    await closeRow(row.id, "skipped", reason);
    releaseRobotHold(row.id);
    await withdrawRedialPromise(row.clientId, now);
  }
  return rows.length;
}

/** Условия, при которых звонить уже не нужно. */
async function closeReasonBeforeDial(row: Row): Promise<{ status: "done" | "skipped"; reason: string } | null> {
  const client = await prisma.client.findFirst({
    where: { id: row.clientId, deletedAt: null },
    select: { id: true, assignmentCompletedAt: true, lastClientMessageAt: true },
  });
  if (!client) return { status: "skipped", reason: "client_deleted" };
  if (client.assignmentCompletedAt) return { status: "skipped", reason: "assignment_completed" };
  // Клиент сам вышел на связь (написал нам): автодозвон ему больше не нужен, дальше говорят люди.
  if (client.lastClientMessageAt && client.lastClientMessageAt >= row.createdAt) return { status: "done", reason: "client_wrote" };
  // Клиент сам позвонил (ответили мы или нет), с этого номера или с любого другого своего (по карточке):
  // ответили, значит поговорили; не ответили, значит его подхватывает автоперезвон пропущенным. В обоих случаях
  // второй звонок поверх был бы конфликтом.
  const tail = phoneTail(row.phone);
  const incoming = await prisma.incomingCall.findMany({
    where: { startedAt: { gte: row.createdAt }, OR: [{ phone: { endsWith: tail } }, { clientId: row.clientId }] },
    select: { answered: true },
    take: 5,
  });
  if (incoming.length > 0) return { status: "done", reason: incoming.some((c) => c.answered) ? "client_called_back" : "client_called_missed" };
  // Агент сам закрыл или отменил задачу «перезвонить»: человек уже занимается клиентом. Чужие исходы (недозвон
  // другой очереди, сообщение бота) эту задачу не закрывают: closeStaleNextActions не трогает «CRM перезвонит сама»
  // (второе ревью 17.12, п.2), так что completedAt здесь ставят только агент руками или состоявшийся разговор.
  const handled = await prisma.interaction.count({
    where: { clientId: row.clientId, autoTaskKind: "no_answer_retry", OR: [{ completedAt: { gte: row.createdAt } }, { taskCancelledAt: { gte: row.createdAt } }] },
  });
  if (handled > 0) return { status: "done", reason: "agent_handled" };
  // Поговорили: звонком через CRM (TALKED, и разбор не поставил «не ответил») или агент записал контакт руками
  // (звонок со своего телефона, переписка, встреча, показ): исход есть, и это не «не ответил» (находка 4 и второе
  // ревью 17.12, п.3 и п.5).
  const talked = await prisma.interaction.count({
    where: {
      clientId: row.clientId,
      archiveReview: false,
      createdAt: { gte: row.createdAt },
      OR: [
        { type: "CALL", ...TALKED_CALL_WHERE },
        {
          type: { in: ["CALL", "MESSAGE", "MEETING", "SHOWING"] },
          actorKind: "AGENT",
          callAttempt: null,
          AND: [{ outcome: { not: null } }, { outcome: { not: "NO_ANSWER" } }],
        },
      ],
    },
  });
  if (talked > 0) return { status: "done", reason: "talked_meanwhile" };
  return null;
}

export type OutboundRedialTickStatus = "disabled" | "idle" | "dialed" | "failed" | "closed" | "postponed";

/**
 * Один тик (раз в минуту): разобрать итоги, затем позвонить по ОДНОМУ клиенту. Строку, до которой сейчас нельзя
 * дозвониться (вне часов, агент занят), переносим и берём следующую, чтобы одна занятая трубка не держала очередь.
 */
export async function runOutboundRedialTick(now: Date = new Date()): Promise<OutboundRedialTickStatus> {
  const settings = await loadOutboundRedialSettings();
  if (!settings.enabled) {
    // Рубильник выключили посреди серий: звонить станция больше не будет, задачи агентов не должны это обещать.
    // Пустая очередь (обычный случай при ВЫКЛ): один лёгкий запрос по индексу status.
    await closePendingWithTask({}, "switched_off", now);
    return "disabled";
  }

  await closePendingWithTask({ createdAt: { lt: new Date(now.getTime() - AUTO_CONNECT_MAX_AGE_MS) } }, "stale", now);
  await settleOutcomes(settings, now);

  for (const [key, until] of dialGuard) if (until <= now.getTime()) dialGuard.delete(key);
  for (const [key, hold] of robotHold) if (hold.until <= now.getTime()) robotHold.delete(key);
  const candidates = await prisma.outboundRedial.findMany({
    where: {
      status: "pending",
      nextAttemptAt: { lte: now },
      OR: [{ lastAttemptAt: null }, { settledAt: { not: null } }],
      ...(dialGuard.size > 0 ? { clientId: { notIn: [...dialGuard.keys()] } } : {}),
    },
    orderBy: { nextAttemptAt: "asc" },
    take: CANDIDATES_PER_TICK,
  });
  if (candidates.length === 0) return "idle";

  const { workStart, workEnd } = settings;
  const companyCal = redialCalendar(settings);
  for (const row of candidates) {
    const closedBy = await closeReasonBeforeDial(row);
    if (closedBy) {
      await closeRow(row.id, closedBy.status, closedBy.reason);
      // Поговорили, клиент сам вышел на связь, карточка удалена или работа по ней закрыта: обещание снимается.
      await closeRedialPromises(row.clientId, now);
      return "closed";
    }
    // Предел наборов по серии уже выбран (в том числе строки, заведённые при прежних пределах): больше не звоним.
    if (row.attempts + row.agentNoPickups >= REDIAL_MAX_DIALS) {
      await closeRow(row.id, "gave_up", "whatsapp_exhausted");
      await leaveAgentTask(row.clientId, redialTaskText({ kind: "whatsapp", why: "exhausted" }, now), now);
      return "closed";
    }
    // Вне часов, общий выходной или праздник компании: на утро ближайшего рабочего дня (второе ревью 17.12, п.1).
    if (!isRedialWorkingTime(now, workStart, workEnd, companyCal)) {
      await postpone(row, alignToRedialWindow(now, workStart, workEnd, companyCal), now);
      continue;
    }
    // Клиента уже ведёт очередь пропущенных (он звонил нам сам): её звонок первый, этот подождёт (находка 5).
    if (await missedRedialPendingFor(row.clientId, row.phone)) {
      await postpone(row, alignToRedialWindow(new Date(now.getTime() + OUTBOUND_REDIAL_CROSS_QUEUE_RETRY_MS), workStart, workEnd, companyCal), now);
      continue;
    }
    if (redialDailyLimitReached(await redialCallsToday(row.clientId, now), settings.dailyMax)) {
      // Клиенту сегодня уже звонили сколько можно: на завтра не переносим, дальше человек.
      await closeRow(row.id, "gave_up", "daily_limit");
      await leaveAgentTask(row.clientId, redialTaskText({ kind: "whatsapp", why: "exhausted" }, now), now);
      return "closed";
    }
    const agent = await resolveRedialAgent(row.clientId, row.agentId);
    if (!agent) {
      await closeRow(row.id, "gave_up", "no_agent");
      await leaveAgentTask(row.clientId, "Автодозвон не нашёл, кому звонить: позвоните клиенту сами или напишите в WhatsApp", now);
      return "closed";
    }
    // Личный выходной агента: станция позвонила бы ему в выходной. Ждём его рабочего дня.
    const agentCal = redialCalendar(settings, agent.weeklyDaysOff);
    if (!isRedialWorkingTime(now, workStart, workEnd, agentCal)) {
      await postpone(row, alignToRedialWindow(now, workStart, workEnd, agentCal), now);
      continue;
    }
    const held = robotHold.get(agent.id);
    if (hasLiveCall(agent.id) || (held && held.until > now.getTime())) {
      await postpone(row, new Date(now.getTime() + OUTBOUND_REDIAL_BUSY_RETRY_MS), now);
      continue;
    }
    const gate = settings.clientFirst ? await clientFirstInputs(agent) : null;
    const orderInput = {
      clientFirstEnabled: settings.clientFirst,
      agentBusy: false,
      ...(gate ?? { agentReachable: false, connectRoute: "missing" as const, promptsReady: false, robotReady: false }),
    };
    const order = chooseRedialOrder(orderInput);
    const skip = settings.clientFirst && order === "agent_first" ? clientFirstSkipReason(orderInput) : null;
    const result = await dialRow(row, agent, order, now, settings, skip);
    if (result === "postponed") continue;
    return result;
  }
  return "postponed";
}

/** Что нужно для «сначала клиент» прямо сейчас (робот, путь станции, куда звонить агенту). Сбой — «не готово». */
async function clientFirstInputs(agent: RedialAgent): Promise<{ agentReachable: boolean; connectRoute: "present" | "missing" | "unknown"; promptsReady: boolean; robotReady: boolean }> {
  try {
    const mod = await import("./outboundRedialClientFirst.js");
    return await mod.clientFirstReadiness(agent);
  } catch (err) {
    console.warn(`[автодозвон] готовность «сначала клиент» не проверена: ${describeError(err)}`);
    return { agentReachable: false, connectRoute: "unknown", promptsReady: false, robotReady: false };
  }
}

async function dialRow(
  row: Row,
  agent: RedialAgent,
  order: "client_first" | "agent_first" | "wait",
  now: Date,
  settings: OutboundRedialSettings,
  /** Почему не «сначала клиент» при включённом рубильнике: одна строка в журнал процесса. */
  clientFirstSkip: string | null = null
): Promise<OutboundRedialTickStatus | "postponed"> {
  if (order === "wait" || !beginOrigination(agent.id)) {
    await postpone(row, new Date(now.getTime() + OUTBOUND_REDIAL_BUSY_RETRY_MS), now);
    return "postponed";
  }
  try {
    const client = await prisma.client.findFirst({ where: { id: row.clientId, deletedAt: null }, select: { id: true, shortId: true, fullName: true, phone: true, whatsappPhone: true, extraPhones: true } });
    if (!client) {
      await closeRow(row.id, "skipped", "client_deleted");
      return "closed";
    }
    if (!cardHasPhone(client, row.phone)) {
      await closeRow(row.id, "skipped", "phone_changed");
      await leaveAgentTask(client.id, "Автодозвон отменён. Номер изменился, проверьте карточку перед звонком.", now);
      return "closed";
    }
    // Замок на случай сбоя базы ПОСЛЕ набора: пока запись не обновлена, этого клиента второй раз не набираем.
    dialGuard.set(row.clientId, now.getTime() + OUTBOUND_REDIAL_OUTCOME_WAIT_MS);

    // Попытка записывается ДО набора (находка 9, 17.12): итог звонка (finishCall или робот) может прийти раньше,
    // чем вернётся набор, и запись после набора стёрла бы его. После набора пишем только то, что итог не трогает.
    // Захват атомарный (второе ревью 17.12, п.7): строка всё ещё живая и та же попытка, что мы прочли. Второй
    // процесс или повторный тик, успевший раньше, оставляет count = 0, и мы не набираем.
    const today = dushanbeDateString(now);
    const claimed = await prisma.outboundRedial.updateMany({
      where: { id: row.id, status: "pending", attempts: row.attempts, lastAttemptAt: row.lastAttemptAt },
      data: {
        attempts: row.attempts + 1,
        lastAttemptAt: now,
        lastOutcome: null,
        settledAt: null,
        mode: order,
        dayKey: today,
        dayCalls: row.dayKey === today ? row.dayCalls + 1 : 1,
        nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_OUTCOME_WAIT_MS),
      },
    });
    if (claimed.count === 0) {
      dialGuard.delete(row.clientId);
      return "postponed";
    }

    if (clientFirstSkip) console.log(clientFirstSkipLogLine(clientFirstSkip, client.shortId));
    let used: "client_first" | "agent_first" = order;
    let outcome: "connected" | "failed" | "not_dialable" = "failed";
    let interactionId: string | null = null;
    if (order === "client_first") {
      const mod = await import("./outboundRedialClientFirst.js");
      robotHold.set(agent.id, { until: now.getTime() + OUTBOUND_REDIAL_ROBOT_HOLD_MS, redialId: row.id });
      const started = await mod.startClientFirstCall({ redialId: row.id, client: { ...client, phone: row.phone }, agent });
      if (started.outcome === "started") {
        outcome = "connected";
        interactionId = started.interactionId;
      } else {
        // Робот не набрал (линия занята, запрет, сбой): запасной путь «сначала агент», попытка не потеряна.
        console.log(clientFirstSkipLogLine(`робот отказал до набора: ${started.reason}`, client.shortId));
        robotHold.delete(agent.id);
        used = "agent_first";
      }
    }
    if (used === "agent_first") {
      // «Нажмите один» (24.12.2026): только если рубильник касается агента и станция готова; иначе как раньше.
      const pressOne = await pressOneForRedial({ settings, agentId: agent.id, clientId: client.id });
      if (pressOne.skip) console.log(pressOneSkipLogLine(pressOne.skip, client.shortId));
      const dialed = await dialOperatorThenClient({
        operator: agent,
        phone: row.phone,
        client,
        topic: "клиент не ответил, перезваниваем",
        callerName: `Автодозвон: ${client.fullName}`,
        notePrefix: OUTBOUND_REDIAL_NOTE_PREFIX,
        redial: true,
        outboundRedialId: row.id,
        ...(pressOne.dial ? { pressOne: pressOne.dial } : {}),
      });
      outcome = dialed.outcome;
      interactionId = dialed.interactionId;
    }
    if (outcome === "not_dialable") {
      await closeRow(row.id, "gave_up", "whatsapp_foreign", { attempts: row.attempts, dayCalls: row.dayKey === today ? row.dayCalls : 0 });
      const card = await prisma.client.findUnique({ where: { id: row.clientId }, select: { phone: true } });
      await leaveAgentTask(row.clientId, redialTaskText({ kind: "whatsapp", why: notDialableWhy(card?.phone) }, now), now);
      dialGuard.delete(row.clientId);
      return "closed";
    }
    if (outcome === "failed") {
      // Станция не набрала: считаем попыткой (итог «не ответил»), иначе сбой станции крутил бы очередь бесконечно.
      await prisma.outboundRedial.updateMany({ where: { id: row.id, lastOutcome: null }, data: { lastOutcome: "no_answer", mode: used } });
      dialGuard.delete(row.clientId);
      return "failed";
    }
    // Итог уже мог лечь: здесь только ссылка на запись и способ набора, lastOutcome не трогаем.
    await prisma.outboundRedial.update({ where: { id: row.id }, data: { lastInteractionId: interactionId, mode: used } });
    dialGuard.delete(row.clientId);
    return "dialed";
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: сбой попытки: ${describeError(err)}`, { dedupKey: "outbound-redial-dial" });
    // Попытка записана до набора: строка ждёт итога и в кандидаты не попадёт, повторного набора каждую минуту не
    // будет; итог не придёт, и через 15 минут она закроется «итог не виден» с задачей агенту. Не записана: набора
    // не было. В обоих случаях замок в памяти больше не нужен.
    dialGuard.delete(row.clientId);
    return "failed";
  } finally {
    endOrigination(agent.id);
  }
}

/** Только для тестов: сбросить замки в памяти процесса. */
export function resetOutboundRedialMemory(): void {
  dialGuard.clear();
  robotHold.clear();
}
