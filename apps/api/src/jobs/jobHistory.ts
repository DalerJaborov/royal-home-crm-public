import { prisma } from "../db.js";
import type { BackgroundJobStatus } from "../generated/prisma/client.js";

/**
 * ЧЕМ КОНЧИЛОСЬ ЗАДАНИЕ (25.12.2026, аудит CRM часть 5, №7).
 *
 * `dedupeKey` не история: runner снимает его при любом конечном итоге (DONE, GIVEN_UP, SKIPPED), чтобы тот же повод
 * можно было поставить снова. Искать по нему закончившееся задание бесполезно: строка есть, ключа у неё уже нет.
 * Так читатели молча видели «задания не было»: сдавшаяся публикация не называлась сдавшейся, рассылка писала бы тем
 * же людям каждую неделю. По ключу спрашивают только «ждёт или идёт ли сейчас»; прошлое — здесь, по предмету задания.
 */
export interface JobTrace {
  status: BackgroundJobStatus;
  updatedAt: Date;
}

/** Последнее задание этого типа на каждый предмет: живое (ждёт, идёт) важнее закончившегося. */
export async function latestJobsBySubject(
  type: string,
  field: "propertyId" | "interactionId",
  ids: readonly string[],
): Promise<Map<string, JobTrace>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<JobTrace & { subject: string }>>`
    SELECT DISTINCT ON (j.subject) j.subject, j.status, j."updatedAt" FROM (
      SELECT payload ->> ${field}::text AS subject, status, "updatedAt" FROM "BackgroundJob" WHERE type = ${type}
    ) j
    WHERE j.subject = ANY(${[...ids]}::text[])
    ORDER BY j.subject, (j.status IN ('PENDING', 'RUNNING')) DESC, j."updatedAt" DESC`;
  return new Map(rows.map((r) => [r.subject, { status: r.status, updatedAt: r.updatedAt }]));
}
