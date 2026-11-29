import { prisma } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { describeError } from "../describeError.js";

/**
 * ВРЕМЯ ФРАЗ В РАСШИФРОВКЕ ЗВОНКА (владелец 29.11.2026): «когда спорный момент — она сама находит нужный
 * фрагмент в записи и присылает его».
 *
 * ОТКУДА ВРЕМЯ. Тот же поставщик и тот же запрос, что делает расшифровку (ai/transcribe.ts, Gemini):
 * при включённом рубильнике callTranscriptTimestampsEnabled модель ставит в начале каждой реплики
 * отметку [ММ:СС]. Отдельный запрос «только за временем» стоил бы второй платной расшифровки на каждый
 * звонок; отдельная локальная модель (Whisper) — тяжёлого процесса на сервере. Отметки снимаются здесь
 * ДО сохранения: Interaction.transcript остаётся прежнего вида (реплики «Агент:»/«Клиент:»), и разбор
 * звонка, маскировка номеров, перевод ничего не замечают. Время ложится в CallTranscriptSegments.
 *
 * ТОЧНОСТЬ — ОЦЕНКА, НЕ ФАКТ. Отметки ставит модель по звуку; на образце звонка по объекту №178
 * ожидаем попадание в пару секунд, но это проверяется живым прогоном (на ключе стенда, не прода).
 * Поэтому кусок записи режется с запасом: ~10 с до и ~5 с после (callClip.ts).
 *
 * Старые звонки без времени — расшифровка с отметками ПО ЗАПРОСУ (ensureTranscriptSegments в
 * callSegmentsOnDemand.ts), результат кэшируется той же строкой (source = on_demand).
 */

export interface TranscriptSegment {
  /** Секунды от начала записи. */
  start: number;
  end: number;
  speaker: string | null;
  text: string;
}

/** «[03:29]», «[3:29]», «[01:03:29]», «[03:29-03:47]» в начале строки. */
const STAMP_RE = /^\s*\[(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*[-–]\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?\]\s*/u;
const SPEAKER_RE = /^(Агент|Клиент|Говорящий)\s*:\s*/u;

function toSec(a: string, b: string, c?: string): number {
  return c === undefined ? Number(a) * 60 + Number(b) : Number(a) * 3600 + Number(b) * 60 + Number(c);
}

/**
 * Разобрать текст с отметками. `offsetSec` — начало этого куска записи в целом разговоре (длинный
 * разговор расшифровывается кусками, у каждого куска время от СВОЕГО начала). Возвращает текст без
 * отметок (строки без отметки — как есть) и сегменты. Нет ни одной отметки — сегментов нет.
 */
export function parseTimestampedTranscript(
  text: string,
  offsetSec = 0,
  pieceEndSec?: number,
): { plain: string; segments: TranscriptSegment[] } {
  const lines = text.split(/\r?\n/u);
  const plain: string[] = [];
  const segments: TranscriptSegment[] = [];
  for (const line of lines) {
    const m = STAMP_RE.exec(line);
    if (!m) {
      plain.push(line);
      // Продолжение реплики без своей отметки — к тексту предыдущего сегмента.
      const last = segments.at(-1);
      if (last && line.trim()) last.text = `${last.text} ${line.trim()}`;
      continue;
    }
    const rest = line.slice(m[0].length);
    plain.push(rest);
    const start = offsetSec + toSec(m[1], m[2], m[3]);
    const explicitEnd = m[4] !== undefined ? offsetSec + toSec(m[4], m[5], m[6]) : null;
    const speakerMatch = SPEAKER_RE.exec(rest);
    const body = (speakerMatch ? rest.slice(speakerMatch[0].length) : rest).trim();
    if (!body) continue;
    segments.push({ start, end: explicitEnd ?? Number.NaN, speaker: speakerMatch?.[1] ?? null, text: body });
  }
  // Конец сегмента без явного конца — начало следующего; у последнего — конец куска или +15 с.
  segments.sort((a, b) => a.start - b.start);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (Number.isNaN(seg.end) || seg.end < seg.start) {
      const next = segments[i + 1]?.start;
      seg.end = next !== undefined && next > seg.start ? next : (pieceEndSec !== undefined && pieceEndSec > seg.start ? pieceEndSec : seg.start + 15);
    }
    seg.start = Math.round(seg.start * 10) / 10;
    seg.end = Math.round(seg.end * 10) / 10;
  }
  return { plain: plain.join("\n").trim(), segments };
}

/**
 * Начало каждого куска разговора в секундах. Куски режутся по байтам (ai/audioChunks.ts), поэтому
 * доля длительности = доля байтов; при неизвестной длительности — null (времени у кусков не будет,
 * кроме первого).
 */
export function pieceOffsets(partBytes: readonly number[], durationSec: number | null | undefined): (number | null)[] {
  if (partBytes.length <= 1) return [0];
  const total = partBytes.reduce((a, b) => a + b, 0);
  if (!durationSec || durationSec <= 0 || total <= 0) return partBytes.map((_, i) => (i === 0 ? 0 : null));
  let acc = 0;
  return partBytes.map((bytes) => {
    const at = (acc / total) * durationSec;
    acc += bytes;
    return Math.round(at * 10) / 10;
  });
}

export function isSegmentList(value: unknown): value is TranscriptSegment[] {
  return (
    Array.isArray(value) &&
    value.every(
      (s) => s && typeof s === "object" && typeof (s as TranscriptSegment).start === "number" && typeof (s as TranscriptSegment).text === "string",
    )
  );
}

export async function saveTranscriptSegments(
  interactionId: string,
  segments: TranscriptSegment[],
  source: "ingest" | "on_demand",
): Promise<void> {
  if (segments.length === 0) return;
  const json = segments as unknown as Prisma.InputJsonValue;
  try {
    await prisma.callTranscriptSegments.upsert({
      where: { interactionId },
      create: { interactionId, segments: json, source },
      update: { segments: json, source },
    });
  } catch (err) {
    console.warn(`[время фраз] не записано у звонка ${interactionId}: ${describeError(err)}`);
  }
}

export async function loadTranscriptSegments(interactionId: string): Promise<TranscriptSegment[] | null> {
  const row = await prisma.callTranscriptSegments.findUnique({ where: { interactionId }, select: { segments: true } });
  return row && isSegmentList(row.segments) ? row.segments : null;
}

// ---------- Поиск фразы ----------

const normalize = (text: string) =>
  text.normalize("NFKC").toLowerCase().replaceAll("ё", "е").replace(/[«»"'.,!?;:()]/gu, " ").replace(/\s+/gu, " ").trim();

/**
 * Смысловые группы для бытовых вопросов о споре по объекту. Модель сама передаёт слова на нужном языке,
 * а этот словарь страхует самые частые темы: спросили «площадь» — ищем и «квадрат», и «метр».
 * Слова — начала основ (сравнение по началу слова), русские и таджикские.
 */
const TOPIC_WORDS: ReadonlyArray<{ keys: readonly string[]; words: readonly string[] }> = [
  { keys: ["площад", "квадрат", "метраж", "кв", "м2", "м²", "метр"], words: ["квадрат", "метр", "площад", "кв", "м2", "м²", "сотих"] },
  { keys: ["цен", "стоим", "нарх", "сколько стоит", "деньг", "сумм"], words: ["нарх", "цен", "доллар", "сомон", "ҳазор", "хазор", "тысяч", "миллион", "стоим", "пул"] },
  { keys: ["документ", "хуҷҷат", "хуччат", "техпаспорт", "кадастр"], words: ["документ", "хуҷҷат", "хуччат", "техпаспорт", "кадастр", "қоғаз", "когаз"] },
  { keys: ["этаж", "қабат", "кабат"], words: ["этаж", "қабат", "кабат"] },
  { keys: ["комнат", "хона"], words: ["комнат", "хона"] },
];

/** Слова поиска: сами фразы, их слова и смысловая группа. Числа — точным совпадением. */
export function searchTerms(phrases: readonly string[]): { words: string[]; numbers: string[] } {
  const words = new Set<string>();
  const numbers = new Set<string>();
  for (const raw of phrases) {
    const phrase = normalize(raw);
    if (!phrase) continue;
    for (const token of phrase.split(" ")) {
      const digits = token.replace(/[\s ]/gu, "");
      if (/^\d+$/u.test(digits)) numbers.add(digits);
      else if (token.length >= 3) words.add(token.length >= 6 ? token.slice(0, token.length - 2) : token);
    }
    for (const topic of TOPIC_WORDS) {
      if (topic.keys.some((key) => phrase.includes(key))) for (const w of topic.words) words.add(w);
    }
  }
  return { words: [...words], numbers: [...numbers] };
}

export interface FragmentMatch extends TranscriptSegment {
  score: number;
}

/** Лучшие сегменты по фразам: число совпало — сильнее слова. Пусто — честное «не нашла». */
export function findFragments(segments: readonly TranscriptSegment[], phrases: readonly string[], limit = 3): FragmentMatch[] {
  const { words, numbers } = searchTerms(phrases);
  if (!words.length && !numbers.length) return [];
  const scored: FragmentMatch[] = [];
  for (const seg of segments) {
    const text = normalize(seg.text);
    const tokens = text.split(" ");
    const joinedDigits = text.replace(/(\d)[\s ](?=\d{3}\b)/gu, "$1");
    let score = 0;
    for (const n of numbers) if (new RegExp(`(^|\\D)${n}(\\D|$)`, "u").test(joinedDigits)) score += 3;
    for (const w of words) if (tokens.some((t) => t.startsWith(w))) score += 1;
    if (score > 0) scored.push({ ...seg, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.start - b.start).slice(0, limit);
}
