import { ttsModelSupportsStyle } from "@royal-home/shared";
import { SERIOUS_SPEECH, WORK_FACT_SPEECH } from "./assistantVoiceDirection.js";

/**
 * ТОН ГОЛОСА ШАБНАМ — ОДНО МЕСТО (владелец 29.11.2026: «слышно, что как робот, иногда не очень эмоциональная
 * и строгая»; рубильник shabnamWarmVoiceEnabled, по умолчанию ВКЛ).
 *
 * Код выбирает один из четырёх тонов по поводу и по самой реплике, тон даёт параметры ElevenLabs:
 *  - warm      — обычный разговор: живее и теплее прежнего (ниже stability, есть style);
 *  - playful   — шутка, смех: самый подвижный голос и чуть быстрее;
 *  - celebrate — поздравление (в группе — всегда): радостно;
 *  - calm      — рабочий разбор, цифры, плохая новость: спокойно и ровно, без «игры».
 *
 * Выключенный рубильник — ровно прежние параметры (VOICE_SETTINGS_BEFORE), чтобы откат был полным.
 * Подсказки эмоций в тексте ([warmly], [laughs]…) ставит assistantVoiceDirection.ts — она работает при любом
 * положении рубильника, как и раньше: модели eleven_v4/eleven_v4_turbo их понимают (документация ElevenLabs,
 * Models и Best practices, проверено 29.11.2026).
 */
export type AssistantVoiceTone = "warm" | "playful" | "celebrate" | "calm";

/** voice_settings для /v1/text-to-speech (русский голос). Поля — по API ElevenLabs, скорость в пределах 0.7–1.2. */
export interface AssistantTtsVoiceSettings {
  stability: number;
  similarity_boost: number;
  style?: number;
  speed?: number;
  use_speaker_boost?: boolean;
}

/** Прежние параметры русского голоса (до 29.11.2026). Таджикский раньше шёл без settings — умолчания модели. */
export const VOICE_SETTINGS_BEFORE: AssistantTtsVoiceSettings = { stability: 0.45, similarity_boost: 0.75 };

export const VOICE_TONE_SETTINGS: Record<AssistantVoiceTone, AssistantTtsVoiceSettings> = {
  warm: { stability: 0.4, similarity_boost: 0.75, style: 0.45, speed: 1.04, use_speaker_boost: true },
  playful: { stability: 0.35, similarity_boost: 0.75, style: 0.55, speed: 1.08, use_speaker_boost: true },
  celebrate: { stability: 0.35, similarity_boost: 0.75, style: 0.6, speed: 1.06, use_speaker_boost: true },
  calm: { stability: 0.5, similarity_boost: 0.75, style: 0.2, speed: 1, use_speaker_boost: true },
};

/**
 * Параметры для запроса: tone=null (рубильник выключен) — прежние; иначе по тону. style и speaker boost уходят
 * только моделям, которые их принимают (у eleven_v4 / v4_turbo GET /v1/models: can_use_style=false), — то же
 * правило, что у озвучки объектов (ttsModelSupportsStyle).
 */
export function assistantVoiceSettings(tone: AssistantVoiceTone | null, model: string): AssistantTtsVoiceSettings {
  if (!tone) return VOICE_SETTINGS_BEFORE;
  const { style, use_speaker_boost, ...base } = VOICE_TONE_SETTINGS[tone];
  return ttsModelSupportsStyle(model) ? { ...base, style, use_speaker_boost } : base;
}

const OPENING_CUE: Partial<Record<AssistantVoiceTone, string>> = { warm: "[warmly]", celebrate: "[excited]" };

/**
 * Тёплое начало: если разметка интонации не поставила подсказку в начало, а первая фраза короткая и не рабочий факт,
 * тон добавляет одну — [warmly] для обычной реплики, [excited] для поздравления. Шутку размечает сама разметка
 * (смех), разбор и плохую новость не трогаем.
 */
export function withToneOpening(directed: string, tone: AssistantVoiceTone | null): string {
  const cue = tone ? OPENING_CUE[tone] : undefined;
  if (!cue || directed.startsWith("[")) return directed;
  const first = [...sentences.segment(directed)][0]?.segment.trim() ?? "";
  if (!first || first.length > 145 || WORK_FACT_SPEECH.test(first) || SERIOUS_SPEECH.test(directed)) return directed;
  return `${cue} ${directed}`;
}

/**
 * settings для /v1/text-to-dialogue (таджикский голос): у этой двери есть только stability (и similarity не у всех
 * моделей), скорость задаёт ускорение файла после синтеза (TAJIK_TEMPO в assistantVoice.ts).
 */
export function dialogueSettings(tone: AssistantVoiceTone): { stability: number } {
  return { stability: VOICE_TONE_SETTINGS[tone].stability };
}

const CELEBRATE = /(?<!\p{L})(?:поздравля\p{L}*|с (?:днём|днем) рождения|ура|молод(?:ец|цы|чина)|браво|офарин|табрик\p{L}*|муборак\p{L}*|зодрӯз\p{L}*|барори кор)(?!\p{L})/iu;
const PLAYFUL = /(?<!\p{L})(?:ха[ -]?ха\p{L}*|хе[ -]?хе\p{L}*|шутк\p{L}*|шуч\p{L}*|смешн\p{L}*|рассмешил\p{L}*|прикол\p{L}*|шӯх\p{L}*|ханд\p{L}*)(?!\p{L})/iu;
const sentences = new Intl.Segmenter("ru", { granularity: "sentence" });

/**
 * Тон реплики. `hint` — повод, который знает вызывающий (поздравление в группе); без него — по тексту:
 * плохая новость → calm; поздравление → celebrate; шутка → playful; больше половины фраз про работу
 * (цены, объекты, звонки, задачи) → calm; остальное — warm.
 */
export function pickAssistantVoiceTone(speech: string, hint?: AssistantVoiceTone): AssistantVoiceTone {
  if (hint) return hint;
  if (SERIOUS_SPEECH.test(speech)) return "calm";
  if (CELEBRATE.test(speech)) return "celebrate";
  if (PLAYFUL.test(speech)) return "playful";
  const parts = [...sentences.segment(speech)].map(({ segment }) => segment.trim()).filter(Boolean);
  const facts = parts.filter((part) => WORK_FACT_SPEECH.test(part) || /(?<!\p{L})(?:звон\p{L}*|разбор\p{L}*|клиент\p{L}*|занг\p{L}*)(?!\p{L})/iu.test(part)).length;
  if (parts.length && facts * 2 > parts.length) return "calm";
  return "warm";
}
