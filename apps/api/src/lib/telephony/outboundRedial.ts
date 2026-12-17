import { prisma } from "../../db.js";
import { closeAutoTasks } from "../autoTasks.js";
import { describeError } from "../describeError.js";
import { dushanbeDateString, dushanbeNextOccurrence, isWithinDushanbeWindow } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { phoneTail } from "../clientPhones.js";
import { loadAriCredentials, listEndpoints, agentDeviceOnline } from "./ariClient.js";
import { beginOrigination, endOrigination, hasLiveCall } from "./callTracker.js";
import { AUTO_CONNECT_MAX_AGE_MS, dialOperatorThenClient } from "./callbackConnect.js";
import {
  chooseRedialOrder,
  normalizeRedialReason,
  OUTBOUND_REDIAL_NOTE_PREFIX,
  planRedialStep,
  redialDailyLimitReached,
  redialTaskText,
  type RedialStep,
} from "./outboundRedialPlan.js";
import {
  closeRow,
  leaveAgentTask,
  loadOutboundRedialSettings,
  resolveRedialAgent,
  type OutboundRedialSettings,
  type RedialAgent,
  type Row,
} from "./outboundRedialQueue.js";

/**
 * АВТОДОЗВОН АГЕНТА (17.12.2026, владелец: «чтобы ни один клиент не ушёл без ответа»).
 *
 * Агент позвонил клиенту, клиент не ответил. Раньше агенту ставилась задача «Перезвонить — клиент не ответил
 * (попытка N из 3)», и перезванивал он сам. Теперь (рубильник Settings.outboundRedialEnabled, по умолчанию ВЫКЛ)
 * перезванивает станция по расписанию из outboundRedialPlan.ts, а агент видит «CRM перезвонит сама в ЧЧ:ММ».
 *
 * ОДИН ПУТЬ ЗВОНКА. «Сначала агент»: dialOperatorThenClient (тот же, что у автоперезвона пропущенным и кнопки
 * «Позвонить»), только звонит не дежурному, а агенту этого клиента: запись, расшифровка, исход и хронология те же.
 * «Сначала клиент» (рубильник outboundRedialClientFirst, ВЫКЛ): outboundRedialClientFirst.ts, робот набирает клиента
 * и соединяет с агентом. Агент не в сети или робот не готов: «сначала агент».
 *
 * ГРАНИЦЫ. Тик живёт в процессе api (карта живых звонков, callMemoryTicks.ts). Руководству ничего не шлёт
 * (решение 27.11). Звонок автодозвона не заводит цепочку «попытка N из 3» (call.redial) и не считается
 * недозвоном агента в тревоге «у сотрудника не звонит телефон».
 */

/** Агент занят или бронь не легла: возвращаемся через это время, попытку не тратим. */
export const OUTBOUND_REDIAL_BUSY_RETRY_MS = 2 * 60 * 1000;
/** Агент не снял трубку на автодозвоне: следующая проба через это время. */
export const OUTBOUND_REDIAL_AGENT_NO_PICKUP_RETRY_MS = 10 * 60 * 1000;
/** После стольких молчаний агента серию закрываем: звонить некому. */
export const OUTBOUND_REDIAL_AGENT_NO_PICKUP_GIVE_UP = 3;
/** Сколько ждём итог набранного звонка, прежде чем закрыть попытку «итог не виден». */
export const OUTBOUND_REDIAL_OUTCOME_WAIT_MS = 15 * 60 * 1000;
/** Сколько строк очереди разбираем за тик в поисках той, до которой можно дозвониться. */
const CANDIDATES_PER_TICK = 10;

const dialGuard = new Map<string, number>();

/** Обновить время в открытой задаче «CRM перезвонит сама в ЧЧ:ММ» после переноса. */
async function refreshAgentTask(clientId: string, step: RedialStep, now: Date): Promise<void> {
  await leaveAgentTask(clientId, redialTaskText(step, now), step.kind === "call" ? step.at : now);
}

async function settleRow(row: Row, settings: OutboundRedialSettings, now: Date): Promise<void> {
  const outcome = row.lastOutcome;
  const lastAt = row.lastAttemptAt ?? now;
  if (outcome === "answered") {
    await closeRow(row.id, "done", "answered");
    await closeAutoTasks(row.clientId, ["no_answer_retry"], now);
    return;
  }
  if (outcome === "agent_no_pickup") {
    const misses = row.agentNoPickups + 1;
    // Попытка клиента не потрачена: клиенту не звонили.
    const attempts = Math.max(0, row.attempts - 1);
    if (misses >= OUTBOUND_REDIAL_AGENT_NO_PICKUP_GIVE_UP) {
      await closeRow(row.id, "gave_up", "agent_unreachable", { attempts, agentNoPickups: misses });
      await leaveAgentTask(row.clientId, "Автодозвон не смог соединить вас с клиентом: позвоните ему сами или напишите в WhatsApp", now);
      return;
    }
    await prisma.outboundRedial.update({
      where: { id: row.id },
      data: { attempts, agentNoPickups: misses, settledAt: now, nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_AGENT_NO_PICKUP_RETRY_MS) },
    });
    return;
  }
  // no_answer
  const reason = normalizeRedialReason(row.reason);
  const step = planRedialStep({ reason, phone: row.phone, callsDone: row.attempts, from: lastAt, workStart: settings.workStart, workEnd: settings.workEnd });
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
  // Итога нет: звонок оборвался без следа. Не повторяем вслепую.
  const silent = await prisma.outboundRedial.findMany({
    where: { status: "pending", lastAttemptAt: { lt: new Date(now.getTime() - OUTBOUND_REDIAL_OUTCOME_WAIT_MS) }, lastOutcome: null },
    take: 20,
  });
  for (const row of silent) {
    await closeRow(row.id, "gave_up", "outcome_unseen");
    await leaveAgentTask(row.clientId, "Автодозвон набрал клиента, итог не виден: проверьте историю и свяжитесь с клиентом сами", now);
  }
}

/** Сколько автодозвонов этому клиенту уже набрано сегодня (по Душанбе), во всех сериях. */
async function callsToday(clientId: string, now: Date): Promise<number> {
  const rows = await prisma.outboundRedial.findMany({ where: { clientId, dayKey: dushanbeDateString(now) }, select: { dayCalls: true } });
  return rows.reduce((sum, r) => sum + r.dayCalls, 0);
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
  // Клиент сам позвонил (ответили мы или нет): ответили, значит поговорили; не ответили, значит его подхватывает
  // автоперезвон пропущенным. В обоих случаях второй звонок поверх был бы конфликтом.
  const tail = phoneTail(row.phone);
  const incoming = await prisma.incomingCall.findMany({
    where: { phone: { endsWith: tail }, startedAt: { gte: row.createdAt } },
    select: { answered: true },
    take: 5,
  });
  if (incoming.length > 0) return { status: "done", reason: incoming.some((c) => c.answered) ? "client_called_back" : "client_called_missed" };
  // Агент сам закрыл или отменил задачу «перезвонить»: человек уже занимается клиентом.
  const handled = await prisma.interaction.count({
    where: { clientId: row.clientId, autoTaskKind: "no_answer_retry", OR: [{ completedAt: { gte: row.createdAt } }, { taskCancelledAt: { gte: row.createdAt } }] },
  });
  if (handled > 0) return { status: "done", reason: "agent_handled" };
  const talked = await prisma.interaction.count({
    where: { clientId: row.clientId, type: "CALL", callAttempt: "TALKED", archiveReview: false, createdAt: { gte: row.createdAt } },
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
  if (!settings.enabled) return "disabled";

  await prisma.outboundRedial.updateMany({
    where: { status: "pending", createdAt: { lt: new Date(now.getTime() - AUTO_CONNECT_MAX_AGE_MS) } },
    data: { status: "skipped", closedReason: "stale" },
  });
  await settleOutcomes(settings, now);

  for (const [key, until] of dialGuard) if (until <= now.getTime()) dialGuard.delete(key);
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

  let onlineCache: AgentOnlineProbe | null = null;
  for (const row of candidates) {
    const closedBy = await closeReasonBeforeDial(row);
    if (closedBy) {
      await closeRow(row.id, closedBy.status, closedBy.reason);
      if (closedBy.status === "done") await closeAutoTasks(row.clientId, ["no_answer_retry"], now);
      return "closed";
    }
    if (!isWithinDushanbeWindow(settings.workStart, settings.workEnd, now)) {
      await prisma.outboundRedial.update({ where: { id: row.id }, data: { nextAttemptAt: dushanbeNextOccurrence(settings.workStart, now) } });
      continue;
    }
    if (redialDailyLimitReached(await callsToday(row.clientId, now), settings.dailyMax)) {
      // Сегодня хватит: клиенту не нужно десять звонков за день. Завтра утром.
      const tomorrow = dushanbeNextOccurrence(settings.workStart, new Date(now.getTime() + 12 * 60 * 60 * 1000));
      await prisma.outboundRedial.update({ where: { id: row.id }, data: { nextAttemptAt: tomorrow } });
      continue;
    }
    const agent = await resolveRedialAgent(row.clientId, row.agentId);
    if (!agent) {
      await closeRow(row.id, "gave_up", "no_agent");
      await leaveAgentTask(row.clientId, "Автодозвон не нашёл, кому звонить: позвоните клиенту сами или напишите в WhatsApp", now);
      return "closed";
    }
    if (hasLiveCall(agent.id)) {
      await prisma.outboundRedial.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_BUSY_RETRY_MS) } });
      continue;
    }
    onlineCache ??= makeOnlineProbe();
    const order = chooseRedialOrder({
      clientFirstEnabled: settings.clientFirst,
      agentBusy: false,
      agentOnline: settings.clientFirst ? await onlineCache(agent.sipExtension) : false,
      robotReady: settings.clientFirst ? await robotReady() : false,
    });
    const result = await dialRow(row, agent, order, settings, now);
    if (result === "postponed") continue;
    return result;
  }
  return "postponed";
}

type AgentOnlineProbe = (extension: string) => Promise<boolean>;

/** SIP-трубка агента зарегистрирована на станции. Один запрос к станции на тик. */
function makeOnlineProbe(): AgentOnlineProbe {
  let endpoints: Awaited<ReturnType<typeof listEndpoints>> | null | undefined;
  return async (extension) => {
    if (endpoints === undefined) {
      try {
        const creds = await loadAriCredentials();
        endpoints = creds ? await listEndpoints(creds) : null;
      } catch {
        endpoints = null;
      }
    }
    return endpoints ? agentDeviceOnline(endpoints, extension) : false;
  };
}

async function robotReady(): Promise<boolean> {
  try {
    const mod = await import("./outboundRedialClientFirst.js");
    return await mod.clientFirstRobotReady();
  } catch {
    return false;
  }
}

async function dialRow(
  row: Row,
  agent: RedialAgent,
  order: "client_first" | "agent_first" | "wait",
  settings: OutboundRedialSettings,
  now: Date
): Promise<OutboundRedialTickStatus | "postponed"> {
  if (order === "wait") {
    await prisma.outboundRedial.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_BUSY_RETRY_MS) } });
    return "postponed";
  }
  if (!beginOrigination(agent.id)) {
    await prisma.outboundRedial.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_BUSY_RETRY_MS) } });
    return "postponed";
  }
  let dialPlaced = false;
  try {
    const client = await prisma.client.findFirst({ where: { id: row.clientId, deletedAt: null }, select: { id: true, shortId: true, fullName: true } });
    if (!client) {
      await closeRow(row.id, "skipped", "client_deleted");
      return "closed";
    }
    // Замок на случай сбоя базы ПОСЛЕ набора: пока запись не обновлена, этого клиента второй раз не набираем.
    dialGuard.set(row.clientId, now.getTime() + OUTBOUND_REDIAL_OUTCOME_WAIT_MS);

    let used: "client_first" | "agent_first" = order;
    let outcome: "connected" | "failed" | "not_dialable" = "failed";
    let interactionId: string | null = null;
    if (order === "client_first") {
      const mod = await import("./outboundRedialClientFirst.js");
      const started = await mod.startClientFirstCall({ redialId: row.id, client: { ...client, phone: row.phone }, agent });
      if (started.outcome === "started") {
        outcome = "connected";
        interactionId = started.interactionId;
      } else {
        // Робот не набрал (линия занята, запрет, сбой): запасной путь «сначала агент», попытка не потеряна.
        used = "agent_first";
      }
    }
    if (used === "agent_first") {
      const dialed = await dialOperatorThenClient({
        operator: agent,
        phone: row.phone,
        client,
        topic: "клиент не ответил, перезваниваем",
        callerName: `Автодозвон: ${client.fullName}`,
        notePrefix: OUTBOUND_REDIAL_NOTE_PREFIX,
        redial: true,
        outboundRedialId: row.id,
      });
      outcome = dialed.outcome;
      interactionId = dialed.interactionId;
    }
    if (outcome === "not_dialable") {
      await closeRow(row.id, "gave_up", "whatsapp_foreign");
      await leaveAgentTask(row.clientId, redialTaskText({ kind: "whatsapp", why: "foreign" }, now), now);
      dialGuard.delete(row.clientId);
      return "closed";
    }
    const today = dushanbeDateString(now);
    const base = {
      attempts: row.attempts + 1,
      lastAttemptAt: now,
      mode: used,
      dayKey: today,
      dayCalls: row.dayKey === today ? row.dayCalls + 1 : 1,
    };
    if (outcome === "failed") {
      // Станция не набрала: считаем попыткой, иначе сбой станции крутил бы очередь бесконечно.
      await prisma.outboundRedial.update({ where: { id: row.id }, data: { ...base, lastOutcome: "no_answer", settledAt: null } });
      dialGuard.delete(row.clientId);
      return "failed";
    }
    dialPlaced = true;
    await prisma.outboundRedial.update({
      where: { id: row.id },
      data: { ...base, lastOutcome: null, settledAt: null, lastInteractionId: interactionId, nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_OUTCOME_WAIT_MS) },
    });
    dialGuard.delete(row.clientId);
    return "dialed";
  } catch (err) {
    void logSystemError("telephony", `Автодозвон агента: сбой попытки: ${describeError(err)}`, { dedupKey: "outbound-redial-dial" });
    if (dialPlaced) {
      // Звонок ушёл, а запись не легла: сдвигаем срок, чтобы не набирать каждую минуту. Не вышло и это: замок в памяти.
      await prisma.outboundRedial
        .update({ where: { id: row.id }, data: { attempts: { increment: 1 }, lastAttemptAt: now, nextAttemptAt: new Date(now.getTime() + OUTBOUND_REDIAL_OUTCOME_WAIT_MS) } })
        .then(() => dialGuard.delete(row.clientId))
        .catch(() => {});
    } else {
      dialGuard.delete(row.clientId);
    }
    return "failed";
  } finally {
    endOrigination(agent.id);
  }
}

/** Только для тестов: сбросить замки в памяти процесса. */
export function resetOutboundRedialMemory(): void {
  dialGuard.clear();
}

/** Сколько автодозвонов набрано за 7 дней: строка «включено, N» в реестре функций. */
export async function countOutboundRedialDialed(days = 7, now: Date = new Date()): Promise<number> {
  return prisma.outboundRedial.count({ where: { lastAttemptAt: { gte: new Date(now.getTime() - days * 24 * 60 * 60 * 1000) } } });
}
