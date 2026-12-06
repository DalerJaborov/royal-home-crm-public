import { noteOwnVoiceTranscript } from "./assistantGroupContext.js";
import { prisma } from "../db.js";
import { decryptSecret } from "../crypto.js";
import { adjustTelegramVoiceTempo } from "../lib/audioTranscode.js";
import { resolveElevenLabsKey } from "../ai/liveVoiceProvider.js";
import { directAssistantVoice } from "./assistantVoiceDirection.js";
import { automationSwitchOn } from "../lib/automationSwitches.js";
import { prepareAssistantReply, type AssistantSpeechLanguage } from "./assistantReply.js";
import { claimAssistantTtsChars } from "./assistantVoiceBudget.js";
import {
  assistantDictionaryRejected, assistantElevenLabsPaused, noteAssistantDictionaryRejected, noteAssistantElevenLabsFailure,
} from "./assistantElevenLabsAvailability.js";
import { sendChatAction, sendVoiceFile, sendAssistantVoiceId, TelegramApiError } from "./api.js";
import { z } from "zod";
import { applySpokenPronunciation } from "@royal-home/shared";
import { logSystemError } from "../lib/systemError.js";
import {
  VOICE_SETTINGS_BEFORE, assistantVoiceSettings, dialogueSettings, pickAssistantVoiceTone, withToneOpening,
  type AssistantTtsVoiceSettings, type AssistantVoiceTone,
} from "./assistantVoiceTone.js";
import {
  AMBIENT_TAJIK_TEMPO, AMBIENT_TEMPO, VOICE_BACKGROUNDS, dushanbeDayPart, lastVoiceChoice, mixAmbientVoice, pickWeighted,
  rememberVoiceChoice, replaceFormalGreeting, splitLeadingGreeting, voiceGreetings,
} from "./assistantVoiceAmbience.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { cacheableAssistantSpeech, assistantVoiceCacheKey, cachedAssistantAudio, writeAssistantVoiceCache, isOggOpusAudio } from "./assistantVoiceCache.js";

/** ElevenLabs speech. Each language needs an explicitly configured voice.
 * Missing settings, unavailable budget or provider errors leave the full text response.
 */
const TTS_TIMEOUT_MS = 12_000;
const TAJIK_TEMPO = 1.06;
const TTS_FORMAT = "opus_48000_64";
const VOICE_PROFILES = {
  ru: {
    model: "eleven_v4_turbo",
    endpoint: "https://api.elevenlabs.io/v1/text-to-speech",
    normalization: "on",
  },
  tg: {
    model: "eleven_v4",
    endpoint: "https://api.elevenlabs.io/v1/text-to-dialogue",
    normalization: "off",
  },
} as const;
const sentVoiceSchema = z.object({ voice: z.object({ file_id: z.string().min(1).max(1024) }) });

interface SpeechConfig { voiceId: string; key: string | null }
interface PronunciationDictionaryLocator {
  pronunciation_dictionary_id: string;
  version_id: string;
}

function pronunciationDictionary(language: "ru" | "tg"): PronunciationDictionaryLocator | undefined {
  const locale = language.toUpperCase();
  const dictionaryId = process.env[`ASSISTANT_TTS_DICTIONARY_ID_${locale}`]?.trim();
  const versionId = process.env[`ASSISTANT_TTS_DICTIONARY_VERSION_${locale}`]?.trim();
  const isId = (value: string | undefined): value is string => /^[A-Za-z0-9_-]{1,128}$/.test(value ?? "");
  // Both fields are required locally so cache entries never track a mutable "latest".
  if (!isId(dictionaryId) || !isId(versionId)) return undefined;
  return { pronunciation_dictionary_id: dictionaryId, version_id: versionId };
}

/** Голос и ключ Шабнам — экспорт для пробы пения (scripts/shabnam-song-probe.ts, 29.11.2026). */
export async function resolveSpeechConfig(language: "ru" | "tg"): Promise<SpeechConfig | null> {
  const envVoice = (language === "tg" ? process.env.ASSISTANT_TTS_VOICE_ID_TG : process.env.ASSISTANT_TTS_VOICE_ID)?.trim();
  const saved = await prisma.assistantVoiceConfig.findUnique({ where: { id: "singleton" } });
  if (saved) {
    const voiceId = language === "tg" ? saved.voiceIdTg : saved.voiceIdRu;
    return { voiceId, key: decryptSecret(saved.encryptedKey) };
  }
  const envKey = process.env.ELEVENLABS_API_KEY?.trim();
  // One snapshot per reply: cache identity and synthesis must use the same resolved voice.
  const row = envVoice && envKey ? null : await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { elevenLabsApiKey: true, elevenLabsVoiceIdRu: true, elevenLabsVoiceIdTg: true },
  });
  const voiceId = envVoice || (language === "tg" ? row?.elevenLabsVoiceIdTg : row?.elevenLabsVoiceIdRu)?.trim();
  if (!voiceId) return null;
  return { voiceId, key: envKey || resolveElevenLabsKey(row?.elevenLabsApiKey ?? null) };
}

/** Текст ответа → то, что приятно слушать: без ссылок, смайлов, разделителей и цифр телефонов. */
export function speechTextFromReply(text: string): string {
  return prepareAssistantReply(text).speech;
}

/** Отказ ElevenLabs: HTTP-код и машинный код ошибки, без текста ответа (в нём может быть присланное). */
class AssistantTtsHttpError extends Error {
  constructor(readonly status: number, readonly code: string | null) {
    super(`ElevenLabs HTTP ${status}${code ? ` ${code}` : ""}`);
  }
}
// Отказ, который мог вызвать словарь (не найден, чужой аккаунт, версия удалена). Квоту и права словарь не меняет.
const DICTIONARY_SUSPECT_STATUSES = new Set([400, 404, 422]);

/** Параметры голоса одного ответа: для русского voice_settings, для таджикского settings двери диалога (или ничего). */
interface SpeechVoice { model: string; settings: AssistantTtsVoiceSettings; dialogue?: { stability: number } }
/**
 * Модель русского голоса при «живом голосе» (владелец 29.11.2026 выбрал образец C: eleven_v4 с новым тоном вместо
 * v4 Turbo). Рубильник shabnamWarmVoiceEnabled ВЫКЛ — прежняя v4 Turbo.
 */
const RU_WARM_MODEL = "eleven_v4";
function speechModel(language: "ru" | "tg", warm: boolean): string {
  return language === "ru" && warm ? RU_WARM_MODEL : VOICE_PROFILES[language].model;
}

async function requestSpeech(
  text: string, language: "ru" | "tg", config: SpeechConfig & { key: string }, dictionary: PronunciationDictionaryLocator | undefined,
  voice: SpeechVoice,
): Promise<Buffer> {
  const { voiceId, key } = config;
  const profile = VOICE_PROFILES[language];
  const endpoint = language === "ru" ? `${profile.endpoint}/${encodeURIComponent(voiceId)}` : profile.endpoint;
  const input = language === "ru"
    ? { text, voice_settings: voice.settings }
    : { inputs: [{ text, voice_id: voiceId }], ...(voice.dialogue ? { settings: voice.dialogue } : {}) };
  const res = await fetch(`${endpoint}?output_format=${TTS_FORMAT}`, {
    method: "POST",
    headers: { "xi-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      ...input,
      model_id: voice.model,
      language_code: language,
      apply_text_normalization: profile.normalization,
      ...(dictionary ? { pronunciation_dictionary_locators: [dictionary] } : {}),
    }),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });
  if (!res.ok) throw new AssistantTtsHttpError(res.status, await noteAssistantElevenLabsFailure(key, "synthesis", res));
  return Buffer.from(await res.arrayBuffer());
}

/** Словарь, который этот аккаунт уже отверг, не шлём: иначе каждый ответ сначала получает отказ. */
function usableDictionary(key: string | null, dictionary: PronunciationDictionaryLocator | undefined) {
  return dictionary && key && assistantDictionaryRejected(key, dictionary.pronunciation_dictionary_id, dictionary.version_id)
    ? undefined : dictionary;
}

/**
 * Дополнения к одному голосовому ответу. `ambience` — общий на ВЕСЬ ответ (2–3 голосовых куска одной реплики,
 * assistantDelivery.speak): фон выбирается первым куском и дальше повторяется, иначе комната «прыгает» посреди ответа.
 * `preview` — образец для сотрудника (Настройки → «Прислать мне образцы»): тёплый тон и фон с приветствием включены
 * независимо от рубильников, кэш не используется (каждый образец собирается заново), `caption` — подпись к голосовому.
 */
export interface VoiceReplyOptions {
  ambience?: { background?: (typeof VOICE_BACKGROUNDS)[number] };
  preview?: boolean;
  caption?: string;
}

/** «Жизнь голоса» таджикского ответа (assistantVoiceAmbience.ts): фон и, если есть, готовое приветствие. */
interface AmbientPlan { background: (typeof VOICE_BACKGROUNDS)[number]; greeting?: Buffer; greetingId?: string; /** Склейка (ffmpeg) не вышла: звук ушёл без фона и приветствия, в кэш не кладётся. */ mixFailed?: boolean }
/** Настройки записи готовых приветствий: как у образцов, которые владелец одобрил 29.11.2026. */
const GREETING_DIALOGUE = { stability: 0.4 } as const;

/**
 * Готовое приветствие голосом Шабнам: записывается один раз на голос и модель и лежит на диске (private uploads),
 * дальше знаков не тратит. null — записать не вышло: тогда приветствие из ответа озвучивается как обычно.
 */
async function ambientGreetingAudio(text: string, language: "ru" | "tg", config: SpeechConfig, model: string): Promise<Buffer | null> {
  const { key, voiceId } = config;
  if (!key || assistantElevenLabsPaused(key, "synthesis")) return null;
  // Русское приветствие записывается тёплым тоном той же модели, что и ответ; таджикское — как в одобренных образцах.
  const voice: SpeechVoice = language === "ru"
    ? { model, settings: assistantVoiceSettings("warm", model) }
    : { model, settings: VOICE_SETTINGS_BEFORE, dialogue: GREETING_DIALOGUE };
  const id = createHash("sha256").update(JSON.stringify(language === "tg"
    ? ["assistant-greeting-v1", voiceId, model, text, GREETING_DIALOGUE]
    : ["assistant-greeting-v1", voiceId, model, text, "ru", voice.settings])).digest("hex");
  const file = path.resolve(process.env.PRIVATE_UPLOADS_DIR ?? "./uploads-private", "voice", "assistant-greetings", `${id}.ogg`);
  const cached = await fs.readFile(file).catch(() => null);
  if (cached && isOggOpusAudio(cached)) return cached;
  if (!(await claimAssistantTtsChars(text.length))) return null;
  try {
    const audio = await requestSpeech(text, language, { ...config, key }, undefined, voice);
    if (!isOggOpusAudio(audio)) return null;
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Через временный файл и rename: перезапуск посреди записи не оставит обрезанное приветствие, которое потом читалось бы как готовое.
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, audio);
    await fs.rename(tmp, file).catch(async (err) => { await fs.rm(tmp, { force: true }).catch(() => undefined); throw err; });
    return audio;
  } catch {
    return null;
  }
}

async function synthesize(
  text: string, language: "ru" | "tg", config: SpeechConfig, dictionary: PronunciationDictionaryLocator | undefined, voice: SpeechVoice,
  ambient?: AmbientPlan,
): Promise<Buffer | null> {
  const { key } = config;
  if (!key || assistantElevenLabsPaused(key, "synthesis")) return null;
  if (!(await claimAssistantTtsChars(text.length))) return null;
  let audio: Buffer;
  try {
    audio = await requestSpeech(text, language, { ...config, key }, dictionary, voice);
  } catch (err) {
    // 14–26.11.2026: после перевода голоса на новый аккаунт ElevenLabs словари произношения из окружения
    // остались от старого, и КАЖДЫЙ синтез получал отказ — голосовых не было ни одного. Отказ со словарём
    // повторяем один раз без него (отклонённый запрос не тарифицируется, знаки уже учтены); если без словаря
    // прошло — словарь виноват: запоминаем и говорим в журнал, а голос уходит.
    if (!(dictionary && err instanceof AssistantTtsHttpError && DICTIONARY_SUSPECT_STATUSES.has(err.status) && err.code !== "quota_exceeded")) throw err;
    audio = await requestSpeech(text, language, { ...config, key }, undefined, voice);
    noteAssistantDictionaryRejected(key, dictionary.pronunciation_dictionary_id, dictionary.version_id);
    void logSystemError("telegram",
      `Озвучка помощника: ElevenLabs отверг словарь произношения (${language}, HTTP ${err.status}${err.code ? ` ${err.code}` : ""}); голос идёт без словаря — проверьте ASSISTANT_TTS_DICTIONARY_ID_${language.toUpperCase()} и ключ голоса`,
      { dedupKey: `assistant-voice-dictionary-${language}`, silent: true });
  }
  if (!isOggOpusAudio(audio)) throw new Error("ElevenLabs returned invalid Ogg/Opus audio");
  if (ambient) {
    const mixed = await mixAmbientVoice({ greeting: ambient.greeting, main: audio, background: ambient.background, tempo: AMBIENT_TEMPO[language] }).catch(() => null);
    if (mixed && isOggOpusAudio(mixed)) return mixed;
    // Сборка не вышла: голос уходит прежним путём (таджикский — с новым темпом). Этот вариант в кэш не кладётся (mixFailed),
    // иначе одна осечка ffmpeg на 30 дней закрепила бы ответ без фона и приветствия.
    ambient.mixFailed = true;
    void logSystemError("telegram", "Голосовое Шабнам: фон и приветствие не наложились (ffmpeg), ушло без них", { dedupKey: "assistant-voice-ambience", silent: true });
  }
  if (language === "tg") {
    const adjusted = await adjustTelegramVoiceTempo(audio, ambient ? AMBIENT_TAJIK_TEMPO : TAJIK_TEMPO).catch(() => null);
    if (adjusted && isOggOpusAudio(adjusted)) return adjusted;
  }
  return audio;
}

/** Причина сбоя для журнала: HTTP-код и код ElevenLabs, таймаут или формат — без текста исключения. */
function failureReason(err: unknown): string {
  if (err instanceof AssistantTtsHttpError) return `, ElevenLabs HTTP ${err.status}${err.code ? ` ${err.code}` : ""}`;
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return ", таймаут";
  if (err instanceof Error && /invalid Ogg\/Opus/u.test(err.message)) return ", не Ogg/Opus";
  return "";
}

/** Что она сказала голосом в группе — в память группы расшифровкой (29.11.2026): чтобы помнить свои слова. */
function rememberOwnVoice(chatId: string, sent: unknown, speech: string): void {
  const m = sent as { message_id?: unknown; message_thread_id?: unknown } | null;
  if (!chatId.startsWith("-") || typeof m?.message_id !== "number") return;
  const thread = typeof m.message_thread_id === "number" ? m.message_thread_id : undefined;
  void noteOwnVoiceTranscript(chatId, m.message_id, speech, new Date(), thread).catch(() => undefined);
}

/**
 * Озвучивает ответ и шлёт голосовым. Никогда не бросает. `toneHint` — повод, известный вызывающему
 * (поздравление в группе → celebrate); без него тон выбирается по тексту (assistantVoiceTone.ts).
 */
export async function sendAssistantVoiceReply(
  chatId: string, replyText: string, replyTo?: number, fallbackLanguage?: AssistantSpeechLanguage, messageThreadId?: number,
  toneHint?: AssistantVoiceTone, options?: VoiceReplyOptions,
): Promise<boolean> {
  let stage: "configuration" | "synthesis" | "telegram_delivery" = "configuration";
  // Синтез не дал звука без исключения: пауза ElevenLabs после отказа, исчерпанный дневной предел знаков.
  const unavailable = () => {
    // Штатное событие (пауза после отказа ElevenLabs, дневной предел знаков): не тревога и не пуш директорам.
    console.info("[telegram:assistant:voice] voice unavailable: ElevenLabs pause or daily character limit");
    return false;
  };
  try {
    const plan = prepareAssistantReply(replyText, false, fallbackLanguage);
    if (plan.language === "text-only") return false;
    const language = plan.language;
    const speech = plan.speech;
    if (speech.length < 3) return false;
    // CRM → «сиарэм» ПОСЛЕ разметки интонации (она узнаёт рабочие факты по слову CRM) и ДО ключа кэша и синтеза.
    // Живой голос (владелец 29.11.2026, рубильник shabnamWarmVoiceEnabled): тон по поводу и тексту. Выключен или не
    // прочитался — прежние параметры и прежний ключ кэша.
    const tone = (options?.preview || (await automationSwitchOn("shabnamWarmVoiceEnabled").catch(() => false))) ? pickAssistantVoiceTone(speech, toneHint) : null;
    const config = await resolveSpeechConfig(language);
    if (!config) {
      // Раньше молча: владелец видел только текст и не знал, что голос не настроен (24.11.2026).
      void logSystemError("telegram", `Озвучка ответа помощника: голос (${language}) не настроен`, { dedupKey: `assistant-voice-config-${language}`, silent: true });
      return false;
    }
    const model = speechModel(language, tone !== null);
    // «Жизнь голоса» (владелец 29.11.2026): таджикский — рубильник shabnamAmbientVoiceEnabled, русский —
    // shabnamAmbientVoiceRuEnabled. Фон и приветствие выбираются случайно по весам и времени Душанбе, без повтора
    // подряд в этом чате. Выключен — прежний путь.
    let spoken = speech;
    let ambient: AmbientPlan | undefined;
    const ambientSwitch = language === "tg" ? "shabnamAmbientVoiceEnabled" : "shabnamAmbientVoiceRuEnabled";
    if (options?.preview || (await automationSwitchOn(ambientSwitch).catch(() => false))) {
      const part = dushanbeDayPart();
      const last = lastVoiceChoice(chatId);
      // Один фон на весь ответ: следующие куски той же реплики берут фон первого (options.ambience).
      const background = options?.ambience?.background ?? pickWeighted(VOICE_BACKGROUNDS, part, last.background);
      if (options?.ambience) options.ambience.background = background;
      if (language === "tg") spoken = replaceFormalGreeting(speech);
      const split = splitLeadingGreeting(spoken, language);
      let greetingId: string | undefined;
      let greeting: Buffer | undefined;
      if (split) {
        const choice = pickWeighted(voiceGreetings(language), part, last.greeting);
        const audio = await ambientGreetingAudio(choice.text, language, config, model);
        if (audio) { greeting = audio; greetingId = choice.id; spoken = split.rest; }
      }
      ambient = { background, ...(greeting ? { greeting, greetingId } : {}) };
    }
    // Выключатель читаем, только когда от него зависит разметка («ахаха» в начале): иначе лишнего чтения настроек нет.
    const plainCue = directAssistantVoice(spoken);
    const casualCue = directAssistantVoice(spoken, true);
    const performance = withToneOpening(applySpokenPronunciation(casualCue !== plainCue
      && await automationSwitchOn("shabnamCasualChatEnabled").catch(() => false) ? casualCue : plainCue), tone);
    if (!performance) return false;
    const voice: SpeechVoice = {
      model,
      settings: assistantVoiceSettings(tone, model),
      ...(tone && language === "tg" ? { dialogue: dialogueSettings(tone) } : {}),
    };
    const dictionary = usableDictionary(config.key, pronunciationDictionary(language));
    // «Не повторять подряд» запоминает только то, что реально прозвучало: не сложившуюся склейку не считаем.
    const noteChoice = () => {
      if (ambient && !ambient.mixFailed) rememberVoiceChoice(chatId, { background: ambient.background.id, ...(ambient.greetingId ? { greeting: ambient.greetingId } : {}) });
    };
    stage = "synthesis";
    const showVoiceAction = (action: "record_voice" | "upload_voice") => void (messageThreadId === undefined
      ? sendChatAction(chatId, undefined, action) : sendChatAction(chatId, undefined, action, messageThreadId));
    const render = async () => {
      const showRecording = () => showVoiceAction("record_voice");
      showRecording();
      const indicator = setInterval(showRecording, 4_000).unref();
      try {
        return await synthesize(performance, language, config, dictionary, voice, ambient);
      } finally {
        clearInterval(indicator);
      }
    };
    const postAudio = (audio: Buffer) => {
      stage = "telegram_delivery";
      if (options?.caption) return sendVoiceFile(chatId, audio, replyTo, undefined, messageThreadId, options.caption);
      return messageThreadId === undefined ? sendVoiceFile(chatId, audio, replyTo)
        : sendVoiceFile(chatId, audio, replyTo, undefined, messageThreadId);
    };
    if (options?.preview || !cacheableAssistantSpeech(speech)) {
      const audio = await render();
      if (!audio?.length) return unavailable();
      
      showVoiceAction("upload_voice");
      rememberOwnVoice(chatId, await postAudio(audio), speech);
      noteChoice();
      return true;
    }
    const { voiceId } = config;
    const { endpoint, normalization } = VOICE_PROFILES[language];
    const key = assistantVoiceCacheKey(performance, {
      voiceId, model, endpoint, format: TTS_FORMAT, language, normalization,
      ...(language === "ru" ? { settings: voice.settings } : { tempo: TAJIK_TEMPO, ...(voice.dialogue ? { settings: voice.dialogue } : {}) }),
      // Фон и приветствие запечены в файл: другой выбор — другой ключ, иначе кэш играл бы не тот фон, что выбран.
      ...(ambient ? { ambient: `v2:${ambient.background.id}:${ambient.greetingId ?? "-"}` } : {}),
      ...(dictionary ? { dictionary } : {}),
    });
    const entry = await cachedAssistantAudio(key, render, () => !ambient?.mixFailed);
    if (!entry) return unavailable();
    if (entry.fileId) {
      stage = "telegram_delivery";
      showVoiceAction("upload_voice");
      try {
        const viaId = messageThreadId === undefined ? await sendAssistantVoiceId(chatId, entry.fileId, replyTo)
          : await sendAssistantVoiceId(chatId, entry.fileId, replyTo, messageThreadId);
        rememberOwnVoice(chatId, viaId, speech);
        noteChoice();
        return true;
      }
      catch (err) {
        // Re-upload only after a definite invalid-file rejection; never retry timeouts/429.
        if (!(err instanceof TelegramApiError && err.errorCode === 400 && /wrong file identifier|file_id.*invalid|file reference.*expired/i.test(err.message))) throw err;
        delete entry.fileId;
        await writeAssistantVoiceCache(key, entry);
      }
    }
    showVoiceAction("upload_voice");
    const sent = await postAudio(Buffer.from(entry.audio, "base64"));
    rememberOwnVoice(chatId, sent, speech);
    const parsed = sentVoiceSchema.safeParse(sent);
    if (parsed.success && !ambient?.mixFailed) await writeAssistantVoiceCache(key, { ...entry, fileId: parsed.data.voice.file_id });
    noteChoice();
    return true;
  } catch (err) {
    const code = err instanceof TelegramApiError ? err.errorCode : undefined;
    const http = err instanceof AssistantTtsHttpError ? { httpStatus: err.status, ...(err.code ? { providerCode: err.code } : {}) } : {};
    const reason = failureReason(err);
    console.warn("[telegram:assistant:voice] voice failed", { stage, ...(code === undefined ? {} : { telegramCode: code }), ...http, ...(reason && !("httpStatus" in http) ? { reason: reason.slice(2) } : {}) });
    // В журнал ошибок — этап, код Telegram и код ElevenLabs: текст исключения может нести ключ или адрес файла.
    void logSystemError("telegram", `Озвучка ответа помощника не вышла (этап ${stage}${code === undefined ? "" : `, код Telegram ${code}`}${reason})`,
      { dedupKey: `assistant-voice-${stage}${err instanceof AssistantTtsHttpError ? `-${err.status}` : ""}`, silent: true });
    return false;
  }
}

/**
 * ГОЛОС УЧЕБНОГО КЛИЕНТА (режим «Стажёр», 29.11.2026, lib/trainee/*): та же озвучка и тот же суточный
 * предел знаков, что у помощницы, но другим голосом (по полу и языку личности) и без кэша: реплики
 * клиента не повторяются. Возвращает число потраченных знаков; 0 — голос не вышел, пусть идёт текст.
 * Никогда не бросает.
 */
export async function sendPersonaVoice(
  chatId: string, text: string, language: AssistantSpeechLanguage, voiceIdOverride?: string, replyTo?: number,
): Promise<number> {
  try {
    const plan = prepareAssistantReply(text, false, language);
    if (plan.language === "text-only" || plan.speech.length < 3) return 0;
    const lang = plan.language;
    const performance = applySpokenPronunciation(plan.speech);
    if (!performance) return 0;
    const config = await resolveSpeechConfig(lang);
    if (!config) return 0;
    const audio = await synthesize(performance, lang, { ...config, voiceId: voiceIdOverride || config.voiceId }, undefined,
      { model: VOICE_PROFILES[lang].model, settings: VOICE_SETTINGS_BEFORE });
    if (!audio?.length) return 0;
    await sendVoiceFile(chatId, audio, replyTo);
    return performance.length;
  } catch (err) {
    console.warn("[telegram:trainee:voice] voice failed", failureReason(err));
    return 0;
  }
}
