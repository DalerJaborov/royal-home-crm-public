import { prisma } from "../db.js";
import type { EmbedReport } from "../ai/embeddings.js";

/**
 * ОТКАЗЫ GOOGLE ПО ОТДЕЛЬНЫМ ЗАПИСЯМ (30.11.2026, ревью эмбеддингов, п. 4).
 *
 * Было: запись, которую Google отверг (HTTP 400), ничем не помечалась; пока она «самая новая без вектора», каждую минуту
 * она снова шла первой в пачке из 20, роняла всю пачку и писала строку в журнал ошибок — остальные 19 не индексировались никогда.
 *
 * Стало: (1) отказавшая пачка делится пополам, пока не найдётся одна плохая запись (embedResilient); (2) плохая запись
 * получает строку EmbeddingFailure и не берётся снова 1 ч → 4 ч → 24 ч → 72 ч → 30 дней; (3) изменили источник
 * (updatedAt новее записи об отказе) — пробуем сразу; (4) «Google недоступен» (ключ, 429, 5xx, сеть) записей НЕ портит:
 * пачка просто ждёт следующей минуты.
 */
export const EMBEDDING_RETRY_HOURS = [1, 4, 24, 72] as const;
export const EMBEDDING_GIVE_UP_DAYS = 30;
/** Через сколько дней записи об отказах забываются (удалённые источники не копят мусор). */
export const EMBEDDING_FAILURE_KEEP_DAYS = 120;

export type EmbeddingFailureKind = "property" | "knowledge" | "client_profile" | "conversation" | "call" | "property_photo";

/** Задержка перед следующей попыткой после `attempts`-й неудачи подряд (1 — первая). */
export function embeddingRetryDelayMs(attempts: number): number {
  const hours = EMBEDDING_RETRY_HOURS[attempts - 1];
  return hours !== undefined ? hours * 3_600_000 : EMBEDDING_GIVE_UP_DAYS * 86_400_000;
}

/** Записать отказ по каждой записи: счётчик попыток растёт, следующая попытка отодвигается. */
export async function recordEmbeddingFailures(
  kind: EmbeddingFailureKind,
  model: string,
  refIds: readonly string[],
  error: string,
  now: Date = new Date()
): Promise<void> {
  if (refIds.length === 0) return;
  const previous = await prisma.embeddingFailure.findMany({ where: { kind, model, refId: { in: [...refIds] } }, select: { refId: true, attempts: true } });
  const attemptsBefore = new Map(previous.map((row) => [row.refId, row.attempts]));
  const lastError = error.slice(0, 500);
  await Promise.all(
    refIds.map((refId) => {
      const attempts = (attemptsBefore.get(refId) ?? 0) + 1;
      const retryAfter = new Date(now.getTime() + embeddingRetryDelayMs(attempts));
      return prisma.embeddingFailure.upsert({
        where: { kind_refId_model: { kind, refId, model } },
        create: { kind, refId, model, attempts, retryAfter, lastError, updatedAt: now },
        update: { attempts, retryAfter, lastError, updatedAt: now },
      });
    })
  );
}

/** Запись получила вектор — прошлые отказы забыты. */
export async function clearEmbeddingFailures(kind: EmbeddingFailureKind, model: string, refIds: readonly string[]): Promise<void> {
  if (refIds.length === 0) return;
  await prisma.embeddingFailure.deleteMany({ where: { kind, model, refId: { in: [...refIds] } } });
}

/** Старые записи об отказах — вон (источник давно удалён или перестал падать). */
export async function pruneEmbeddingFailures(now: Date = new Date()): Promise<number> {
  const res = await prisma.embeddingFailure.deleteMany({ where: { updatedAt: { lt: new Date(now.getTime() - EMBEDDING_FAILURE_KEEP_DAYS * 86_400_000) } } });
  return res.count;
}

export interface ResilientEmbedResult {
  /** Вектор по месту записи; null — не получен (отвергнута или не дошли руки). */
  vectors: (number[] | null)[];
  /** Номера записей, которые Google отверг сам по себе (одиночный вызов отказал по содержимому). */
  rejected: number[];
  /** Google/ключ/сеть недоступны: записи не виноваты, пробуем в следующую минуту. */
  transient: boolean;
  error?: string;
}

/**
 * Векторы пачки с поиском плохой записи: отказ по содержимому — делим пополам, пока не найдём виновника; недоступность
 * Google — сразу стоп (не жжём вызовы). Число вызовов ограничено 2·N+2: на 20 записях с одной плохой — около десяти.
 * `run(индексы, отчёт)` возвращает векторы для записей с этими номерами (по порядку) и заполняет отчёт.
 */
export async function embedResilient(
  count: number,
  run: (indices: number[], report: EmbedReport) => Promise<(number[] | null)[]>
): Promise<ResilientEmbedResult> {
  const vectors: (number[] | null)[] = Array.from({ length: count }, () => null);
  const rejected: number[] = [];
  let transient = false;
  let error: string | undefined;
  let calls = 0;
  const maxCalls = count * 2 + 2;
  const stack: number[][] = count > 0 ? [Array.from({ length: count }, (_, i) => i)] : [];
  while (stack.length > 0 && !transient && calls < maxCalls) {
    const part = stack.pop() as number[];
    calls++;
    const report: EmbedReport = { state: "ok" };
    const out = await run(part, report);
    if (report.state === "transient") {
      transient = true;
      error = report.error;
      break;
    }
    if (report.state === "rejected") {
      if (part.length === 1) {
        rejected.push(part[0]);
        error = report.error;
        continue;
      }
      const mid = Math.ceil(part.length / 2);
      // Вторая половина кладётся первой, чтобы разбор шёл слева направо.
      stack.push(part.slice(mid), part.slice(0, mid));
      continue;
    }
    part.forEach((index, j) => {
      const vector = out[j];
      if (vector && vector.length > 0) vectors[index] = vector;
      else rejected.push(index);
    });
  }
  return { vectors, rejected, transient, error };
}
