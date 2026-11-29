import { prisma } from "../../db.js";
import { splitAudioForTranscription } from "../../ai/audioChunks.js";
import { transcribeAudioResult } from "../../ai/transcribe.js";
import { describeError } from "../describeError.js";
import { dushanbeStartOfToday } from "../dushanbeTime.js";
import { scrubMentionedPhones } from "./callPhoneMasking.js";
import { loadCallRecording } from "./recordingCopy.js";
import {
  loadTranscriptSegments,
  parseTimestampedTranscript,
  pieceOffsets,
  saveTranscriptSegments,
  type TranscriptSegment,
} from "./transcriptSegments.js";

/** Тот же предел куска, что у основной расшифровки (callRecordings.ts, TRANSCRIBE_MAX_BYTES). */
const TRANSCRIBE_MAX_BYTES = 15 * 1024 * 1024;

export type SegmentsOutcome =
  | { ok: true; segments: TranscriptSegment[]; source: "cached" | "on_demand" }
  | { ok: false; reason: string; /** отказ по дневному пределу */ limit?: true };

/** Один расчёт на звонок за раз: два одинаковых вопроса подряд не платят за две расшифровки. */
const inFlight = new Map<string, Promise<SegmentsOutcome>>();

/**
 * ДНЕВНОЙ ПРЕДЕЛ ПЛАТНОЙ РАСШИФРОВКИ ПО ЗАПРОСУ (ревью PR #551). Каждый старый звонок без времени фраз — новый
 * платный запрос к поставщику; без предела один любопытный вопрос «найди во всех звонках» превращался в счёт.
 * Предел на сотрудника и общий на компанию, сутки по Душанбе; значения — Settings.callSegmentsDailyPerAgent /
 * callSegmentsDailyTotal (умолчания ниже). Считается каждая ПОПЫТКА (CallSegmentsRequest пишется до запроса):
 * отказ поставщика тоже стоит денег. Готовое время из кэша предел не тратит.
 */
export const CALL_SEGMENTS_DAILY_PER_AGENT_DEFAULT = 10;
export const CALL_SEGMENTS_DAILY_TOTAL_DEFAULT = 100;

function limitOr(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** Занять одну попытку из дневного предела. null — можно; строка — понятный отказ по-русски. */
async function reserveDailyBudget(interactionId: string, agentId: string, now: Date): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    // Два вопроса в одну секунду не должны оба пройти по последнему свободному месту.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('call-segments-daily-budget'))`;
    const settings = await tx.settings.findUnique({
      where: { id: "singleton" },
      select: { callSegmentsDailyPerAgent: true, callSegmentsDailyTotal: true },
    });
    const perAgent = limitOr(settings?.callSegmentsDailyPerAgent, CALL_SEGMENTS_DAILY_PER_AGENT_DEFAULT);
    const total = limitOr(settings?.callSegmentsDailyTotal, CALL_SEGMENTS_DAILY_TOTAL_DEFAULT);
    const since = dushanbeStartOfToday(now);
    const [mine, all] = await Promise.all([
      tx.callSegmentsRequest.count({ where: { agentId, createdAt: { gte: since } } }),
      tx.callSegmentsRequest.count({ where: { createdAt: { gte: since } } }),
    ]);
    if (all >= total) {
      return `На сегодня исчерпан общий предел разбора старых звонков по времени (${total} в день). Завтра можно снова; поднять предел может директор в Настройках.`;
    }
    if (mine >= perAgent) {
      return `На сегодня исчерпан ваш предел разбора старых звонков по времени (${perAgent} в день). Завтра можно снова; текст разговора могу показать и сейчас.`;
    }
    await tx.callSegmentsRequest.create({ data: { interactionId, agentId } });
    return null;
  });
}

export interface EnsureSegmentsOptions {
  /** Кто спрашивает — для дневного предела на сотрудника. */
  agentId: string;
  /** Вопрос отменён (человек ушёл, вышло время ответа) — платный запрос не начинаем и не продолжаем. */
  signal?: AbortSignal;
  now?: Date;
}

const ABORTED: SegmentsOutcome = { ok: false, reason: "Разбор по времени отменён: вопрос больше не ждёт ответа" };

/**
 * ВРЕМЯ ФРАЗ ДЛЯ СТАРОГО ЗВОНКА — ПО ЗАПРОСУ (29.11.2026). Звонки до отметок времени (и звонки, где модель
 * их не поставила) получают их здесь: звук (своя копия или АТС) → та же расшифровка с отметками → разбор →
 * кэш в CallTranscriptSegments (source = on_demand). Один платный запрос к поставщику на звонок, повтор
 * берёт кэш. Права здесь не проверяются — их проверяет инструмент Шабнам до вызова.
 */
export function ensureTranscriptSegments(interactionId: string, options: EnsureSegmentsOptions): Promise<SegmentsOutcome> {
  if (options.signal?.aborted) return Promise.resolve(ABORTED);
  const running = inFlight.get(interactionId);
  if (running) return running;
  const job = computeSegments(interactionId, options).finally(() => inFlight.delete(interactionId));
  inFlight.set(interactionId, job);
  return job;
}

async function computeSegments(interactionId: string, options: EnsureSegmentsOptions): Promise<SegmentsOutcome> {
  const { signal } = options;
  const cached = await loadTranscriptSegments(interactionId);
  if (cached?.length) return { ok: true, segments: cached, source: "cached" };

  const call = await prisma.interaction.findUnique({
    where: { id: interactionId },
    select: {
      id: true, createdAt: true, recordingUrl: true, recordingDurationSec: true,
      client: { select: { phone: true, whatsappPhone: true, extraPhones: true } },
      agent: { select: { fullName: true } },
    },
  });
  if (!call) return { ok: false, reason: "Звонок не найден" };
  if (!call.recordingUrl) return { ok: false, reason: "У этого звонка нет записи" };
  if (signal?.aborted) return ABORTED;
  const refused = await reserveDailyBudget(call.id, options.agentId, options.now ?? new Date());
  if (refused) return { ok: false, reason: refused, limit: true };

  let audio;
  try {
    audio = await loadCallRecording(call);
  } catch (err) {
    return { ok: false, reason: `Запись недоступна: ${describeError(err)}` };
  }
  const parts = splitAudioForTranscription(audio.buffer, audio.contentType, TRANSCRIBE_MAX_BYTES, call.recordingDurationSec ?? undefined);
  const list = parts.length ? parts : audio.buffer.length <= TRANSCRIBE_MAX_BYTES ? [audio.buffer] : [];
  if (!list.length) return { ok: false, reason: "Запись слишком большая для разбора по времени" };

  const offsets = pieceOffsets(list.map((p) => p.length), call.recordingDurationSec);
  const segments: TranscriptSegment[] = [];
  for (const [index, part] of list.entries()) {
    if (signal?.aborted) return ABORTED;
    const outcome = await transcribeAudioResult(part, `segments-${call.id}.${audio.ext}`, audio.contentType, {
      kind: "call",
      callerPhone: call.client?.phone || null,
      agentName: call.agent?.fullName || null,
      timestamps: true,
    });
    if (!outcome.text) {
      if (outcome.failed) return { ok: false, reason: "Сервис расшифровки сейчас не ответил, попробуйте позже" };
      continue;
    }
    const offset = offsets[index];
    if (offset === null) continue;
    segments.push(...parseTimestampedTranscript(outcome.text, offset, offsets[index + 1] ?? call.recordingDurationSec ?? undefined).segments);
  }
  if (!segments.length) return { ok: false, reason: "В записи не нашлось разборчивых фраз со временем" };

  const client = call.client ?? { phone: "", whatsappPhone: null, extraPhones: [] };
  const masked = segments
    .map((seg) => {
      try {
        return { ...seg, text: scrubMentionedPhones(seg.text, client).text };
      } catch {
        return { ...seg, text: "" };
      }
    })
    .filter((seg) => seg.text);
  await saveTranscriptSegments(call.id, masked, "on_demand");
  return { ok: true, segments: masked, source: "on_demand" };
}
