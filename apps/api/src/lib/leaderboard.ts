import { prisma } from "../db.js";
import { dushanbeStartOfToday } from "./dushanbeTime.js";
import { RATED_ROLES } from "@royal-home/shared";

/**
 * Лидерборд недели для «Пульса компании» (план §6, фаза 4, п.7).
 *
 * НЕ ПОВТОРЯЕТ /hall-of-fame — источник тот же (`KpiDailyScore`, «источник истины
 * для Agent.kpi», schema.prisma:504), но срез другой: скользящие 7 дней вместо
 * календарного месяца. «Доска почёта»/TOP AGENTS уже показывают итог месяца —
 * здесь нужна подсказка «кто в ударе прямо сейчас», а не тот же самый месяц ещё
 * раз (план §5: «не плодить дубли», «одно число — одно место»).
 */

const WEEK_DAYS = 7;
const LEADERBOARD_LIMIT = 5;

export interface LeaderboardEntry {
  place: number;
  id: string;
  fullName: string;
  avatarUrl: string | null;
  score: number;
}

export async function loadWeeklyLeaderboard(now: Date = new Date()): Promise<LeaderboardEntry[]> {
  const start = new Date(dushanbeStartOfToday(now).getTime() - (WEEK_DAYS - 1) * 24 * 60 * 60 * 1000);

  // СРЕДНЕЕ, А НЕ СУММА (30.11.2026). KpiDailyScore.score — это уже счёт 0–100 на
  // конец дня (скользящее окно журнала), а не «баллы за день». Сумма за 7 дней
  // мерила не результат, а число строк: агент со 100 три дня (новичок, после
  // заморозки) получал 300 и шёл ниже агента с 60 семь дней (420), а на пульте
  // висели числа вроде 700, которых в Royal Score не бывает. Среднее держит ту же
  // шкалу 0–100, что кабинет и TOP AGENTS.
  const rows = await prisma.kpiDailyScore.groupBy({
    by: ["agentId"],
    where: { date: { gte: start } },
    _avg: { score: true },
  });
  if (rows.length === 0) return [];

  const agents = await prisma.agent.findMany({
    where: { id: { in: rows.map((r) => r.agentId) }, role: { in: [...RATED_ROLES] }, isActive: true },
    select: { id: true, fullName: true, avatarUrl: true },
  });
  const byId = new Map(agents.map((a) => [a.id, a]));

  return rows
    .map((r) => ({ id: r.agentId, score: Math.round(r._avg.score ?? 0), agent: byId.get(r.agentId) }))
    .filter((r): r is { id: string; score: number; agent: { id: string; fullName: string; avatarUrl: string | null } } =>
      !!r.agent && r.score > 0
    )
    // Второй ключ — имя, третий — id (30.11.2026): без штрафов почти у всех среднее
    // 100, и при одном ключе пятёрка недели менялась от запроса к запросу.
    .sort((a, b) => b.score - a.score || a.agent.fullName.localeCompare(b.agent.fullName, "ru") || a.id.localeCompare(b.id))
    .slice(0, LEADERBOARD_LIMIT)
    .map((r, i) => ({ place: i + 1, id: r.id, fullName: r.agent.fullName, avatarUrl: r.agent.avatarUrl, score: r.score }));
}
