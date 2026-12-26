/**
 * ОДНА ФУНКЦИЯ: «МОЖЕТ ЛИ СОТРУДНИК ПОЛУЧАТЬ РЕАЛЬНЫХ КЛИЕНТОВ» (режим «Стажёр», 29.11.2026).
 *
 * Решение владельца: стажёру живые заявки не приходят вообще — ни очередь, ни лесенка, ни
 * звонки на линию, ни «клиент назвал агента», ни передача дел; его номер клиентам не дают.
 * Здесь три формы одного правила, чтобы каждое место назначения брало то, что ему удобно:
 *
 *  - `REAL_CLIENTS_AGENT_WHERE` — фрагмент where для выборки сотрудников (prisma.agent.find*);
 *  - `canReceiveRealClients(agent)` — когда строка сотрудника уже загружена;
 *  - `isTraineeAgent(id)` — когда есть только id (двери записи, сторожа).
 *
 * Список мест, где правило стоит, и сторож на новые — docs/trainee-mode-design-2026-11-29.md,
 * tests/trainee-assignment-watchdog.test.ts. Сеть на пропущенное место — дверь записи в db.ts
 * (lib/trainee/trainingScope.ts): реальный клиент стажёру не запишется ни одним путём.
 */
import { prisma } from "../../db.js";
import { openTx } from "../transactionScope.js";

/** Сотрудник может получать реальных клиентов только если он не стажёр. */
export const REAL_CLIENTS_AGENT_WHERE = { isTrainee: false } as const;

export function canReceiveRealClients(agent: { isActive?: boolean | null; isTrainee?: boolean | null } | null | undefined): boolean {
  if (!agent) return false;
  if (agent.isActive === false) return false;
  return agent.isTrainee !== true;
}

export async function isTraineeAgent(agentId: string | null | undefined): Promise<boolean> {
  if (!agentId) return false;
  const row = await openTx(prisma).agent.findUnique({ where: { id: agentId }, select: { isTrainee: true } });
  return row?.isTrainee === true;
}

export { TRAINEE_REAL_CLIENT_REFUSAL, TraineeRealClientError } from "./errors.js";

/** Стажёр — только агент по продажам (заведение, назначение стажёром). Один текст на REST, Шабнам и заведение. */
export const TRAINEE_ROLE_ERROR = "Стажёром может быть только агент по продажам";
/** Кто ставит и снимает «стажёр»: директор или администратор (решение владельца 29.11.2026). */
export const TRAINEE_ACTOR_ERROR = "Стажёров назначает и выпускает директор или администратор";

/** Текст отказа для ручной передачи: директор/РОП должен понять, почему нельзя. */
export const TRAINEE_ASSIGN_REFUSAL = "Это стажёр: реальных клиентов стажёру не передают. Сначала выпустите его в агенты.";
