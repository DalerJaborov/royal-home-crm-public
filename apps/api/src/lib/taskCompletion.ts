import { prisma, type TxClient } from "../db.js";
import type { Interaction, Prisma } from "../generated/prisma/client.js";
import { closeMeetingReminderPushes } from "./meetingReminders.js";
import { closeStaleNextActions } from "./nextActionAutoClose.js";
import { afterMustReachClosed, markMustReachClosedByTask } from "./mustReach.js";
import { MUST_REACH_TASK_KIND } from "./mustReachTask.js";
import { loadEventPoints, recordScoreEvent, recordScoreEventInTransaction, type ActiveScoreEventKind } from "./scoreJournal.js";

/**
 * У показов, встреч и обычных задач разные события Royal Score — только за
 * закрытие ВОВРЕМЯ. Закрытие с опозданием раньше писало штраф (showing_missed,
 * meeting_overdue, task_overdue); автоматические штрафы сняты владельцем
 * 16.11.2026, и опоздание теперь не даёт ни плюса, ни минуса.
 */
function onTimeCompletionKind(type: string): ActiveScoreEventKind {
  if (type === "SHOWING") return "showing_done";
  if (type === "MEETING") return "meeting_done";
  return "task_on_time";
}

/** После фиксации задачи закрываем устаревшие напоминания и, для встречи/показа, подсказки. */
export function afterInteractionTaskCompleted(interaction: Interaction): void {
  if (interaction.type === "SHOWING" || interaction.type === "MEETING") {
    void closeStaleNextActions(interaction.clientId, interaction.id).catch((err) =>
      console.error("[interactions] закрытие старых подсказок:", err instanceof Error ? err.message : err)
    );
  }
  const taskOwnerId = interaction.subjectAgentId ?? interaction.agentId;
  if (taskOwnerId) void closeMeetingReminderPushes(interaction.id, taskOwnerId).catch((err) =>
    console.error("[interactions] закрытие пушей по задаче:", err instanceof Error ? err.message : err)
  );
}

/** Общий переход CRM и помощника. Внешняя транзакция запускает напоминания после commit. */
export async function completeInteractionTask(
  interaction: Interaction,
  expected?: Prisma.InteractionWhereInput,
  tx?: TxClient,
) {
  const db = tx ?? prisma;
  const taskOwnerId = interaction.subjectAgentId ?? interaction.agentId;
  const now = new Date();
  const where: Prisma.InteractionWhereInput = {
    id: interaction.id, completedAt: null, taskCancelledAt: null,
    ...(interaction.type === "SHOWING" ? { declinedAt: null } : {}),
    ...(expected ? { AND: [expected] } : {}),
  };
  const complete = async (writer: TxClient) => {
    const claimed = await writer.interaction.updateMany({ where, data: { completedAt: now } });
    return claimed.count > 0;
  };
  // 25.12.2026 — как при закрытии по разговору, сначала блокируем обязанность.
  let reachClosed = false;
  const completeDuty = async (writer: TxClient) => {
    await writer.$queryRaw`SELECT id FROM "MustReachDuty" WHERE "interactionId" = ${interaction.id} FOR UPDATE`;
    await writer.$queryRaw`SELECT id FROM "Interaction" WHERE id = ${interaction.id} FOR UPDATE`;
    if (!(await writer.interaction.findFirst({ where, select: { id: true } }))) return false;
    reachClosed = await markMustReachClosedByTask(writer, interaction.id, taskOwnerId, now);
    const done = await complete(writer);
    if (reachClosed && !done) throw new Error("Не удалось завершить задачу дозвона");
    return done;
  };
  const isDuty = interaction.autoTaskKind === MUST_REACH_TASK_KIND;
  const changed = isDuty
    ? (tx ? await completeDuty(tx) : await prisma.$transaction(completeDuty))
    : await complete(db);
  if (reachClosed && !tx) void afterMustReachClosed(interaction.clientId, "personal_phone", now);

  const overdue = interaction.nextActionDate != null && interaction.nextActionDate < now;
  if (changed && taskOwnerId && !overdue) {
    const kind = onTimeCompletionKind(interaction.type);
    const points = await loadEventPoints(db);
    const event = {
      agentId: taskOwnerId,
      kind,
      delta: points[kind],
      reason: "Закрыто вовремя",
      sourceId: interaction.id,
    };
    if (tx) await recordScoreEventInTransaction(tx, event);
    else await recordScoreEvent(event);
  }
  if (changed && !tx) afterInteractionTaskCompleted(interaction);

  // Повторный REST-запрос получает исходное время закрытия.
  const row = (await db.interaction.findUnique({ where: { id: interaction.id } })) ??
    { ...interaction, completedAt: now };
  return { row, changed };
}
