import { prisma } from "../../db.js";
import { MUST_REACH_TEXT_PREFIX } from "../mustReachTask.js";
import { contactAfterCall, reopenMustReachAfterRobot } from "../mustReach.js";
import { upsertAutoTask } from "../autoTasks.js";
import { clientOptedOutOfCalls } from "../robotCallPolicy.js";
import { logTimeline } from "../timeline.js";
import { INCOMING_CALL_NOTE_PREFIX } from "../noContact.js";
import { ROBOT_CONNECT_NOTE_PREFIX } from "./outboundRedialPlan.js";
import { detectRobotAnswer } from "./robotAnswered.js";

/**
 * ЗВОНОК, ГДЕ ГОВОРИЛ РОБОТ, — НЕ РАЗГОВОР (24.12.2026). Зовётся конвейером записи, как только расшифровка легла в базу
 * (callRecordings.transcribeAndEnrich). Платный разбор, подсказки карточки и автолид идут дальше как обычно (ревью #648):
 * здесь только отметка `Interaction.answeredByRobot` и `callAttempt` вместо TALKED — по ним читатели (KPI, «был контакт»,
 * закрытие «Дозвониться», автодозвон) перестают считать звонок разговором.
 *
 * ЧЕЙ РОБОТ — ПО ФАКТАМ СТАНЦИИ, НЕ ПО МЕТКАМ РАСШИФРОВКИ (ревью #648, п.2: «Агент:»/«Клиент:» ставит модель и путает):
 *  - «сначала клиент» (робот CRM соединил клиента с агентом): агент сам нажимал «1», его автоответчик этого не умеет —
 *    робот клиента;
 *  - «нажмите один»: агент подтвердил звонок кнопкой (agentConfirmed) — робот клиента, на какой бы телефон его ни набрали;
 *  - «сначала агент», плечо агента — внутренний номер: секретаря там нет — робот клиента;
 *  - «сначала агент» на мобильный агента или факта нет: сторону не узнать — "unknown".
 *
 * ЧТО ДАЛЬШЕ:
 *  - робот клиента (голосовая почта) — недозвон: попытка NO_ANSWER, итог NO_ANSWER; серия автодозвона по этому звонку
 *    закрыта (robot_voicemail), а не возвращена в очередь (ревью #648, 2-й круг: ошибка детектора не должна кончаться
 *    повторным звонком робота клиенту) — задача «Дозвониться» снова у агента;
 *  - сторона неизвестна — не недозвон клиента (итога нет, попытка «до клиента не дошло») и не повод снова набрать тем же
 *    путём: серия автодозвона закрыта, задача «Дозвониться» снова у агента — «перезвоните сами».
 *
 * ЧЕЛОВЕК ГЛАВНЕЕ (п.1): итог звонка, записанный агентом, — на самом звонке или отдельной записью после него — значит
 * разговор был: отметку не ставим, а поставленную снимает dismissRobotMarkAfterHumanOutcome.
 * Идемпотентно: условие записи — callAttempt ещё TALKED и отметки нет.
 */
export type RobotSide = "client" | "unknown";

export const ROBOT_TASK_TEXT: Record<RobotSide, string> = {
  client: `${MUST_REACH_TEXT_PREFIX}: ответил автоответчик клиента, разговора не было. Перезвоните`,
  unknown: `${MUST_REACH_TEXT_PREFIX}: трубку взял автоответчик (ваш на мобильном или клиента), разговора не было. Перезвоните сами`,
};

/** Итог, который записал разбор «ответил робот»: по нему его можно снять, не трогая итоги людей и ИИ. */
/** Задача «перезвоните», если «Дозвониться» открыть нельзя (ревью #648, 3-й круг): автодозвон закрыт, клиент не теряется. */
export const ROBOT_CALLBACK_TEXT: Record<RobotSide, string> = {
  client: "Перезвоните клиенту: ответил его автоответчик, разговора не было",
  unknown: "Перезвоните клиенту сами: трубку взял автоответчик (ваш на мобильном или клиента), разговора не было",
};

export const ROBOT_OUTCOME_SOURCE = "ROBOT_ANSWERED";

/** Сколько назад смотреть, снимая отметку после итога агента: тот же рабочий разговор, а не прошлая неделя. */
const DISMISS_WINDOW_MS = 24 * 60 * 60 * 1000;

function sideFromStation(call: { notes: string; agentLeg: string | null; agentConfirmed: boolean | null }): RobotSide {
  // «Нажмите один» (redialPressOne.ts): агент сам нажал 1, автоответчик этого не умеет — робот на стороне клиента.
  if (call.agentConfirmed === true) return "client";
  if (call.notes.startsWith(ROBOT_CONNECT_NOTE_PREFIX)) return "client";
  if (call.agentLeg === "extension") return "client";
  return "unknown";
}

/** Агент записал итог разговора (не «не ответил») — на этом звонке или после него. */
async function humanOutcomeSince(clientId: string, callId: string, since: Date): Promise<boolean> {
  const count = await prisma.interaction.count({
    where: {
      clientId,
      type: "CALL",
      archiveReview: false,
      outcomeSource: "HUMAN",
      AND: [{ outcome: { not: null } }, { outcome: { not: "NO_ANSWER" } }],
      OR: [{ id: callId }, { createdAt: { gte: since } }],
    },
  });
  return count > 0;
}

export async function settleRobotAnsweredCall(interactionId: string, now: Date = new Date()): Promise<RobotSide | null> {
  const call = await prisma.interaction.findUnique({
    where: { id: interactionId },
    select: { id: true, clientId: true, agentId: true, type: true, callAttempt: true, outcome: true, outcomeSource: true,
      transcript: true, answeredByRobot: true, createdAt: true, notes: true, agentLeg: true, agentConfirmed: true, archiveReview: true, recordingDurationSec: true },
  });
  if (!call || call.type !== "CALL" || call.archiveReview || call.callAttempt !== "TALKED" || call.answeredByRobot) return null;
  if (call.outcome && call.outcomeSource === "HUMAN") return null;
  // Входящий: робот на НАШЕЙ стороне (переадресация на мобильный агента) — свой путь учёта (IncomingCall), пока не трогаем.
  if (call.notes.startsWith(INCOMING_CALL_NOTE_PREFIX)) return null;
  if (!detectRobotAnswer(call.transcript, { durationSec: call.recordingDurationSec })) return null;
  if (await humanOutcomeSince(call.clientId, call.id, call.createdAt)) return null;
  const side = sideFromStation(call);
  const marked = await prisma.interaction.updateMany({
    where: { id: call.id, callAttempt: "TALKED", answeredByRobot: null, OR: [{ outcome: null }, { outcomeSource: { not: "HUMAN" } }] },
    data: side === "client"
      ? { answeredByRobot: side, callAttempt: "NO_ANSWER", outcome: "NO_ANSWER", outcomeSource: ROBOT_OUTCOME_SOURCE }
      // Не недозвон клиента: итога нет, а ИИ-итог по такому звонку не пишется (lib/aiCallOutcome.ts).
      : { answeredByRobot: side, callAttempt: "AGENT_NO_PICKUP", outcome: null, outcomeSource: ROBOT_OUTCOME_SOURCE },
  });
  if (!marked.count) return null;
  // Автодозвон по этому звонку дальше не идёт при любой стороне (ревью #648, 2-й круг): ошибка детектора не должна
  // кончаться роботом, который снова звонит клиенту, с которым уже поговорили. Перезванивает человек — задача ниже.
  const reason = side === "client" ? "robot_voicemail" : "robot_unknown";
  await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "done", lastOutcome: "answered" },
    data: { lastOutcome: reason, closedReason: reason } });
  await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "pending" },
    data: { status: "gave_up", lastOutcome: reason, closedReason: reason, settledAt: now } });
  const text = ROBOT_TASK_TEXT[side];
  const reopened = await reopenMustReachAfterRobot(call.clientId, call.id, call.createdAt, text, now);
  if (!reopened && !(await robotCallbackTask(call, side, now))) {
    // Ни «Дозвониться», ни «перезвоните» ставить нельзя (исключения ниже) — хотя бы запись в истории, чтобы агент видел,
    // что разговора не было.
    await logTimeline({ clientId: call.clientId, actor: { kind: "system", source: "robot-answered", subjectAgentId: call.agentId },
      type: "SYSTEM", notes: text });
  }
  return side;
}

/**
 * «Дозвониться» открыть нельзя (её нет) — задача агенту «перезвоните» общим механизмом автозадач (lib/autoTasks.ts,
 * вид no_answer_retry: одна на клиента, повтор только продлевает, гасится разговором). Не ставится, если клиент просил не
 * звонить, в Корзине, у другого агента, задача ждёт решения руководителя, после звонка уже был контакт или у клиента
 * есть другая живая задача.
 */
async function robotCallbackTask(call: { id: string; clientId: string; agentId: string | null; createdAt: Date }, side: RobotSide,
  now: Date): Promise<boolean> {
  const client = await prisma.client.findUnique({ where: { id: call.clientId }, select: { deletedAt: true, assignedAgentId: true } });
  if (!client || client.deletedAt || !client.assignedAgentId) return false;
  if (call.agentId && call.agentId !== client.assignedAgentId) return false;
  if (await prisma.mustReachDuty.count({ where: { clientId: call.clientId, status: "proposed" } })) return false;
  if (await contactAfterCall(call.clientId, call.id, call.createdAt)) return false;
  const liveTask = await prisma.interaction.count({ where: { clientId: call.clientId, nextAction: { not: null }, completedAt: null,
    taskCancelledAt: null,
    // NOT по колонке с NULL в Prisma отбрасывает и NULL — поэтому явное «или».
    OR: [{ autoTaskKind: null }, { autoTaskKind: { not: "no_answer_retry" } }] } });
  if (liveTask > 0) return false;
  if (await clientOptedOutOfCalls(call.clientId).catch(() => true)) return false;
  const text = ROBOT_CALLBACK_TEXT[side];
  const created = await upsertAutoTask({ clientId: call.clientId, kind: "no_answer_retry", nextAction: text, nextActionDate: now, notes: text,
    actor: { kind: "system", source: "robot-answered", subjectAgentId: client.assignedAgentId } });
  return !!created.interactionId;
}

/**
 * Агент записал итог разговора (форма «Как прошёл звонок» или ручная запись звонка): разговор был. Запись итога на звонок
 * не ссылается, поэтому он относится к ПОСЛЕДНЕМУ звонку станции по клиенту за сутки до итога (ревью #648, 2-й круг: раньше
 * снимались отметки всех звонков за сутки, в том числе вчерашней голосовой почты). Отметка робота снимается только у него:
 * попытка снова «поговорили», итог робота убран. Повторная расшифровка отметку не вернёт: settleRobotAnsweredCall видит
 * итог агента после звонка.
 */
export async function dismissRobotMarkAfterHumanOutcome(clientId: string, now: Date = new Date()): Promise<number> {
  const since = new Date(now.getTime() - DISMISS_WINDOW_MS);
  const last = await prisma.interaction.findFirst({
    where: { clientId, type: "CALL", archiveReview: false, callAttempt: { not: null }, createdAt: { gte: since, lte: now } },
    orderBy: { createdAt: "desc" },
    select: { id: true, outcomeSource: true, answeredByRobot: true },
  });
  const marked = last && last.answeredByRobot && ["client", "unknown", "agent"].includes(last.answeredByRobot) ? [last] : [];
  for (const row of marked) {
    await prisma.interaction.updateMany({
      where: { id: row.id, answeredByRobot: { in: ["client", "unknown", "agent"] } },
      data: {
        answeredByRobot: null,
        callAttempt: "TALKED",
        ...(row.outcomeSource === ROBOT_OUTCOME_SOURCE ? { outcome: null, outcomeSource: "HUMAN" } : {}),
      },
    });
  }
  return marked.length;
}
