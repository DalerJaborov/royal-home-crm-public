import { prisma } from "../../db.js";
import { MUST_REACH_TEXT_PREFIX } from "../mustReachTask.js";
import { reopenMustReachAfterRobot } from "../mustReach.js";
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
 *  - «сначала агент», плечо агента — внутренний номер: секретаря там нет — робот клиента;
 *  - «сначала агент» на мобильный агента или факта нет: сторону не узнать — "unknown".
 *
 * ЧТО ДАЛЬШЕ:
 *  - робот клиента (голосовая почта) — обычный недозвон: попытка NO_ANSWER, итог NO_ANSWER, серия автодозвона идёт по своим
 *    правилам (п.3); задача «Дозвониться», закрытая этим звонком, снова открыта;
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
export const ROBOT_OUTCOME_SOURCE = "ROBOT_ANSWERED";

/** Сколько назад смотреть, снимая отметку после итога агента: тот же рабочий разговор, а не прошлая неделя. */
const DISMISS_WINDOW_MS = 24 * 60 * 60 * 1000;

function sideFromStation(call: { notes: string; agentLeg: string | null }): RobotSide {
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

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

export async function settleRobotAnsweredCall(interactionId: string, now: Date = new Date()): Promise<RobotSide | null> {
  const call = await prisma.interaction.findUnique({
    where: { id: interactionId },
    select: { id: true, clientId: true, agentId: true, type: true, callAttempt: true, outcome: true, outcomeSource: true,
      transcript: true, answeredByRobot: true, createdAt: true, notes: true, agentLeg: true, archiveReview: true },
  });
  if (!call || call.type !== "CALL" || call.archiveReview || call.callAttempt !== "TALKED" || call.answeredByRobot) return null;
  if (call.outcome && call.outcomeSource === "HUMAN") return null;
  // Входящий: робот на НАШЕЙ стороне (переадресация на мобильный агента) — свой путь учёта (IncomingCall), пока не трогаем.
  if (call.notes.startsWith(INCOMING_CALL_NOTE_PREFIX)) return null;
  if (!detectRobotAnswer(call.transcript)) return null;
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
  if (side === "client") {
    // Голосовая почта клиента — обычный недозвон: итог попытки «не ответил», серия разбирается тиком по своим правилам.
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "pending", lastOutcome: "answered" },
      data: { lastOutcome: "no_answer" } });
    // Уже закрытая этим звонком как «поговорили» — снова в очереди с тем же итогом. Есть другая живая серия — не трогаем.
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "done", lastOutcome: "answered" },
      data: { status: "pending", lastOutcome: "no_answer", closedReason: null, settledAt: null } })
      .catch((err) => { if (!isUniqueViolation(err)) throw err; });
  } else {
    // Сторона неизвестна: тот же набор попал бы на того же робота — серию закрываем, перезванивает человек.
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "done", lastOutcome: "answered" },
      data: { lastOutcome: "robot_unknown", closedReason: "robot_unknown" } });
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "pending" },
      data: { status: "gave_up", lastOutcome: "robot_unknown", closedReason: "robot_unknown", settledAt: now } });
  }
  const text = ROBOT_TASK_TEXT[side];
  const reopened = await reopenMustReachAfterRobot(call.clientId, call.id, call.createdAt, text, now);
  if (!reopened) {
    // Задачи «Дозвониться» нет (или её трогать нельзя) — хотя бы запись в истории, чтобы агент видел, что разговора не было.
    await logTimeline({ clientId: call.clientId, actor: { kind: "system", source: "robot-answered", subjectAgentId: call.agentId },
      type: "SYSTEM", notes: text });
  }
  return side;
}

/**
 * Агент записал итог разговора (форма «Как прошёл звонок» или ручная запись звонка): разговор был, отметка робота по
 * звонкам этого клиента за последние сутки ошибочна — снять (ревью #648, п.1). Попытка снова «поговорили», итог робота
 * убран. Повторная расшифровка отметку не вернёт: settleRobotAnsweredCall видит итог агента после звонка.
 */
export async function dismissRobotMarkAfterHumanOutcome(clientId: string, now: Date = new Date()): Promise<number> {
  const since = new Date(now.getTime() - DISMISS_WINDOW_MS);
  const marked = await prisma.interaction.findMany({
    where: { clientId, type: "CALL", archiveReview: false, answeredByRobot: { in: ["client", "unknown", "agent"] }, createdAt: { gte: since } },
    select: { id: true, outcomeSource: true },
  });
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
