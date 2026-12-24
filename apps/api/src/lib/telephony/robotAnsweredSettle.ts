import { prisma } from "../../db.js";
import { MUST_REACH_TEXT_PREFIX } from "../mustReachTask.js";
import { reopenMustReachAfterRobot } from "../mustReach.js";
import { logTimeline } from "../timeline.js";
import { INCOMING_CALL_NOTE_PREFIX } from "../noContact.js";
import { detectRobotAnswer, type RobotSide } from "./robotAnswered.js";

/**
 * ЗВОНОК, ГДЕ ГОВОРИЛ РОБОТ, — НЕ РАЗГОВОР (24.12.2026). Зовётся конвейером записи, как только расшифровка легла в базу
 * (callRecordings.transcribeAndEnrich), до платного разбора. Одна дверь: отметка `Interaction.answeredByRobot` и
 * `callAttempt` больше не TALKED — по ним все читатели (KPI, «был контакт», закрытие «Дозвониться», автодозвон) перестают
 * считать звонок разговором.
 *
 * - сторона агента (секретарь на мобильном агента): попытка = AGENT_NO_PICKUP, задача «Дозвониться» снова открыта со сроком
 *   сегодня и текстом «перезвоните сами»; автодозвон этому агенту по клиенту не возобновляется — снова попал бы на робота;
 * - сторона клиента (голосовая почта): попытка = NO_ANSWER, как недозвон;
 * - монолог робота (сторону не узнать): NO_ANSWER, задача снова открыта — перезванивает человек.
 *
 * Идемпотентно: условие записи — callAttempt ещё TALKED и отметки нет. Ручной итог агента (форма «Как прошёл звонок»)
 * главнее: звонок с итогом от человека не трогаем.
 */
export const ROBOT_TASK_TEXT: Record<RobotSide, string> = {
  agent: `${MUST_REACH_TEXT_PREFIX}: вместо вас ответил автоответчик, клиент поговорил с роботом. Перезвоните сами`,
  client: `${MUST_REACH_TEXT_PREFIX}: ответил автоответчик клиента, разговора не было. Перезвоните`,
  unknown: `${MUST_REACH_TEXT_PREFIX}: трубку взял автоответчик, разговора не было. Перезвоните сами`,
};

export async function settleRobotAnsweredCall(interactionId: string, now: Date = new Date()): Promise<RobotSide | null> {
  const call = await prisma.interaction.findUnique({
    where: { id: interactionId },
    select: { id: true, clientId: true, agentId: true, type: true, callAttempt: true, outcome: true, outcomeSource: true,
      transcript: true, answeredByRobot: true, createdAt: true, notes: true },
  });
  if (!call || call.type !== "CALL" || call.callAttempt !== "TALKED" || call.answeredByRobot) return null;
  if (call.outcome && call.outcomeSource === "HUMAN") return null;
  // Входящий: робот на НАШЕЙ стороне (переадресация на мобильный агента) — свой путь учёта (IncomingCall), пока не трогаем.
  if (call.notes.startsWith(INCOMING_CALL_NOTE_PREFIX)) return null;
  const found = detectRobotAnswer(call.transcript);
  if (!found) return null;
  const side = found.side;
  const marked = await prisma.interaction.updateMany({
    where: { id: call.id, callAttempt: "TALKED", answeredByRobot: null, NOT: { outcomeSource: "HUMAN", outcome: { not: null } } },
    data: { answeredByRobot: side, callAttempt: side === "agent" ? "AGENT_NO_PICKUP" : "NO_ANSWER", outcome: "NO_ANSWER", outcomeSource: "AI_AUTO" },
  });
  if (!marked.count) return null;
  // Автодозвон: итог этой попытки — не «поговорили». Серию не возобновляем (робот агента ответил бы снова).
  // Серия уже закрыта как «поговорили» — поправить итог. Ещё не разобрана тиком — закрыть самим: иначе тик набрал бы снова.
  // Голосовая почта клиента — обычный недозвон, серия идёт дальше по своим правилам.
  if (side === "client") {
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, lastOutcome: "answered" }, data: { lastOutcome: "no_answer" } });
  } else {
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "done", lastOutcome: "answered" },
      data: { lastOutcome: "agent_robot", closedReason: "agent_robot" } });
    await prisma.outboundRedial.updateMany({ where: { lastInteractionId: call.id, status: "pending" },
      data: { status: "gave_up", lastOutcome: "agent_robot", closedReason: "agent_robot", settledAt: now } });
  }
  const text = ROBOT_TASK_TEXT[side];
  const reopened = await reopenMustReachAfterRobot(call.clientId, call.createdAt, text, now);
  if (!reopened) {
    // Задачи «Дозвониться» нет — хотя бы запись в истории, чтобы агент видел, что разговора не было.
    await logTimeline({ clientId: call.clientId, actor: { kind: "system", source: "robot-answered", subjectAgentId: call.agentId },
      type: "SYSTEM", notes: text });
  }
  return side;
}
