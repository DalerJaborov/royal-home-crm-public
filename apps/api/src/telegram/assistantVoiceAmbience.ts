import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dushanbeWallClock } from "../lib/dushanbeTime.js";
import { runFfmpeg } from "../lib/ffmpeg.js";

/**
 * «ЖИЗНЬ ГОЛОСА» ШАБНАМ НА ТАДЖИКСКОМ — ОДНО МЕСТО (владелец 29.11.2026, рубильник shabnamAmbientVoiceEnabled, по умолчанию ВЫКЛ с 06.12.2026).
 *
 * Владелец по образцам: «не как в студии, а как человек в голосовом», темп между 1,06 и 1,15, телефонный срез частот
 * не нужен, всё перемешивать. Поэтому голосовое на таджикском собирается так:
 *  - темп 1,10 (было 1,06);
 *  - фон из готового банка (офис, дом, тихая улица, кафе только утром) на всю длину, примерно на 14 дБ тише речи,
 *    0,3 с фона до первого слова; иногда только комната без фона, иногда как раньше без обработки — по весам;
 *  - лёгкое эхо небольшой комнаты и мягкое сжатие громкости;
 *  - если ответ начинается с отдельного приветствия («Салом!»), его заменяет заранее записанное приветствие по времени
 *    Душанбе или нейтральное — случайно, без повтора подряд в одном чате. Готовые приветствия хранятся на диске
 *    (assistantVoice.ts), знаков на каждое сообщение не тратят.
 * Фоны лежат в apps/api/assets/voice-ambience (сгенерированы ElevenLabs sound-generation один раз 29.11.2026 и выровнены:
 * средний уровень −34 дБ, пики не выше −21 дБ — сторож в тесте assistant-voice-ambience).
 * Русский (владелец 29.11.2026, вечер; отдельный рубильник shabnamAmbientVoiceRuEnabled, по умолчанию ВЫКЛ с 06.12.2026): тот же фон и комната,
 * банк русских приветствий по времени суток, темп без изменений (1,0).
 */

export const AMBIENT_TAJIK_TEMPO = 1.1;
export type AmbientLanguage = "tg" | "ru";
/** Темп «живого» голоса по языку: таджикский ускорен (владелец: 1,06 медленно, 1,15 быстро), русский — как есть. */
export const AMBIENT_TEMPO: Record<AmbientLanguage, number> = { tg: AMBIENT_TAJIK_TEMPO, ru: 1 };
/** Прежний темп таджикского (рубильник ВЫКЛ). */
export const PLAIN_TAJIK_TEMPO = 1.06;
/** Средний уровень файлов фона (дБ) и потолок пиков — их держит сторож в тесте. */
export const AMBIENCE_MEAN_DB = -34;
export const AMBIENCE_PEAK_MAX_DB = -19;

export type DushanbeDayPart = "morning" | "day" | "evening" | "night";

/** Часть суток по Душанбе: утро 5–11, день 11–17, вечер 17–22, ночь 22–5. */
export function dushanbeDayPart(at: Date = new Date()): DushanbeDayPart {
  const hour = dushanbeWallClock(at).getUTCHours();
  if (hour >= 5 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "day";
  if (hour >= 17 && hour < 22) return "evening";
  return "night";
}

interface Weighted { id: string; weight: number; parts?: readonly DushanbeDayPart[] }

/**
 * Приветствия. Формы по времени суток — из разговорника (tajik-phrasebook, greetings-politeness.md: «Субҳ ба хайр»,
 * «Рӯз ба хайр», «Шом ба хайр»). Владелец 29.11.2026: «Шом ба хайр» — и вечером, и ночью; «Шаби хуш» — «спокойной
 * ночи», прощание, как приветствие не использовать; «Ҳа, чӣ хел?» (грубо) и «Ассалом, шунидам» — удалены.
 * Владелец 29.11.2026 (вечер): «Ассалому алейкум» убрать везде — «оно выдаёт нашего ИИ»; из разговорника добавлено
 * короткое «Салом!» (других проверенных коротких приветствий там нет: «Чи хел?» помечено «проверить носителем»).
 */
export const VOICE_GREETINGS: readonly (Weighted & { text: string })[] = [
  { id: "salom", text: "Салом!", weight: 1 },
  { id: "assalom", text: "Ассалом!", weight: 1 },
  { id: "salom-salom", text: "[laughs] Салом-салом!", weight: 1 },
  { id: "subh", text: "Субҳ ба хайр,", weight: 2, parts: ["morning"] },
  { id: "ruz", text: "Рӯз ба хайр,", weight: 2, parts: ["day"] },
  { id: "shom", text: "Шом ба хайр,", weight: 2, parts: ["evening", "night"] },
];

export const VOICE_GREETINGS_TG = VOICE_GREETINGS;

/**
 * Русские приветствия — список владельца 29.11.2026 (вечер), по времени суток и нейтральные. Без «Конечно!» и
 * прочего, что звучит как ИИ.
 */
export const VOICE_GREETINGS_RU: readonly (Weighted & { text: string })[] = [
  { id: "ru-privet", text: "Привет!", weight: 1 },
  { id: "ru-zdravstvuyte", text: "Здравствуйте!", weight: 1 },
  { id: "ru-slushayu", text: "Слушаю!", weight: 1 },
  { id: "ru-o-privet", text: "О, привет!", weight: 1 },
  { id: "ru-privetiki", text: "Приветики!", weight: 1 },
  { id: "ru-dobroe-utro", text: "Доброе утро!", weight: 2, parts: ["morning"] },
  { id: "ru-utro-dobroe", text: "Утро доброе!", weight: 2, parts: ["morning"] },
  { id: "ru-s-dobrym-utrom", text: "С добрым утром!", weight: 2, parts: ["morning"] },
  { id: "ru-utrechka", text: "Утречка!", weight: 1, parts: ["morning"] },
  { id: "ru-privet-dobroe", text: "Привет, доброе!", weight: 1, parts: ["morning"] },
  { id: "ru-dobryy-den", text: "Добрый день!", weight: 2, parts: ["day"] },
  { id: "ru-dobryy-vecher", text: "Добрый вечер!", weight: 2, parts: ["evening"] },
  { id: "ru-vecher-dobryy", text: "Вечер добрый!", weight: 2, parts: ["evening"] },
  { id: "ru-privetik", text: "Приветик!", weight: 1, parts: ["evening"] },
  { id: "ru-dobroy-nochi", text: "Доброй ночи!", weight: 2, parts: ["night"] },
  { id: "ru-ne-spitsya", text: "Не спится?", weight: 1, parts: ["night"] },
  { id: "ru-nochnaya-smena", text: "Привет, ночная смена!", weight: 1, parts: ["night"] },
];
export function voiceGreetings(language: AmbientLanguage): readonly (Weighted & { text: string })[] {
  return language === "ru" ? VOICE_GREETINGS_RU : VOICE_GREETINGS_TG;
}

/** Фоны: файл (или нет), обработка. «plain» — как раньше: только темп, без эха, сжатия и фона. */
export const VOICE_BACKGROUNDS: readonly (Weighted & { file: string | null; processed: boolean; gainDb?: number })[] = [
  { id: "office", file: "office.mp3", processed: true, weight: 3 },
  { id: "home", file: "home.mp3", processed: true, weight: 2 },
  { id: "street", file: "street.mp3", processed: true, weight: 2 },
  // Владелец 29.11.2026: кафе «чуть-чуть ниже» — на 2,5 дБ тише остальных.
  { id: "cafe", file: "cafe.mp3", processed: true, weight: 2, parts: ["morning"], gainDb: -2.5 },
  { id: "room", file: null, processed: true, weight: 1 },
  { id: "plain", file: null, processed: false, weight: 1 },
];

/**
 * Случайный выбор по весам среди подходящих по времени суток; прошлый выбор в этом чате не повторяется, если есть другой.
 * `random` — для тестов (0 ≤ r < 1).
 */
export function pickWeighted<T extends Weighted>(items: readonly T[], part: DushanbeDayPart, lastId: string | undefined, random: () => number = Math.random): T {
  const fit = items.filter((item) => !item.parts || item.parts.includes(part));
  const fresh = fit.length > 1 && lastId ? fit.filter((item) => item.id !== lastId) : fit;
  const total = fresh.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.min(Math.max(random(), 0), 0.999999) * total;
  for (const item of fresh) {
    roll -= item.weight;
    if (roll < 0) return item;
  }
  return fresh[fresh.length - 1]!;
}

// Последний выбор по чату: в памяти процесса, не больше LAST_CAP чатов. После перезапуска или в другом процессе
// повтор возможен — это украшение, а не правило безопасности.
const LAST_CAP = 2000;
const lastByChat = new Map<string, { greeting?: string; background?: string }>();
export function lastVoiceChoice(chatId: string): { greeting?: string; background?: string } {
  return lastByChat.get(chatId) ?? {};
}
export function rememberVoiceChoice(chatId: string, choice: { greeting?: string; background?: string }): void {
  const merged = { ...lastVoiceChoice(chatId), ...choice };
  lastByChat.delete(chatId);
  lastByChat.set(chatId, merged);
  if (lastByChat.size > LAST_CAP) lastByChat.delete(lastByChat.keys().next().value!);
}

/**
 * «Ассалому алейкум» (и «Салому/Салом алейкум») в голосе не звучит: заменяется нейтральным «Ассалом» из набора
 * (владелец 29.11.2026: «выдаёт нашего ИИ»). Только для озвучки, текст ответа не меняется.
 */
const FORMAL_GREETING = /(?<!\p{L})(?:ас+алому|салому|салом)\s+ал[ае]йкум(?!\p{L})/giu;
export function replaceFormalGreeting(speech: string): string {
  return speech.replace(FORMAL_GREETING, (match, offset: number) => {
    const atSentenceStart = offset === 0 || /[.!?]\s*$/u.test(speech.slice(0, offset));
    return atSentenceStart || /^\p{Lu}/u.test(match) ? "Ассалом" : "ассалом";
  });
}

/**
 * Отдельное приветствие в начале ответа: «Салом!», «Ассалому алейкум.», «Субҳ ба хайр!» — целым предложением.
 * Приветствие с запятой («Салом, ҳамкорон!») не трогаем: там обращение, замена его оборвала бы.
 */
const LEADING_GREETING = /^\s*(?:ассалому\s+ал[ае]йкум|салому\s+ал[ае]йкум|салом\s+ал[ае]йкум|ассалом|салом(?:-салом)?|субҳ\s+ба\s+хайр|рӯз\s+ба\s+хайр|шом\s+ба\s+хайр|субҳатон\s+ба\s?хайр|рӯзатон\s+ба\s?хайр)\s*[!.]+\s*/iu;
const LEADING_GREETING_RU = /^\s*(?:о,\s*)?(?:привет(?:ик|ики|ствую)?|здравствуй(?:те)?|добр(?:ое|ый|ой)\s+(?:утро|день|вечер|ночи)|доброго\s+(?:утра|дня|вечера)|с\s+добрым\s+утром|утро\s+доброе|вечер\s+добрый|утречка)\s*[!.]+\s*/iu;
export function splitLeadingGreeting(speech: string, language: AmbientLanguage = "tg"): { greeting: string; rest: string } | null {
  const match = (language === "ru" ? LEADING_GREETING_RU : LEADING_GREETING).exec(speech);
  if (!match) return null;
  const rest = speech.slice(match[0].length).trim();
  // Только приветствие без продолжения — заменять нечем склеивать, озвучиваем как есть.
  if (rest.replace(/[^\p{L}]/gu, "").length < 2) return null;
  return { greeting: match[0].trim(), rest };
}

export function ambienceFile(name: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/telegram и dist/telegram — на два уровня ниже apps/api.
  return path.resolve(here, "..", "..", "assets", "voice-ambience", name);
}

const TRIM = "silenceremove=start_periods=1:start_threshold=-45dB:stop_periods=-1:stop_duration=0.2:stop_threshold=-42dB:stop_silence=0.15";
const COMPRESS = "acompressor=threshold=-22dB:ratio=2:attack=15:release=200:makeup=2";
const ROOM = "aecho=0.85:0.5:19|29|41:0.10|0.07|0.04";
const LEAD_MS = 300;
// Речь выравнивается ОТДЕЛЬНО от фона (speechnorm, ffmpeg ≥ 4.4; на сервере 5.1): тихая фраза («[softly]», шёпот) иначе
// оказалась бы вровень с фоном — тот остаётся на постоянном уровне −34 дБ.
const SPEECH_LEVEL = "speechnorm=e=12.5:r=0.0001:l=1:p=0.85";
// Только ограничитель пиков, без выравнивания громкости: loudnorm в одном проходе «вытягивал» тихий фон до первого
// слова почти до уровня речи (сторож в тесте поймал: разница 3 дБ вместо ~14). Уровень речи ElevenLabs и так ровный.
const LIMIT = "alimiter=limit=0.89:level=0";

/**
 * Аргументы ffmpeg: [приветствие] + ответ → темп, (сжатие и комната), фон по кругу на всю длину → громкость голосового
 * → Ogg/Opus. Без телефонного среза частот (владелец 29.11.2026: не понравился). Чистая функция — для тестов.
 */
export function ambientVoiceArgs(input: { greetingPath?: string; mainPath: string; backgroundPath?: string; backgroundGainDb?: number; processed: boolean; tempo: number; outPath: string }): string[] {
  const args = ["-nostdin", "-loglevel", "error", "-y"];
  const inputs: string[] = [];
  if (input.greetingPath) inputs.push(input.greetingPath);
  inputs.push(input.mainPath);
  for (const file of inputs) args.push("-i", file);
  if (input.backgroundPath) args.push("-stream_loop", "-1", "-i", input.backgroundPath);
  const mono = "aresample=48000,aformat=channel_layouts=mono";
  const graph: string[] = [];
  if (input.greetingPath) {
    graph.push(`[0:a]${mono},areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse,apad=pad_dur=0.06[g]`);
    graph.push(`[1:a]${mono},silenceremove=start_periods=1:start_threshold=-45dB[m]`);
    graph.push("[g][m]concat=n=2:v=0:a=1[v0]");
  } else graph.push(`[0:a]${mono}[v0]`);
  const voice = [TRIM, `atempo=${input.tempo}`, ...(input.processed ? [SPEECH_LEVEL, COMPRESS, ROOM] : [])];
  const bgIndex = inputs.length;
  if (input.backgroundPath) {
    graph.push(`[v0]${voice.join(",")},adelay=${LEAD_MS},apad=pad_dur=0.4[s]`);
    graph.push(`[${bgIndex}:a]${mono}${input.backgroundGainDb ? `,volume=${input.backgroundGainDb}dB` : ""}[b]`);
    graph.push(`[s][b]amix=inputs=2:duration=first:normalize=0,${LIMIT}[out]`);
  } else graph.push(`[v0]${voice.join(",")}${input.processed ? `,${LIMIT}` : ""}[out]`);
  args.push("-filter_complex", graph.join(";"), "-map", "[out]", "-map_metadata", "-1", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "64k", input.outPath);
  return args;
}

/** Собирает голосовое. null — ffmpeg не справился или нет файла фона: вызывающий отдаёт прежний вариант. */
export async function mixAmbientVoice(input: { greeting?: Buffer; main: Buffer; background: (typeof VOICE_BACKGROUNDS)[number]; tempo?: number }): Promise<Buffer | null> {
  const backgroundPath = input.background.file ? ambienceFile(input.background.file) : undefined;
  if (backgroundPath && !existsSync(backgroundPath)) return null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `rh-voice-${randomUUID().slice(0, 8)}-`));
  try {
    const mainPath = path.join(dir, "main.ogg");
    await fs.writeFile(mainPath, input.main);
    let greetingPath: string | undefined;
    if (input.greeting) { greetingPath = path.join(dir, "greeting.ogg"); await fs.writeFile(greetingPath, input.greeting); }
    const outPath = path.join(dir, "out.ogg");
    await runFfmpeg({
      label: "голосовое Шабнам с фоном", timeoutMs: 8_000,
      args: ambientVoiceArgs({ greetingPath, mainPath, backgroundPath, backgroundGainDb: input.background.gainDb, processed: input.background.processed, tempo: input.tempo ?? AMBIENT_TAJIK_TEMPO, outPath }),
    });
    return await fs.readFile(outPath);
  } catch {
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
