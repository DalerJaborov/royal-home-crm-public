import { HANDOVER_ASSIGN_REASON } from "./leadReason.js";

/**
 * ПЕРЕДАННЫЙ КЛИЕНТ — НЕ НОВЫЙ (владелец 29.11.2026, director-control этап 5).
 *
 * «После передачи клиентов уволенного получателю НЕ должно быть таймера
 * „позвонить клиенту“ — это старый клиент. Таймер „принять/отклонить“ допустим,
 * после „принял“ — никаких таймеров звонка по этим клиентам».
 *
 * Передача дел (lib/agentHandover.ts) ставит `assignReason = "handover"` и
 * `assignedAt = acceptedAt = момент передачи`. Окно «первый звонок» и карусель
 * «не принял» это уже снимало (services/leads/firstCall.ts). Но тревоги, которые
 * считают от событий карточки, видели старые события уволенного как свежие:
 *  - «клиент написал — не ответили» (agentUnansweredAlarm) поднимала якорь до
 *    момента передачи и через два рабочих дня винила получателя в чужом молчании;
 *  - «спросил номер и пропал» (agentOffCrmAlarm) — по отметке, которую поставил
 *    вопрос прежнего агента;
 *  - «работа стоит» (clientWorkStalled / sellerWorkStalledAlarm) — пачкой по всему
 *    портфелю через три рабочих дня после передачи.
 *
 * Правило одно: по клиенту, пришедшему передачей дел, часы этих тревог не идут,
 * пока по карточке не случилось ничего НОВОГО после передачи (написал клиент,
 * получатель позвонил или написал сам). Как только случилось — обычные правила.
 * Повторная обычная передача меняет `assignReason`, и правило отключается само.
 */
export interface HandoverQuietInput {
  assignReason: string | null | undefined;
  assignedAt: Date | null | undefined;
}

export function isHandoverAssignment(c: HandoverQuietInput): c is { assignReason: string; assignedAt: Date } {
  return c.assignReason === HANDOVER_ASSIGN_REASON && c.assignedAt instanceof Date;
}

/** Событие было до передачи дел (или его нет) — оно не повод будить получателя. */
export function isBeforeHandover(c: HandoverQuietInput, at: Date | null | undefined): boolean {
  if (!isHandoverAssignment(c)) return false;
  return !at || at.getTime() <= c.assignedAt.getTime();
}

/** Переданный клиент «спит»: ни одного события после передачи. */
export function isHandoverDormant(c: HandoverQuietInput, ...events: (Date | null | undefined)[]): boolean {
  if (!isHandoverAssignment(c)) return false;
  return events.every((at) => isBeforeHandover(c, at));
}
