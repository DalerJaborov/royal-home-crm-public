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

/**
 * ОТМЕТКА ВРЕМЕНИ В ЛЮБОМ МЕСТЕ СТРОКИ (ревью PR #551). Модель пишет не только «[03:29] Агент: …», но и
 * «Агент: [03:29] …», «**[03:29]** Агент: …», «[3:29]», «[00:03:29]», «[03:29-03:47]». Отметка, оставшаяся в
 * тексте, ушла бы в карточку клиента, в разбор звонка и в перевод — поэтому снимаются ВСЕ отметки строки,
 * а время берётся у первой. Звёздочки разметки вокруг отметки снимаются вместе с ней.
 */
const STAMP_SOURCE =
  String.raw`\*{0,2}\[\s*(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*[-–—]\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*\]\*{0,2}`;
const STAMP_RE = new RegExp(STAMP_SOURCE, "u");
const STAMP_ALL_RE = new RegExp(STAMP_SOURCE, "gu");
const SPEAKER_RE = /^\s*\**\s*(Агент|Клиент|Говорящий(?:\s*\d)?)\s*\**\s*:\s*\**\s*/u;
/** Отметка дальше конца куска на столько секунд — выдумка модели, время у такой реплики не берём. */
const STAMP_OVERSHOOT_SEC = 30;

/** Секунды отметки или null, если это не время (секунды/минуты ≥ 60). */
function toSec(a: string, b: string, c?: string): number | null {
  if (c === undefined) return Number(b) < 60 ? Number(a) * 60 + Number(b) : null;
  return Number(b) < 60 && Number(c) < 60 ? Number(a) * 3600 + Number(b) * 60 + Number(c) : null;
}

/** Снять все отметки [ММ:СС] из текста (для проверок, которым время не нужно: «отказ модели» и т. п.). */
export function stripTranscriptStamps(text: string): string {
  return text
    .split(/\r?\n/u)
    .map((line) => line.replace(STAMP_ALL_RE, " ").replace(/[ \t]{2,}/gu, " ").trim())
    .join("\n")
    .trim();
}

/**
 * Разобрать текст с отметками. `offsetSec` — начало этого куска записи в целом разговоре (длинный
 * разговор расшифровывается кусками, у каждого куска время от СВОЕГО начала). Возвращает текст без
 * отметок и сегменты. Нет ни одной отметки — сегментов нет.
 *
 * ПРОДОЛЖЕНИЯ РЕПЛИК. Модель делит длинную реплику на части по 20 секунд, и часть без «Агент:»/«Клиент:»
 * в карточке выглядела бы отдельной репликой непонятно чьей. Если в тексте есть реплики с говорящим,
 * строка без говорящего приклеивается к предыдущей реплике (и в тексте, и говорящим в сегменте); текст
 * вообще без говорящих (модель не послушалась) остаётся построчно, как пришёл.
 */
export function parseTimestampedTranscript(
  text: string,
  offsetSec = 0,
  pieceEndSec?: number,
): { plain: string; segments: TranscriptSegment[] } {
  const lines = text.split(/\r?\n/u);
  const hasSpeakers = lines.some((line) => SPEAKER_RE.test(line.replace(STAMP_ALL_RE, " ")));
  const plain: string[] = [];
  const segments: TranscriptSegment[] = [];
  let lastSpeaker: string | null = null;
  const limit = pieceEndSec !== undefined ? pieceEndSec + STAMP_OVERSHOOT_SEC : Number.POSITIVE_INFINITY;
  for (const line of lines) {
    const m = STAMP_RE.exec(line);
    const rest = line.replace(STAMP_ALL_RE, " ").replace(/[ \t]{2,}/gu, " ").trim();
    const speakerMatch = SPEAKER_RE.exec(rest);
    const body = (speakerMatch ? rest.slice(speakerMatch[0].length) : rest).trim();
    const speaker = speakerMatch ? speakerMatch[1] : null;

    // Текст для карточки: реплика с говорящим — новой строкой (в прежнем виде «Агент: …»), продолжение —
    // к предыдущей реплике. Пустые строки и строки из одних отметок не пишем.
    if (body) {
      if (speaker) plain.push(`${speaker}: ${body}`);
      else if (hasSpeakers && plain.length) plain[plain.length - 1] = `${plain[plain.length - 1]} ${body}`;
      else plain.push(body);
    }
    if (speaker) lastSpeaker = speaker;

    const start = m ? toSec(m[1], m[2], m[3]) : null;
    if (start === null || offsetSec + start > limit) {
      // Строка без (годной) отметки — продолжение предыдущего сегмента.
      const last = segments.at(-1);
      if (last && body) last.text = `${last.text} ${body}`;
      continue;
    }
    if (!body) continue;
    const end = m && m[4] !== undefined ? toSec(m[4], m[5], m[6]) : null;
    segments.push({
      start: offsetSec + start,
      end: end !== null ? offsetSec + end : Number.NaN,
      speaker: speaker ?? (hasSpeakers ? lastSpeaker : null),
      text: body,
    });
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
