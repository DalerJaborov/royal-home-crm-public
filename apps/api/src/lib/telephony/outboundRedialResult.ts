import { prisma } from "../../db.js";
import { normalizeRedialReason } from "./outboundRedialPlan.js";

/**
 * ИТОГ ЗВОНКА АВТОДОЗВОНА (17.12.2026). Звонок закончился: callTracker.finishCall (или итог робота) записывает
 * в строку очереди, чем кончилась попытка. Решает дальше тик (outboundRedial.ts): здесь только запись факта.
 * Отдельный файл без телефонии, чтобы callTracker не зависел от очереди (иначе круговой импорт).
 */
/**
 * answered: поговорили (звонок «сначала агент»). no_answer: клиент не ответил. agent_no_pickup: агент не снял, до
 * клиента не дошло. Только у «сначала клиент»: transferred — робот передал звонок агенту (взял ли агент, станция
 * роботу не говорит), client_waiting — клиент ответил роботу, но соединить не вышло: он ждёт звонка агента.
 */
/**
 * agent_unconfirmed (24.12.2026, redialPressOne.ts): агент снял (или его автоответчик), но не нажал 1 — клиенту не
 * звонили. Для очереди то же, что agent_no_pickup (повтор, попытка клиента цела), но своим словом в задаче агенту.
 * unseen: звонок с подтверждением закрыт сверкой (связь со станцией прерывалась) — нажал ли агент 1, неизвестно.
 */
export type OutboundRedialOutcome = "answered" | "no_answer" | "agent_no_pickup" | "agent_unconfirmed" | "unseen" | "transferred" | "client_waiting";

export function outcomeFromCallAttempt(callAttempt: string): OutboundRedialOutcome {
  if (callAttempt === "TALKED") return "answered";
  // Отмена агентом (CANCELLED): телефон клиента уже звонил, это звонок клиенту и в предел он входит.
  if (callAttempt === "NO_ANSWER" || callAttempt === "CANCELLED") return "no_answer";
  // «Агент не снял трубку»: до клиента вызов не дошёл, попытка клиента не потрачена.
  return "agent_no_pickup";
}

export async function recordOutboundRedialOutcome(input: {
  redialId: string;
  outcome: OutboundRedialOutcome;
  dialStatus?: string | null;
}): Promise<void> {
  await prisma.outboundRedial.updateMany({
    where: { id: input.redialId, status: "pending" },
    data: {
      lastOutcome: input.outcome,
      settledAt: null,
      ...(input.outcome === "no_answer" ? { reason: normalizeRedialReason(input.dialStatus) } : {}),
    },
  });
}
