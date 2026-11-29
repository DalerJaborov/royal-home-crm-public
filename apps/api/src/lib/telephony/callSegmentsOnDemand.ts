import { prisma } from "../../db.js";
import { splitAudioForTranscription } from "../../ai/audioChunks.js";
import { transcribeAudioResult } from "../../ai/transcribe.js";
import { describeError } from "../describeError.js";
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
  | { ok: false; reason: string };

/** Один расчёт на звонок за раз: два одинаковых вопроса подряд не платят за две расшифровки. */
const inFlight = new Map<string, Promise<SegmentsOutcome>>();

/**
 * ВРЕМЯ ФРАЗ ДЛЯ СТАРОГО ЗВОНКА — ПО ЗАПРОСУ (29.11.2026). Звонки до отметок времени (и звонки, где модель
 * их не поставила) получают их здесь: звук (своя копия или АТС) → та же расшифровка с отметками → разбор →
 * кэш в CallTranscriptSegments (source = on_demand). Один платный запрос к поставщику на звонок, повтор
 * берёт кэш. Права здесь не проверяются — их проверяет инструмент Шабнам до вызова.
 */
export function ensureTranscriptSegments(interactionId: string): Promise<SegmentsOutcome> {
  const running = inFlight.get(interactionId);
  if (running) return running;
  const job = computeSegments(interactionId).finally(() => inFlight.delete(interactionId));
  inFlight.set(interactionId, job);
  return job;
}

async function computeSegments(interactionId: string): Promise<SegmentsOutcome> {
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
