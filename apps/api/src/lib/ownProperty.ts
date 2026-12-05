import type { Prisma } from "../generated/prisma/client.js";

/**
 * «СВОЙ ОБЪЕКТ» СОТРУДНИКА (06.12.2026): он его ведёт (assignedAgentId) или принял (intakeAgentId).
 * Одно условие на оба поиска помощницы и порядок карточек в Telegram.
 */
export function ownPropertyWhere(agentId: string): Prisma.PropertyWhereInput {
  return { OR: [{ assignedAgentId: agentId }, { intakeAgentId: agentId }] };
}
