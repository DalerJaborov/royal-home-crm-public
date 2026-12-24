/**
 * ПРОГРЕСС И ВЫПУСК СТАЖЁРА (режим «Стажёр», 29.11.2026). Наставника нет, выпуск решает директор.
 *
 *  - прогресс: уроки Академии (LessonProgress, разные номера), завершённые тренировки, средний балл,
 *    динамика (последние три против первых трёх);
 *  - готовность: условия директора (Settings.traineeConfig.graduation); их нет — «готов» всегда, и
 *    Шабнам просто раз в неделю предлагает выпуск;
 *  - выпуск и назначение стажёром — одна функция `setTraineeStatus`: флаг, дата, сброс кэша двери
 *    db.ts. Учебные клиенты остаются учебными, в реальных не превращаются.
 */
import { prisma } from "../../db.js";
import { logSystemAudit } from "../audit.js";
import { loadTraineeSettings, mutateTraineeConfig, type TraineeConfig } from "./config.js";
import { invalidateTrainingScopeCache } from "./trainingScope.js";
import { TRAINEE_ROLE_ERROR } from "./eligibility.js";

export interface TraineeProgress {
  agentId: string;
  fullName: string;
  since: Date | null;
  lessons: number;
  sessions: number;
  avgScore: number | null;
  trend: number | null;
}

export async function traineeProgress(agentId: string): Promise<TraineeProgress | null> {
  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { id: true, fullName: true, traineeSince: true } });
  if (!agent) return null;
  const [lessonRows, scored] = await Promise.all([
    prisma.lessonProgress.findMany({ where: { agentId }, select: { number: true }, distinct: ["number"] }),
    prisma.traineeSession.findMany({
      where: { agentId, status: { in: ["finished", "stopped"] }, score: { not: null }, turns: { gt: 0 } },
      orderBy: { startedAt: "asc" },
      select: { score: true },
      take: 500,
    }),
  ]);
  const scores = scored.map((s) => s.score as number);
  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const trend = scores.length >= 4 ? (avg(scores.slice(-3)) ?? 0) - (avg(scores.slice(0, 3)) ?? 0) : null;
  return {
    agentId,
    fullName: agent.fullName,
    since: agent.traineeSince,
    lessons: lessonRows.length,
    sessions: scores.length,
    avgScore: avg(scores),
    trend,
  };
}

export function graduationReady(p: TraineeProgress, g: TraineeConfig["graduation"]): boolean {
  if (g.minLessons !== null && p.lessons < g.minLessons) return false;
  if (g.minSessions !== null && p.sessions < g.minSessions) return false;
  if (g.minAvgScore !== null && (p.avgScore ?? 0) < g.minAvgScore) return false;
  return true;
}

/** «Готова: 4 урока, 7 тренировок, средний балл 78. Сделать полноценным агентом?» Женский/мужской род — по окончанию имени не гадаем: «Готов(а)». */
export function progressLine(p: TraineeProgress): string {
  const score = p.avgScore === null ? "баллов пока нет" : `средний балл ${p.avgScore}`;
  const trend = p.trend === null ? "" : p.trend > 0 ? `, растёт на ${p.trend}` : p.trend < 0 ? `, просел на ${Math.abs(p.trend)}` : "";
  return `${p.fullName}: ${p.lessons} уроков, ${p.sessions} тренировок, ${score}${trend}`;
}

export function conditionsLine(g: TraineeConfig["graduation"]): string {
  const parts = [
    g.minLessons !== null ? `уроков не меньше ${g.minLessons}` : null,
    g.minSessions !== null ? `тренировок не меньше ${g.minSessions}` : null,
    g.minAvgScore !== null ? `средний балл от ${g.minAvgScore}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "без условий: раз в неделю я просто предлагаю выпуск";
}

/** Сделать стажёром или выпустить. Одна дверь: флаг, дата, журнал, сброс кэша. */
export async function setTraineeStatus(agentId: string, trainee: boolean, actorId: string | null): Promise<{ ok: true; fullName: string; changed: boolean } | { ok: false; error: string }> {
  // Одна транзакция с блокировкой строки сотрудника: подсчёт живых клиентов и смена флага не разъезжаются,
  // а двое, нажавших одновременно, не перезапишут друг друга (ревью 29.11).
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${agentId} FOR UPDATE`;
    const agent = await tx.agent.findUnique({ where: { id: agentId }, select: { id: true, fullName: true, role: true, isActive: true, isTrainee: true } });
    if (!agent) return { ok: false as const, error: "Сотрудник не найден" };
    if (!agent.isActive) return { ok: false as const, error: `${agent.fullName} отключён` };
    if (trainee && agent.role !== "AGENT") return { ok: false as const, error: TRAINEE_ROLE_ERROR };
    if (agent.isTrainee === trainee) return { ok: true as const, fullName: agent.fullName, changed: false };
    if (trainee) {
      // Действующий агент со своими живыми клиентами стажёром не становится, пока их не передали: иначе клиенты
      // остались бы у человека, которому живых клиентов вести нельзя.
      const real = await tx.client.count({ where: { assignedAgentId: agentId, deletedAt: null, isTraining: false } });
      if (real > 0) return { ok: false as const, error: `У ${agent.fullName} ${real} живых клиентов. Сначала передайте их (передача дел в карточке сотрудника), потом делайте стажёром.` };
    } else {
      // Выпуск: задачи по учебным карточкам закрываются, чтобы не висели среди настоящих дел выпускника.
      await tx.interaction.updateMany({
        where: { client: { assignedAgentId: agentId, isTraining: true }, completedAt: null, taskCancelledAt: null, nextActionDate: { not: null } },
        data: { taskCancelledAt: new Date() },
      });
    }
    await tx.agent.update({ where: { id: agentId }, data: { isTrainee: trainee, traineeSince: trainee ? new Date() : null } });
    return { ok: true as const, fullName: agent.fullName, changed: true };
  });
  if (!result.ok || !result.changed) return result;
  invalidateTrainingScopeCache();
  logSystemAudit(trainee ? "AGENT_TRAINEE_ON" : "AGENT_TRAINEE_GRADUATED", "Agent", agentId, { by: actorId });
  if (trainee) {
    // Кэш двери в других процессах живёт до 5 секунд: если за это окно стажёру всё же лёг живой клиент, директор
    // узнает об этом из журнала, а не случайно.
    const late = await prisma.client.count({ where: { assignedAgentId: agentId, deletedAt: null, isTraining: false } });
    if (late > 0) {
      void prisma.errorLog
        .create({ data: { source: "trainee", message: `${result.fullName} стал стажёром, но за время перевода у него оказалось ${late} живых клиентов. Передайте их.` } })
        .catch(() => {});
    }
  }
  return result;
}

export async function updateGraduationConditions(patch: Partial<TraineeConfig["graduation"]>): Promise<TraineeConfig["graduation"]> {
  const next = await mutateTraineeConfig((c) => ({ ...c, graduation: { ...c.graduation, ...patch } }));
  return next.graduation;
}

/** Раз в неделю: кому из стажёров Шабнам предлагает выпуск директору. */
export async function weeklyGraduationOffers(now = new Date()): Promise<{ text: string | null; config: TraineeConfig }> {
  const { enabled, config } = await loadTraineeSettings();
  if (!enabled) return { text: null, config };
  if (config.lastDigestAt && now.getTime() - Date.parse(config.lastDigestAt) < 6.5 * 24 * 3600 * 1000) return { text: null, config };
  const trainees = await prisma.agent.findMany({ where: { isTrainee: true, isActive: true }, select: { id: true }, take: 50 });
  const ready: string[] = [];
  for (const t of trainees) {
    const p = await traineeProgress(t.id);
    if (p && graduationReady(p, config.graduation)) ready.push(`Готов(а) ${progressLine(p)}. Сделать полноценным агентом?`);
  }
  if (!ready.length) return { text: null, config };
  const text = [...ready, "Чтобы выпустить, скажите мне: «выпусти <имя>»."].join("\n");
  return { text, config };
}

export async function markDigestSent(_config: TraineeConfig, now = new Date()): Promise<void> {
  await mutateTraineeConfig((c) => ({ ...c, lastDigestAt: now.toISOString() }));
}
