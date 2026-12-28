import { z } from "zod";
import { tajikCardinal, tajikOrdinal, tajikSpeechNumbers } from "./tajikSpeechNumbers.js";
import { russianSpeechNumbers } from "./russianSpeechNumbers.js";
import { applySpokenPronunciation } from "./spokenPronunciation.js";
import { numberToWords, russianOrdinal } from "./spokenNumber.js";
import { apartmentPriceCurrencySuspect, propertyPriceTjs } from "./money.js";

/**
 * ОЗВУЧКА РОЛИКА ОБЪЕКТА — ОДИН ИСТОЧНИК ПРАВИЛ ТЕКСТА (11.11.2026).
 *
 * Мастер CRM (StepReview), мастер Шабнам (assistantPropertyDraft) и сервер
 * (автоозвучка после создания и после правки данных) собирают текст ОДНОЙ
 * функцией `narrationDraftText`. Сами шаблоны — текст владельца: живут в
 * Settings.propertyNarrationConfig.templates и правятся в Настройках; первый
 * набор положила миграция `narration_flow_11_11`, в коде их нет.
 *
 * ЦЕНУ ГОВОРИМ (решение владельца 11.11.2026: «Да, говорить цену»): слово `{цена}`
 * произносит цену словами, без цены — «договорная». Поэтому цена входит в факты
 * озвучки: смена цены даёт новую версию и новое одобрение.
 *
 * ТОЛЬКО В СОМОНИ (владелец 21.11.2026: «озвучивать цены в долларах нельзя, брать
 * только в сомони, там у нас автоматическая конвертация»). Долларовая цена карточки
 * переводится общим правилом `convertToTjs` по курсу, который сервер кладёт в
 * `facts.usdToTjs` (курс сохраняется в снимке версии и в хэш фактов не входит —
 * ежедневная смена курса не делает озвучку «устаревшей»). Курса нет или валюта
 * карточки выглядит перепутанной — предложение с `{цена}` выпадает целиком: лучше
 * без цены, чем неверная цена или доллары. Сторож `narrationCurrencyError` не
 * пропускает доллары в текст, который уходит в ElevenLabs.
 */

export const NARRATION_LANGS = ["tg", "ru"] as const;
export type NarrationLang = (typeof NARRATION_LANGS)[number];

/** Типы объекта в фактах озвучки (Property.type): по ним шаблон и концовка подходят или нет. */
export const NARRATION_PROPERTY_TYPES = ["APARTMENT", "HOUSE", "LAND", "COMMERCIAL"] as const;
export type NarrationPropertyType = (typeof NARRATION_PROPERTY_TYPES)[number];
export const NARRATION_PROPERTY_TYPE_LABELS: Record<NarrationPropertyType, string> = {
  APARTMENT: "Квартира", HOUSE: "Дом", LAND: "Участок", COMMERCIAL: "Коммерция",
};
/** Нет поля или пусто — подходит всем типам (так работают все шаблоны, сохранённые до 16.11.2026). */
const narrationPropertyTypesField = z.array(z.enum(NARRATION_PROPERTY_TYPES)).max(NARRATION_PROPERTY_TYPES.length).optional();

export const narrationTemplateSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9-]{1,40}$/, "Код шаблона: латиница, цифры и дефис"),
  name: z.string().trim().min(1).max(60),
  lang: z.enum(NARRATION_LANGS),
  text: z.string().trim().min(10).max(2000),
  propertyTypes: narrationPropertyTypesField,
  /** true — в случайный выбор не входит и концовка сама не добавляется: шаблон берут только вручную
   *  (прежние стартовые шаблоны 11.11.2026 со своим призывом внутри, объекты с ними продолжают работать). */
  manualOnly: z.boolean().optional(),
});
export type NarrationTemplate = z.infer<typeof narrationTemplateSchema>;

/** КОНЦОВКА (призыв) — отдельный список: итоговый текст = основная часть шаблона + одна подходящая концовка. */
export const narrationEndingSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9-]{1,40}$/, "Код концовки: латиница, цифры и дефис"),
  lang: z.enum(NARRATION_LANGS),
  text: z.string().trim().min(10).max(600),
  propertyTypes: narrationPropertyTypesField,
});
export type NarrationEnding = z.infer<typeof narrationEndingSchema>;

/**
 * НАСТРОЙКИ СИНТЕЗА (12.11.2026, задел под значения владельца после разбора документации v4).
 * Все поля необязательны: не задано — в запрос ElevenLabs не уходит ничего, звучит умолчание
 * сервиса. Голос может переопределить общий набор конфига по каждому полю отдельно.
 * Имена полей запроса — narrationTtsOptions ниже (одно место).
 */
export const narrationVoiceSettingsSchema = z.object({
  stability: z.number().min(0).max(1).optional(),
  similarityBoost: z.number().min(0).max(1).optional(),
  style: z.number().min(0).max(1).optional(),
  speed: z.number().min(0.5).max(1.5).optional(),
  useSpeakerBoost: z.boolean().optional(),
}).strict();
export type NarrationVoiceSettings = z.infer<typeof narrationVoiceSettingsSchema>;

export const narrationVoiceSchema = z.object({
  id: z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/),
  name: z.string().trim().min(1).max(80),
  gender: z.enum(["male", "female"]).optional(),
  /** Свой набор синтеза для этого голоса (поверх общего voiceSettings). */
  settings: narrationVoiceSettingsSchema.optional(),
  /** Только у клона голоса сотрудника (28.11.2026): чей он. Подмешивается кодом, в сохранённых настройках не бывает. */
  ownerAgentId: z.string().max(100).optional(),
});
/** Словарь произношения ElevenLabs (таджикские ударения): id и, по желанию, версия. */
export const narrationPronunciationDictionarySchema = z.object({
  id: z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/),
  versionId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  /** Отпечаток правил, которые РЕАЛЬНО ушли в эту версию словаря (20.11.2026; lib/narrationPronunciation.ts).
   *  Нет или не совпал с нынешними правилами — словарь устарел и обновится сам. Старые настройки без поля читаются. */
  rulesFingerprint: z.string().trim().regex(/^[a-f0-9]{16,128}$/).optional(),
}).strict();

const narrationConfigBase = z.object({
  ownerReportPreviewEnabled: z.boolean().optional(),
  /** Рубильник «Озвучка текста в помощнике» (16.11.2026). Не задан или true: включено для всех активных сотрудников. */
  freeNarrationEnabled: z.boolean().optional(),
  /** Рубильник «Шабнам пишет рекламный текст из присланных фактов» (23.11.2026). Не задан или true: включено. */
  freeNarrationAdText: z.boolean().optional(),
  /** Шабнам выбирает голос по одному с образцом (Выбрать/Следующий/Муж/Жен/Все). По умолчанию ВКЛ; выключено — прежний список кнопок. */
  freeNarrationVoiceStepper: z.boolean().optional(),
  /** «Озвучь» сразу присылает результат последним выбранным голосом, без карточки выбора (30.11.2026, решение владельца).
   *  Не задан или true: включено; false — прежний шаг «выберите голос». */
  freeNarrationAutoVoice: z.boolean().optional(),
  /** Рубильник «кнопка «Озвучить этот текст» под длинным сообщением» (23.11.2026). Не задан или false: выключено. */
  freeNarrationOfferButton: z.boolean().optional(),
  /** Рубильник «клон голоса сотрудника в Шабнам» (28.11.2026): продавец присылает 30–60 с своего голоса, Шабнам озвучивает им.
   *  Не задан или false: ВЫКЛЮЧЕНО до живого теста владельца. */
  voiceCloneEnabled: z.boolean().optional(),
  /** Рубильник «Шабнам говорит на языке текущего сообщения» (28.11.2026). Не задан или true: включено; false — язык из состояния диалога, как раньше. */
  shabnamLangAuto: z.boolean().optional(),
  /** Рубильник «живые слова озвучки» (22.11.2026): новые слова шаблона ({объект}, {сколько_комнат}, {метраж}, участок дома
   *  в {сотки}, «ва ним» у половины сотки) работают. По умолчанию ВЫКЛЮЧЕН: пока владелец не утвердил тексты, озвучка
   *  звучит как раньше. Миграция новых текстов (prisma/migrations/*_narration_templates_live, 23.11.2026) включает его сама, вместе с заменой текстов. */
  liveWords: z.boolean().optional(),
  /** Потолок озвучек свободного текста на человека в сутки (по Душанбе); 0 = без ограничения (по умолчанию, 24.11.2026: рабочим не нужен потолок). */
  freeNarrationPerPersonDaily: z.number().int().min(0).max(100).optional(),
  /** Предел знаков одного свободного текста; по умолчанию FREE_NARRATION_DEFAULTS. */
  freeNarrationMaxChars: z.number().int().min(50).max(5000).optional(),
  /** Доля дневного предела озвучки (знаки и озвучки), которую могут выбрать свободные тексты, %; по умолчанию FREE_NARRATION_DEFAULTS. */
  freeNarrationBudgetPercent: z.number().int().min(1).max(100).optional(),
  modelId: z.string().trim().max(100).default(""),
  voices: z.array(narrationVoiceSchema).max(50).default([]),
  /** Рубильник: озвучка сама готовится после создания объекта и после правки его данных. */
  autoGenerate: z.boolean().optional(),
  /** Пауза после последней правки, прежде чем платить за новую озвучку. */
  debounceMinutes: z.number().int().min(0).max(120).optional(),
  /** «▶ Прослушать» в мастере и карточке: новых звуков на человека в сутки (повтор того же бесплатен); по умолчанию 100. */
  narrationListenPerPersonDaily: z.number().int().min(1).max(1000).optional(),
  /** Дневной предел расхода ElevenLabs по Душанбе. Озвучку роликов он НЕ останавливает (владелец 21.11.2026: «не нужно
   *  лимит жёсткий»): сверх предела она идёт, руководству одно уведомление в сутки. 0 — озвучка остановлена совсем. */
  dailyCharLimit: z.number().int().min(0).max(1_000_000).optional(),
  dailyGenerationLimit: z.number().int().min(0).max(1000).optional(),
  templates: z.array(narrationTemplateSchema).max(100).optional(),
  /** Концовки (призыв в конце): выбираются случайно из подходящих по языку и типу объекта. */
  endings: z.array(narrationEndingSchema).max(100).optional(),
  /** Умолчание владельца: язык авто-выбора и запасной шаблон, если подходящих для случайного выбора нет. */
  defaultTemplateId: z.string().trim().max(40).optional(),
  defaultVoiceId: z.string().trim().max(100).optional(),
  /** Рубильник: озвучку на ролик накладывает CRM — монтажёр присылает только ролик без голоса.
   *  С 12.11.2026 по умолчанию ВЫКЛЮЧЕН (решение владельца: «там же музыка есть и громкость»):
   *  монтажёр получает mp3 и вклеивает голос сам, а к готовому ролику присылает тот же ролик
   *  без голоса — из него CRM меняет голос при смене цены. true — прежний порядок 11.11. */
  mixByCrm: z.boolean().optional(),
  /** Рубильник (12.11.2026): озвучка к роликам, которые уже стоят в монтаже, на одобрение владельцу.
   *  По умолчанию ВЫКЛЮЧЕН и сам с автоозвучкой не включается (решение владельца — завтра). */
  backfillMontageQueue: z.boolean().optional(),
  /** УСТАРЕЛО 18.11.2026: «прослушать перед выпуском» убрано — человек слушает озвучку и утверждает один раз,
   *  ролик выходит сразу. Поле остаётся только затем, чтобы старые сохранённые настройки читались; CRM его не смотрит. */
  previewBeforeRepublish: z.boolean().optional(),
  /** Рубильник (18.11.2026, владелец): новая озвучка вышла — старые посты этого объекта CRM снимает сама, в каждой сети
   *  только ПОСЛЕ того, как там вышел новый. По умолчанию ВКЛЮЧЁН; false — старые посты остаются рядом с новыми. */
  removeOldPostsOnNarration: z.boolean().optional(),
  /** Промежуток между роликами после новой озвучки, минуты (18.11.2026): утвердили пять сразу — выходят по очереди
   *  через этот промежуток, а не залпом и не через обычные 90 минут. По умолчанию 15. */
  narrationPublishGapMin: z.number().int().min(5).max(180).optional(),
  /** Рубильник (18.11.2026, «своя музыка при перемонтаже»): у вышедшего ролика нет ролика без голоса, а озвучка
   *  поменялась — CRM снимает со старого ролика весь звук и кладёт случайный трек библиотеки (Настройки → Озвучка)
   *  и новый голос. По умолчанию ВЫКЛЮЧЕН: треки подбирает владелец; выключен или треков нет — монтажёру. */
  ownMusicRemix: z.boolean().optional(),
  /** Когда «своя музыка» включена (ставит сервер при включении, ревью 18.11): сама CRM перемонтирует только
   *  озвучки, одобренные ПОСЛЕ этого момента — без волны перевыпуска старых роликов. Экран это поле не шлёт. */
  ownMusicRemixSince: z.string().datetime().optional(),
  /** Рубильник (26.12.2026): вышедший ролик, в котором голоса CRM не было, перевыпускается по просьбе человека — он
   *  одобрил озвучку, CRM берёт картинку ролика, музыку библиотеки и новый голос. По умолчанию ВКЛЮЧЁН; работает только
   *  вместе со «своей музыкой». Выключен — такой ролик меняет только монтажёр. */
  voicelessRemix: z.boolean().optional(),
  /** Рубильник (28.12.2026): озвучка одобрилась сама (или от имени того, кто просил), и ему одно короткое сообщение в
   *  Telegram «озвучка готова»; если на картинке вышедшего ролика старая цена и он с новым голосом не выйдет, к сообщению
   *  идёт строка про это и кнопка «Перемонтаж». По умолчанию ВКЛЮЧЁН. */
  readyNotice: z.boolean().optional(),
  /** Рубильник (18.11.2026, «изменяемый текст на ролике»): при каждой сборке ролика CRM сама рисует плашку с ценой из
   *  карточки объекта и субтитры по тексту озвучки (lib/video/narrationOverlay.ts). По умолчанию ВЫКЛЮЧЕН. */
  textOverlay: z.boolean().optional(),
  /** Словарь произношения: «слово → как читать» (alias; phoneme — если модель его понимает). Правит
   *  владелец; синхронизация с ElevenLabs — только для моделей из NARRATION_PRONUNCIATION_MODELS. */
  pronunciationRules: z.array(z.object({
    word: z.string().trim().min(1).max(80),
    alias: z.string().trim().max(160).optional(),
    phoneme: z.string().trim().max(160).optional(),
    /** «Проверить носителем»: чтение собрано механически и на слух не проверено (видно в Настройках). */
    needsNative: z.boolean().optional(),
  }).strict()).max(300).optional(),
  /** Общий набор синтеза для всех голосов (12.11.2026). По умолчанию пусто. */
  voiceSettings: narrationVoiceSettingsSchema.optional(),
  /** language_code запроса синтеза по языку шаблона, например { tg: "tg" }. По умолчанию пусто. */
  languageCodes: z.object({ tg: z.string().trim().regex(/^[a-z]{2,3}$/).optional(), ru: z.string().trim().regex(/^[a-z]{2,3}$/).optional() }).strict().optional(),
  /** Словари произношения ElevenLabs (pronunciation_dictionary_locators), до трёх. По умолчанию пусто. */
  pronunciationDictionaries: z.array(narrationPronunciationDictionarySchema).max(3).optional(),
});
const uniqueVoices = (v: { voices: { id: string }[] }) => new Set(v.voices.map((voice) => voice.id)).size === v.voices.length;
const uniqueTemplates = (v: { templates?: { id: string }[] }) => !v.templates || new Set(v.templates.map((t) => t.id)).size === v.templates.length;
const uniqueEndings = (v: { endings?: { id: string }[] }) => !v.endings || new Set(v.endings.map((e) => e.id)).size === v.endings.length;
export const narrationConfigSchema = narrationConfigBase
  .refine(uniqueVoices, "Голоса не должны повторяться")
  .refine(uniqueTemplates, "Коды шаблонов не должны повторяться")
  .refine(uniqueEndings, "Коды концовок не должны повторяться");
/** PUT настроек: поле, которого нет в запросе, остаётся прежним (старый экран не стирает шаблоны).
 *  Умолчания у modelId и voices сняты (25.12.2026): partial() их оставлял, и сохранение без списка голосов
 *  молча очищало голоса. Сторож: apps/api/tests/patch-schemas-no-defaults.unit.test.ts. */
export const narrationConfigPatchSchema = narrationConfigBase
  .extend({ modelId: narrationConfigBase.shape.modelId.unwrap(), voices: narrationConfigBase.shape.voices.unwrap() })
  .partial();
export type NarrationConfig = z.infer<typeof narrationConfigSchema>;

/**
 * ДОБАВКИ К ЗАПРОСУ СИНТЕЗА ElevenLabs — ОДНО МЕСТО (12.11.2026): озвучка объекта и образцы голосов.
 * Имена полей запроса по документации POST /v1/text-to-speech/{voice_id}: voice_settings
 * (stability, similarity_boost, style, speed, use_speaker_boost), language_code,
 * pronunciation_dictionary_locators (pronunciation_dictionary_id, version_id) — сверить с
 * документацией v4 перед тем, как задавать значения. Пустой конфиг — пустой объект: запрос
 * остаётся прежним.
 */
/**
 * Модели, для которых словарь произношения ElevenLabs подтверждён: eleven_v4 — ФАКТ, проверено
 * на API 12.11.2026 (alias и IPA-phoneme подействовали). Других моделей здесь нет, пока не проверены.
 */
export const NARRATION_PRONUNCIATION_MODELS: readonly string[] = ["eleven_v4"];
/** У этих моделей GET /v1/models отдаёт can_use_style=false и can_use_speaker_boost=false
 *  (ФАКТ для eleven_v4, 12.11.2026; v4 Turbo — та же семья, не проверено): поля не отправляем. */
const NARRATION_MODELS_WITHOUT_STYLE: readonly string[] = ["eleven_v4", "eleven_v4_turbo"];
export function narrationPronunciationSupported(modelId: string | null | undefined): boolean {
  return !!modelId && NARRATION_PRONUNCIATION_MODELS.includes(modelId);
}

/**
 * ПРАВИЛО-ЗВУКИ БЕЗ ПРОВЕРКИ НОСИТЕЛЕМ В ElevenLabs НЕ УХОДИТ (20.11.2026, ФАКТ на слух владельца: словарь с такими
 * правилами даёт акцент — «ошёна» звучит как «ашёна», а без словаря eleven_v4 читает таджикский верно). Правило остаётся
 * в CRM, но в озвучку не идёт, пока носитель не снял пометку «проверить носителем». Одно место: этим решением пользуются
 * словарь ElevenLabs (api: lib/narrationPronunciation.ts) и подсказка в Настройках (web).
 */
export function narrationPronunciationRuleHeldBack(rule: { phoneme?: string | null; needsNative?: boolean | null }): boolean {
  return !!rule.phoneme && rule.needsNative === true;
}

export function narrationTtsOptions(config: Pick<NarrationConfig, "voices" | "voiceSettings" | "languageCodes" | "pronunciationDictionaries"> & { modelId?: string }, voiceId: string, lang: NarrationLang | null | undefined): Record<string, unknown> {
  const merged: NarrationVoiceSettings = { ...(config.voiceSettings ?? {}), ...(config.voices.find((v) => v.id === voiceId)?.settings ?? {}) };
  const noStyle = NARRATION_MODELS_WITHOUT_STYLE.includes(config.modelId ?? "");
  const voiceSettings = Object.fromEntries(Object.entries({
    stability: merged.stability, similarity_boost: merged.similarityBoost, style: noStyle ? undefined : merged.style, speed: merged.speed,
    use_speaker_boost: noStyle ? undefined : merged.useSpeakerBoost,
  }).filter(([, v]) => v !== undefined));
  const out: Record<string, unknown> = {};
  if (Object.keys(voiceSettings).length) out.voice_settings = voiceSettings;
  // Язык текста — «tg» или «ru» по шаблону (ФАКТ 12.11.2026: v4 принимает оба); можно переопределить.
  const languageCode = lang ? config.languageCodes?.[lang] ?? lang : undefined;
  if (languageCode) out.language_code = languageCode;
  const dictionaries = narrationPronunciationSupported((config as { modelId?: string }).modelId) ? config.pronunciationDictionaries ?? [] : [];
  if (dictionaries.length) out.pronunciation_dictionary_locators = dictionaries.map((d) => ({ pronunciation_dictionary_id: d.id, ...(d.versionId ? { version_id: d.versionId } : {}) }));
  return out;
}

/** Первичный голос накладывает CRM, только если руководство включило это в настройках озвучки
 *  (12.11.2026: по умолчанию голос вклеивает монтажёр). */
export function narrationMixByCrm(config: Pick<NarrationConfig, "mixByCrm">): boolean {
  return config.mixByCrm === true;
}

/** Цена и субтитры на ролике рисует CRM (18.11.2026): только если руководство включило. */
export function narrationTextOverlay(config: Pick<NarrationConfig, "textOverlay">): boolean {
  return config.textOverlay === true;
}

/**
 * Момент включения «своей музыки» при сохранении настроек (ревью 18.11): включили сейчас — сейчас; уже было
 * включено — прежний момент; выключили — нет момента. Присланное с экрана значение не принимается.
 */
export function ownMusicRemixSinceAfterSave(prev: Pick<NarrationConfig, "ownMusicRemix" | "ownMusicRemixSince">,
  next: Pick<NarrationConfig, "ownMusicRemix">, now: Date): string | undefined {
  if (next.ownMusicRemix !== true) return undefined;
  if (prev.ownMusicRemix === true && prev.ownMusicRemixSince) return prev.ownMusicRemixSince;
  return now.toISOString();
}

/** Своя музыка при перемонтаже (18.11.2026): только если руководство включило. */
export function narrationOwnMusicRemix(config: Pick<NarrationConfig, "ownMusicRemix">): boolean {
  return config.ownMusicRemix === true;
}

/** Перевыпуск ролика без голоса CRM по просьбе человека (26.12.2026): включено, пока не выключили. */
export function narrationVoicelessRemix(config: Pick<NarrationConfig, "voicelessRemix">): boolean {
  return config.voicelessRemix !== false;
}

/** Сообщение «озвучка готова» тому, кто просил (28.12.2026): включено, пока не выключили. */
export function narrationReadyNotice(config: Pick<NarrationConfig, "readyNotice">): boolean {
  return config.readyNotice !== false;
}

/** Снимать старые посты при новой озвучке (18.11.2026): включено, пока не выключили. */
export function narrationRemovesOldPosts(config: Pick<NarrationConfig, "removeOldPostsOnNarration">): boolean {
  return config.removeOldPostsOnNarration !== false;
}
/** Промежуток между роликами после новой озвучки, минуты (18.11.2026): по умолчанию 15. */
export const NARRATION_PUBLISH_GAP_DEFAULT_MIN = 15;
export function narrationPublishGapMin(config: Pick<NarrationConfig, "narrationPublishGapMin">): number {
  return config.narrationPublishGapMin ?? NARRATION_PUBLISH_GAP_DEFAULT_MIN;
}

/**
 * ФРАЗА ОБРАЗЦА ГОЛОСА (11.11.2026, владелец): агент слушает несколько голосов одной и той же
 * фразой и выбирает. Одна константа на язык шаблона; поменяли текст — образцы готовятся заново
 * (кэш по голосу, модели и тексту фразы), старые просто перестают отдаваться.
 */
export const NARRATION_VOICE_SAMPLE_TEXT: Record<NarrationLang, string> = {
  tg: "Ассалому алайкум! Хонаи се ҳуҷра дар ноҳияи Сино. Масоҳаташ ҳаштод метри мураббаъ, ошёнаи панҷум аз нӯҳ. Бо таъмир ва мебел. Наздик мактаб ва бозор ҳаст. Нархаш шаст ҳазор доллар. Фардо ҳам омада дидан мумкин аст. Нависед ё занг занед, хонаро ба шумо нишон медиҳем.",
  ru: "Здравствуйте! Трёхкомнатная квартира в Сино, восемьдесят квадратных метров, пятый этаж из девяти. Ремонт сделан, мебель остаётся. Рядом школа и рынок. Цена шестьдесят тысяч долларов. Посмотреть можно хоть завтра. Пишите или звоните, мы вам всё покажем.",
};
/** Образец, который можно прослушать: голос и язык фразы. */
export type NarrationVoiceSampleRef = { voiceId: string; lang: NarrationLang };

/** Умолчания чисел — не текст владельца, а осторожные пределы до первой настройки. */
/**
 * Модели ElevenLabs с таджикским (tg) — ФАКТ по elevenlabs.io/docs/overview/models и API, 11.11.2026.
 * У eleven_multilingual_v2 и eleven_flash_v2_5 таджикского нет: таджикский шаблон с ними не сохраняется.
 */
export const NARRATION_TAJIK_MODELS = [
  { id: "eleven_v4", label: "Eleven v4: лучше звучит, 0,08 $ за 1000 знаков" },
  { id: "eleven_v4_turbo", label: "Eleven v4 Turbo: быстрее и вдвое дешевле, 0,04 $ за 1000 знаков" },
] as const;
export function narrationModelSupportsTajik(modelId: string | null | undefined): boolean {
  return NARRATION_TAJIK_MODELS.some((m) => m.id === modelId);
}
/** Таджикский шаблон и модель без таджикского не сочетаются. */
export function narrationModelError(config: Pick<NarrationConfig, "modelId" | "templates" | "endings">): string | null {
  if (!config.modelId || narrationModelSupportsTajik(config.modelId)) return null;
  if (![...(config.templates ?? []), ...(config.endings ?? [])].some((t) => t.lang === "tg")) return null;
  return `Модель ${config.modelId} не знает таджикского. Выберите ${NARRATION_TAJIK_MODELS.map((m) => m.id).join(" или ")}.`;
}

export const NARRATION_LIMIT_DEFAULTS = { debounceMinutes: 3, dailyCharLimit: 20_000, dailyGenerationLimit: 40 } as const;
/** Прослушиваний нового звука на человека в сутки по умолчанию (владелец 21.11.2026: предел не должен мешать работе). */
export const NARRATION_LISTEN_PER_PERSON_DEFAULT = 100;
export function narrationListenPerPersonDaily(config: Pick<NarrationConfig, "narrationListenPerPersonDaily">): number {
  return config.narrationListenPerPersonDaily ?? NARRATION_LISTEN_PER_PERSON_DEFAULT;
}
export function narrationLimits(config: Pick<NarrationConfig, "debounceMinutes" | "dailyCharLimit" | "dailyGenerationLimit">) {
  return {
    debounceMs: (config.debounceMinutes ?? NARRATION_LIMIT_DEFAULTS.debounceMinutes) * 60_000,
    dailyChars: config.dailyCharLimit ?? NARRATION_LIMIT_DEFAULTS.dailyCharLimit,
    dailyGenerations: config.dailyGenerationLimit ?? NARRATION_LIMIT_DEFAULTS.dailyGenerationLimit,
  };
}

export type NarrationFacts = {
  type: string; rooms: number | null; areaSqm: string; floor: number | null; totalFloors: number | null; district: string | null;
  /** Цена как хранится в карточке (строка десятичного числа) и её валюта: TJS или USD. */
  price?: string | null; currency?: string | null;
  /** Курс доллара для `{цена}` (21.11.2026). Только для сборки текста: в хэш фактов не входит. */
  usdToTjs?: number | null;
  /** Участок ДОМА в сотках (строка десятичного числа, 21.11.2026): только у HOUSE, для `{сотки}`. У участка (LAND)
   *  сотки считаются из `areaSqm`. Сервер кладёт поле в факты только дому, поэтому у квартир хэш фактов прежний. */
  landSotka?: string | null;
};

/** Прежний текст по фактам — остаётся, пока владелец не завёл ни одного шаблона. */
export function suggestedNarration(facts: NarrationFacts): string {
  const types: Record<string, string> = { APARTMENT: "Квартира", HOUSE: "Дом", LAND: "Участок", COMMERCIAL: "Коммерческое помещение" };
  return [types[facts.type] ?? "Объект недвижимости", facts.rooms ? `${facts.rooms} комнат.` : "", `Площадь ${facts.areaSqm} квадратных метров.`,
    // Этаж без этажности дома (владелец 21.11.2026): «13 из 15» в озвучку не идёт, этажность есть под роликом.
    facts.floor ? `Этаж ${facts.floor}.` : "",
    facts.district ? `Район: ${facts.district}.` : "",
    "Цена и номер телефона указаны в описании под видео. Поделитесь этим видео с теми, кто ищет недвижимость.",
  ].filter(Boolean).join(" ");
}

/**
 * Слова, которые владелец может ставить в шаблон; квадратные скобки — «если есть».
 * 21.11.2026 (владелец: «с первых секунд должно быть ясно, ЧТО продаётся», «хона» размыто, «Комнат: три» — анкета):
 *  {объект} — что продаётся, как говорят в Душанбе: «хонаи чорҳуҷрагӣ», «ҳавлӣ», «қитъаи замин», «ҷои тиҷоратӣ» /
 *             «четырёхкомнатная квартира», «частный дом». Только подлежащим («… фурӯхта мешавад», «Продаётся …»):
 *             изафет к нему не приклеивать (у «ҳавлӣ» он другой), русская форма — именительный падеж.
 *  {сколько_комнат} — число со словом: «шаш ҳуҷра» / «шесть комнат», «две комнаты».
 *  {этажность}, {этажность_род} — ЗАРЕЗЕРВИРОВАНЫ и всегда пусты: этажность дома в озвучке не говорим (решение владельца
 *             21.11.2026, #376); слово оставлено, чтобы тексты с ним читались, скобка «[… {этажность}]» выпадает.
 *  {метраж} — площадь с единицей: «саду бисту панҷ метри мураббаъ» / «сто двадцать один квадратный метр».
 */
export const NARRATION_PLACEHOLDERS = ["вид", "объект", "комнаты", "сколько_комнат", "площадь", "метраж", "сотки", "этаж", "этаж_пор", "этажей", "этажность", "этажность_род", "район", "цена"] as const;

/** Русское «доллар / доллара / долларов» по числу. */
function rubPlural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
/**
 * Цена для озвучки В СОМОНИ (21.11.2026) — число; null — цену говорить нельзя (доллары без курса).
 * Сомони карточки — как есть; доллары — общим правилом `convertToTjs`, округлённые до тысячи:
 * сумма по курсу дня точной не бывает, а «сто сорок четыре сомони» в конце только мешают слушать.
 */
export function narrationSpokenPriceTjs(price: string | null | undefined, currency: string | null | undefined, usdToTjs?: number | null): number | null {
  // Одно число на голос, монтажёра, обложку и плашку — `propertyPriceTjs` (ревью #348).
  return propertyPriceTjs(price, currency, usdToTjs);
}
/** Почему `{цена}` не прозвучит (для журнала): NO_RATE — доллары без курса; CURRENCY_SUSPECT — валюта карточки похожа на перепутанную. */
export function narrationPriceProblem(facts: NarrationFacts): "NO_RATE" | "CURRENCY_SUSPECT" | null {
  if (!facts.price || !(Number(facts.price) > 0)) return null;
  if (apartmentPriceCurrencySuspect({ type: facts.type, price: facts.price, currency: facts.currency, areaSqm: facts.areaSqm })) return "CURRENCY_SUSPECT";
  if (facts.currency === "USD" && narrationSpokenPriceTjs(facts.price, facts.currency, facts.usdToTjs) === null) return "NO_RATE";
  return null;
}
/** Цена для озвучки: словами на обоих языках (17.11.2026: «цифры всегда буквами»), только сомони; нет цены — «договорная»;
 *  сказать нельзя (нет курса, валюта под сомнением) — пусто, и предложение с {цена} выпадает. */
export function narrationPriceWords(facts: NarrationFacts, lang: NarrationLang): string {
  if (!facts.price || !(Number(facts.price) > 0)) return lang === "tg" ? "бо мувофиқа" : "договорная";
  if (narrationPriceProblem(facts)) return "";
  const value = narrationSpokenPriceTjs(facts.price, facts.currency, facts.usdToTjs);
  if (value === null) return "";
  return lang === "tg" ? `${tajikCardinal(value)} сомонӣ` : `${numberToWords(value, "ru")} сомони`;
}
/**
 * СТОРОЖ ВАЛЮТЫ В ТЕКСТЕ ОЗВУЧКИ (21.11.2026): доллары в ElevenLabs не уходят ни из шаблона, ни из текста,
 * который агент написал руками. Второй слой к `narrationPriceWords` (запрет «никогда» — правилом и кодом).
 */
// Без взгляда назад (Safari < 16.4 его не знает, сторож noRegexLookbehind): «usd»/«usdt» отдельным словом латиницы.
// «долл» ловит и «доллар», и «долл.» без точки; «долар» — частая опечатка; «у.е.» — «условные единицы» (ревью #348).
const DOLLAR_WORDS = /долл|долар|dollar|\$|(?:^|[^a-z])usdt?(?:[^a-z]|$)|бакс|у\.\s?е\./iu;
/** `template` — текст шаблона или концовки в Настройках: там цену подставляет {цена}. Свой текст агента — без {цена}. */
export function narrationCurrencyError(text: string, opts: { template?: boolean } = {}): string | null {
  if (!DOLLAR_WORDS.test(text)) return null;
  return opts.template
    ? "Цену в озвучке говорим только в сомони: уберите доллары из текста, цену подставит {цена}"
    : "Цену в озвучке говорим только в сомони: уберите доллары или напишите цену в сомони словами";
}
const TYPE_WORDS: Record<NarrationLang, Record<string, string>> = {
  tg: { APARTMENT: "квартира", HOUSE: "ҳавлӣ", LAND: "замин", COMMERCIAL: "ҷои тиҷоратӣ" },
  ru: { APARTMENT: "квартира", HOUSE: "дом", LAND: "участок", COMMERCIAL: "коммерческое помещение" },
};

function spokenNumber(value: number | null, lang: NarrationLang, ordinal = false): string {
  if (value === null || !Number.isFinite(value) || value <= 0) return "";
  const whole = Math.round(value);
  // Русский тоже словами (17.11.2026, владелец: «цифры всегда буквами, ИИ не справляется»).
  if (lang === "ru") return ordinal ? russianOrdinal(whole) : numberToWords(whole, "ru");
  return ordinal ? tajikOrdinal(whole) : tajikCardinal(whole);
}

/**
 * {сотки} (владелец 17.11.2026: участок называем в сотках, а не в метрах). Только у участка:
 * его площадь в карточке считается из соток (1 сотка = 100 м², `propertyWizardDraft`), поэтому
 * факты озвучки не меняются и старые версии не становятся «устаревшими». Значение уже с единицей:
 * целые сотки — «шаш сотиқ» / «6 соток»; дробные (650 м²) сказать сотками без ошибки нельзя,
 * тогда метры — «шашсаду панҷоҳ метри мураббаъ». Не участок или нет площади — пусто, и фраза
 * в квадратных скобках выпадает.
 */
export function narrationLandAreaWords(type: string, areaSqm: number | null, lang: NarrationLang, live = false): string {
  if (type !== "LAND") return "";
  return narrationSotkaWords(areaSqm, lang, live);
}

/**
 * Площадь земли словами (21.11.2026, общее для участка и двора дома): целые сотки — «панҷ сотиқ» / «пять соток»;
 * ровно половина — «се ва ним сотиқ», «якуним сотиқ» / «три с половиной сотки», «полторы сотки» (так говорят
 * в объявлениях; только при `halves`, то есть при включённых живых словах — иначе, как до 21.11, метрами);
 * другая дробь — метрами, сотками её без ошибки не сказать. Нет площади — пусто.
 */
export function narrationSotkaWords(areaSqm: number | null, lang: NarrationLang, halves = true): string {
  if (areaSqm === null || !Number.isFinite(areaSqm) || areaSqm <= 0) return "";
  const whole = Math.round(areaSqm);
  const sotki = Math.floor(whole / 100);
  if (whole % 100 === 0) {
    return lang === "tg" ? `${tajikCardinal(sotki)} сотиқ` : `${numberToWords(sotki, "ru", { feminine: true })} ${rubPlural(sotki, "сотка", "сотки", "соток")}`;
  }
  if (halves && whole % 100 === 50 && sotki >= 1) {
    if (lang === "tg") return sotki === 1 ? "якуним сотиқ" : `${tajikCardinal(sotki)} ва ним сотиқ`;
    return sotki === 1 ? "полторы сотки" : `${numberToWords(sotki, "ru", { feminine: true })} с половиной ${rubPlural(sotki, "сотки", "сотки", "соток")}`;
  }
  return narrationAreaWords(whole, lang);
}

/** {метраж}: «саду бисту панҷ метри мураббаъ» / «сто двадцать один квадратный метр» (русский — с согласованием). */
export function narrationAreaWords(areaSqm: number | null, lang: NarrationLang): string {
  if (areaSqm === null || !Number.isFinite(areaSqm) || areaSqm <= 0) return "";
  const whole = Math.round(areaSqm);
  return lang === "tg" ? `${tajikCardinal(whole)} метри мураббаъ` : `${numberToWords(whole, "ru")} ${rubPlural(whole, "квадратный метр", "квадратных метра", "квадратных метров")}`;
}

/** Сколько комнат в названии квартиры одним словом бывает (дальше — «бисёрҳуҷрагӣ» / «многокомнатная»). */
const NAMED_ROOMS_MAX = 10;
const RU_ROOMS_STEM = ["", "одно", "двух", "трёх", "четырёх", "пяти", "шести", "семи", "восьми", "девяти", "десяти"];

/**
 * {объект} — ЧТО продаётся, как называют в Душанбе (21.11.2026, разбор владельца по объекту 217: «хона» размыто —
 * квартира, частный дом или комната). Квартира — форматом: «хонаи чорҳуҷрагӣ» / «четырёхкомнатная квартира»;
 * частный дом — «ҳавлӣ» / «частный дом»; участок — «қитъаи замин» / «земельный участок»; коммерция — «ҷои
 * тиҷоратӣ» / «коммерческое помещение». Комнат нет — просто «квартира» (так говорят и по-таджикски).
 */
export function narrationObjectWords(type: string, rooms: number | null, lang: NarrationLang): string {
  const n = rooms !== null && Number.isFinite(rooms) ? Math.round(rooms) : 0;
  if (type === "APARTMENT") {
    if (n < 1) return "квартира";
    if (lang === "tg") return n > NAMED_ROOMS_MAX ? "хонаи бисёрҳуҷрагӣ" : `хонаи ${tajikCardinal(n)}ҳуҷрагӣ`;
    return n > NAMED_ROOMS_MAX ? "многокомнатная квартира" : `${RU_ROOMS_STEM[n]}комнатная квартира`;
  }
  const names: Record<NarrationLang, Record<string, string>> = {
    tg: { HOUSE: "ҳавлӣ", LAND: "қитъаи замин", COMMERCIAL: "ҷои тиҷоратӣ" },
    ru: { HOUSE: "частный дом", LAND: "земельный участок", COMMERCIAL: "коммерческое помещение" },
  };
  return names[lang][type] ?? "";
}

/** {сколько_комнат}: «шаш ҳуҷра» / «шесть комнат», «две комнаты», «одна комната». */
export function narrationRoomsWords(rooms: number | null, lang: NarrationLang): string {
  if (rooms === null || !Number.isFinite(rooms) || rooms < 1) return "";
  const n = Math.round(rooms);
  return lang === "tg" ? `${tajikCardinal(n)} ҳуҷра` : `${numberToWords(n, "ru", { feminine: true })} ${rubPlural(n, "комната", "комнаты", "комнат")}`;
}

/**
 * `live` — рубильник «живые слова озвучки» (`liveWords` в настройках озвучки, по умолчанию ВЫКЛ, пока владелец не утвердил
 * тексты). Выключен: новые слова ({объект}, {сколько_комнат}, {метраж}) пустые, у дома {сотки} пусто, половина сотки —
 * метрами; то есть ровно как до 21.11.2026.
 */
function placeholderValues(facts: NarrationFacts, lang: NarrationLang, live: boolean): Record<string, string> {
  const area = Number(facts.areaSqm);
  const landSotka = facts.landSotka === null || facts.landSotka === undefined || facts.landSotka === "" ? NaN : Number(facts.landSotka);
  return {
    вид: TYPE_WORDS[lang][facts.type] ?? (lang === "tg" ? "объект" : "объект"),
    объект: live ? narrationObjectWords(facts.type, facts.rooms, lang) : "",
    комнаты: spokenNumber(facts.rooms, lang),
    сколько_комнат: live ? narrationRoomsWords(facts.rooms, lang) : "",
    площадь: spokenNumber(Number.isFinite(area) ? area : null, lang),
    метраж: live ? narrationAreaWords(Number.isFinite(area) ? area : null, lang) : "",
    // Участок: из площади объекта; дом: из участка дома (сотки × 100 = м²). У квартиры и коммерции пусто.
    сотки: facts.type === "HOUSE"
      ? (live ? narrationSotkaWords(Number.isFinite(landSotka) ? Math.round(landSotka * 100) : null, lang) : "")
      : narrationLandAreaWords(facts.type, Number.isFinite(area) ? area : null, lang, live),
    этаж: spokenNumber(facts.floor, lang),
    этаж_пор: spokenNumber(facts.floor, lang, true),
    // Этажность дома в озвучке НЕ говорим (владелец 21.11.2026: «13 этаж из 15» не надо, «просто этаж сказать»; остальное
    // есть под роликом). Слова остаются в списке, чтобы старые шаблоны из Настроек читались; значение всегда пустое,
    // обороты вокруг {этажей} снимает `withoutTotalFloors`, а скобка «[… {этажность}]» с пустым словом выпадает сама.
    этажей: "",
    этажность: "",
    этажность_род: "",
    район: facts.district?.trim() ?? "",
    // Нет цены — «договорная»; цену сказать нельзя (доллары без курса, перепутанная валюта) — пусто,
    // и предложение с {цена} выпадает целиком (renderNarrationTemplate).
    цена: narrationPriceWords(facts, lang),
  };
}

/**
 * СТОРОЖ ТЕКСТА ШАБЛОНА И КОНЦОВКИ при сохранении (16.11.2026, правила владельца для роликов):
 * неизвестные слова в {…}, скобки, длинное тире, цифры (числа пишем словами; внутри {…} не считаем,
 * цифры подставляет само слово; для русского текста цифры допустимы — озвучка читает их верно),
 * «Direct» латиницей (надо «Директ») и слово «брон». Одно место для шаблонов и концовок.
 */
export function narrationTemplateStructureError(text: string): string | null {
  for (const match of text.matchAll(/\{([^{}]*)\}/gu)) {
    if (!(NARRATION_PLACEHOLDERS as readonly string[]).includes(match[1])) return `Неизвестное слово {${match[1]}}. Можно: ${NARRATION_PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}`;
  }
  let depth = 0;
  for (const ch of text) {
    if (ch === "[") depth++;
    if (ch === "]" && --depth < 0) return "Лишняя закрывающая скобка ]";
  }
  if (depth !== 0) return "Не закрыта квадратная скобка [";
  if (/[—–]/u.test(text)) return "Уберите длинное тире: в тексте для клиентов его не пишем";
  return null;
}
/** Новые правила владельца 16.11.2026: цифры, «Direct», «брон». Применяются только к новым и изменённым текстам. */
export function narrationTemplateRulesError(text: string, lang?: NarrationLang): string | null {
  // 17.11.2026: и в русском (владелец: «цифры всегда буквами, ИИ не справляется»).
  if (/\p{Nd}/u.test(text.replace(/\{[^{}]*\}/gu, ""))) return lang === "ru"
    ? "Цифры в тексте не пишем: числа только словами, например «три», а не «3». Цифры из объекта подставляют слова в фигурных скобках"
    : "В таджикском тексте цифры не пишем: числа только словами, например «се», а не «3». Цифры из объекта подставляют слова в фигурных скобках";
  if (/direct/iu.test(text)) return "Слово Direct пишем по-русски: «Директ». Латиницей озвучка прочтёт его неверно";
  if (/брон/iu.test(text)) return "Слово «брон» в текстах озвучки не используем: замените, например, на «вақт интихоб кунед»";
  return narrationCurrencyError(text, { template: true });
}
/** Все проверки сразу (новый или изменённый текст шаблона и концовки). */
export function narrationTemplateError(text: string, lang?: NarrationLang): string | null {
  return narrationTemplateStructureError(text) ?? narrationTemplateRulesError(text, lang);
}

/**
 * Тег голоса v4 вроде «[excited]» (12.11.2026): латиница в квадратных скобках остаётся в тексте
 * как есть, а не считается фрагментом «если есть». В стартовые шаблоны теги не ставим — в
 * таджикском не проверены; владелец может вписать сам.
 */
const VOICE_TAG = /^\[[a-z][a-z ]{0,30}\]/u;
export function isNarrationVoiceTagAt(text: string, index: number): number {
  const m = VOICE_TAG.exec(text.slice(index, index + 34));
  return m ? m[0].length : 0;
}

/** Фрагмент `[ ... ]` выпадает целиком, если в нём есть пустое слово. Скобки вкладываются. */
function renderSegment(text: string, values: Record<string, string>): { out: string; missing: boolean } {
  let out = "", missing = false, i = 0;
  while (i < text.length) {
    const ch = text[i];
    const tag = ch === "[" ? isNarrationVoiceTagAt(text, i) : 0;
    if (tag) { out += text.slice(i, i + tag); i += tag; continue; }
    if (ch === "[") {
      let depth = 1, j = i + 1;
      while (j < text.length && depth) { if (text[j] === "[") depth++; else if (text[j] === "]") depth--; j++; }
      const inner = renderSegment(text.slice(i + 1, j - 1), values);
      if (!inner.missing) out += inner.out;
      i = j;
      continue;
    }
    if (ch === "{") {
      const end = text.indexOf("}", i);
      const value = values[text.slice(i + 1, end)] ?? "";
      if (!value) missing = true;
      out += value;
      i = end + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return { out, missing };
}

/** Предложение, где слово `token` («{цена}») стоит вне скобок, выпадает целиком (иначе «Нархаш .»). */
function dropSentencesWith(text: string, token: string): string {
  // Предложения режутся только вне [ ]: фрагмент «если есть» с {цена} выпадет и сам (renderSegment).
  const sentences: Array<{ text: string; price: boolean }> = [];
  let current = "", price = false, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "[") depth++;
    else if (ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && text.startsWith(token, i)) price = true;
    current += ch;
    // Конец предложения: «.!?» вне скобок или «[…предложение.]» — скобка, закрывшая целое предложение.
    const ends = /[.!?]/u.test(ch) || (ch === "]" && /[.!?]/u.test(text[i - 1] ?? ""));
    if (depth === 0 && ends && /\s/u.test(text[i + 1] ?? " ")) {
      sentences.push({ text: current, price });
      current = ""; price = false;
    }
  }
  if (current.trim()) sentences.push({ text: current, price });
  return sentences.filter((s) => !s.price).map((s) => s.text.trim()).join(" ");
}
/**
 * ЭТАЖНОСТЬ ДОМА В ОЗВУЧКЕ НЕ ГОВОРИМ (владелец 21.11.2026, ролик №219: «ошёнаи сенздаҳуми бинои чордаҳ ошёна» — «просто
 * этаж сказать и всё»). Шаблоны из Настроек не правим (данные прода): оборот вокруг {этажей} снимается при сборке текста,
 * и фраза остаётся грамотной: «ошёнаи {этаж_пор}и бинои {этажей} ошёна ҷойгир аст» → «ошёнаи {этаж_пор} ҷойгир аст»
 * (изафет «-и» перед снятым словом уходит вместе с ним), «{этаж_пор} этаж из {этажей}» → «{этаж_пор} этаж».
 * Что осталось с {этажей} (фраза только про этажность дома: «Хона {этажей} ошёна дорад») — предложение выпадает целиком.
 */
export function withoutTotalFloors(text: string): string {
  if (!text.includes("{этажей}")) return text;
  const gap = String.raw`[ \u00a0]`;
  const stripped = text
    // tg: «{этаж_пор}и бинои {этажей} ошёна», «{этаж}ум бинои {этажей}-ошёна»
    .replace(new RegExp(String.raw`(\{этаж(?:_пор)?\}(?:ум|юм)?)и?${gap}+(?:бинои|иморати|бино|ҳавлии|хонаи)${gap}+\{этажей\}[ \u00a0-]*ошёна(?:гӣ|и|ӣ)?`, "giu"), "$1")
    // tg: «ошёнаи {этаж_пор} аз {этажей}» и «аз {этажей} ошёна»
    .replace(new RegExp(String.raw`${gap}+аз${gap}+\{этажей\}(?:[ \u00a0-]*ошёна(?:гӣ|и|ӣ)?)?`, "giu"), "")
    // ru: «этаж из {этажей}», «из {этажей} этажей»
    .replace(new RegExp(String.raw`${gap}+из${gap}+\{этажей\}(?:[ \u00a0-]+этаж\p{L}*)?`, "giu"), "")
    // ru: «в {этажей}-этажном доме»
    .replace(new RegExp(String.raw`,?${gap}+(?:в|на)${gap}+\{этажей\}[ \u00a0-]*этажн\p{L}*(?:${gap}+(?:доме|здании|комплексе|новостройке|бизнес-центре|многоэтажке))?`, "giu"), "");
  return stripped.includes("{этажей}") ? dropSentencesWith(stripped, "{этажей}") : stripped;
}
/** Сторож сохранения шаблона в Настройках: {этажей} в новый или изменённый текст озвучки не принимаем. */
export function narrationTotalFloorsError(text: string): string | null {
  return /\{этажей\}|\{этажность(?:_род)?\}/u.test(text)
    ? "Этажность дома в озвучке не называем: скажите только этаж ({этаж_пор}), остальное есть под роликом. Уберите {этажей} и {этажность} вместе с оборотом вокруг них"
    : null;
}
/** Слова, которые звучат только при включённых «Живых словах» (config.liveWords); выключены — подставляется пустое. */
export const NARRATION_LIVE_PLACEHOLDERS = ["объект", "сколько_комнат", "метраж"] as const;
/**
 * Сторож сохранения при ВЫКЛЮЧЕННЫХ «Живых словах» (ревью #363): слово из NARRATION_LIVE_PLACEHOLDERS вне квадратных скобок
 * прозвучало бы пустым и порвало фразу («Дар ноҳияи Сино фурӯхта мешавад»). В скобках — можно: фрагмент «если есть» выпадет
 * целиком. Проверяются все тексты, не только изменённые: так звучит каждый из них, пока рубильник выключен.
 */
export function narrationLiveWordsError(text: string): string | null {
  let depth = 0, outside = "";
  for (const ch of text) {
    if (ch === "[") depth++;
    else if (ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0) outside += ch;
  }
  const used = NARRATION_LIVE_PLACEHOLDERS.filter((word) => outside.includes(`{${word}}`));
  return used.length
    ? `${used.map((w) => `{${w}}`).join(", ")} звучит только при включённых «Живых словах» (Настройки → Озвучка). Включите «Живые слова» или поставьте это слово в квадратные скобки`
    : null;
}
export function renderNarrationTemplate(template: Pick<NarrationTemplate, "text" | "lang">, facts: NarrationFacts, live = false): string {
  const values = placeholderValues(facts, template.lang, live);
  const source = withoutTotalFloors(template.text);
  const { out } = renderSegment(values.цена ? source : dropSentencesWith(source, "{цена}"), values);
  return out
    .replace(/[ \t]+/gu, " ")
    .replace(/ +([.,!?])/gu, "$1")
    .replace(/([.,!?])(?=[\p{L}])/gu, "$1 ")
    .replace(/(^|[.!?]\s+)(\p{Ll})/gu, (_m, lead: string, letter: string) => lead + letter.toLocaleUpperCase("ru"))
    .trim();
}

/** Шаблон по коду, иначе выбранный владельцем по умолчанию, иначе первый таджикский. */
export function pickNarrationTemplate(config: Pick<NarrationConfig, "templates" | "defaultTemplateId">, templateId?: string | null): NarrationTemplate | null {
  const templates = config.templates ?? [];
  return templates.find((t) => t.id === templateId)
    ?? templates.find((t) => t.id === config.defaultTemplateId)
    ?? templates.find((t) => t.lang === "tg")
    ?? templates[0]
    ?? null;
}

/**
 * ЕДИНАЯ точка: текст озвучки из данных объекта для мастера CRM, Шабнам и сервера.
 * Текст = основная часть шаблона + концовка по её коду (16.11.2026). Здесь НЕТ случайности: код концовки
 * уже выбран (`chooseNarration`) и хранится в версии озвучки, поэтому повторная сборка того же текста
 * (сверка «текст версии = шаблон по её фактам») всегда даёт то же самое. Нет кода или концовки другого
 * языка — текст без концовки (так выглядят все версии, сделанные до 16.11.2026).
 */
export function narrationDraftText(config: Pick<NarrationConfig, "templates" | "defaultTemplateId" | "endings" | "liveWords">, facts: NarrationFacts, templateId?: string | null, endingId?: string | null): { text: string; templateId: string | null; endingId: string | null; lang: NarrationLang } {
  const template = pickNarrationTemplate(config, templateId);
  if (!template) return { text: suggestedNarration(facts), templateId: null, endingId: null, lang: "ru" };
  const ending = endingId ? (config.endings ?? []).find((e) => e.id === endingId && e.lang === template.lang) ?? null : null;
  const live = config.liveWords === true;
  const body = renderNarrationTemplate(template, facts, live);
  const tail = ending ? renderNarrationTemplate(ending, facts, live) : "";
  return { text: tail ? `${body} ${tail}` : body, templateId: template.id, endingId: ending?.id ?? null, lang: template.lang };
}

/** Языки, на которых у владельца есть хотя бы один шаблон, в постоянном порядке (сначала таджикский). */
export function narrationTemplateLangs(templates: readonly Pick<NarrationTemplate, "lang">[]): NarrationLang[] {
  return NARRATION_LANGS.filter((lang) => templates.some((t) => t.lang === lang));
}

/**
 * СЛУЧАЙНЫЙ ВЫБОР БЕЗ ПОВТОРА (16.11.2026, владелец: «через одно ядро», «в случайном порядке»).
 * Всё, что выбирает шаблон или концовку само, — мастер CRM, карточка, Шабнам, автоозвучка — идёт через
 * `chooseNarration`. Случайность живёт ТОЛЬКО здесь и только в момент выбора; дальше версия озвучки хранит
 * коды, и текст собирается по ним детерминированно (`narrationDraftText`).
 */
export type NarrationRandom = () => number;
type TypedItem = { propertyTypes?: readonly string[] | undefined };

/** Подходит ли шаблон или концовка объекту такого типа. Нет типов у шаблона или тип объекта неизвестен: подходит. */
export function narrationFitsType(item: TypedItem, type: string | null | undefined): boolean {
  return !item.propertyTypes?.length || !type || item.propertyTypes.includes(type);
}
function pickOne<T>(items: readonly T[], random: NarrationRandom): T | null {
  return items.length ? items[Math.min(items.length - 1, Math.floor(random() * items.length))]! : null;
}
/** Из подходящих берём случайный, не равный `excludeId`; если кроме него ничего нет, он же. */
function pickAvoiding<T extends { id: string }>(candidates: readonly T[], excludeId: string | null | undefined, random: NarrationRandom): T | null {
  const others = candidates.filter((c) => c.id !== excludeId);
  return pickOne(others.length ? others : candidates, random);
}

/** Шаблоны для ручного выбора: язык и тип подходят, в том числе «только вручную». */
export function narrationVariants<T extends Pick<NarrationTemplate, "lang"> & TypedItem>(templates: readonly T[], lang: NarrationLang, type: string | null | undefined): T[] {
  return templates.filter((t) => t.lang === lang && narrationFitsType(t, type));
}

/** Язык автовыбора: язык шаблона по умолчанию у владельца, иначе таджикский, иначе первый имеющийся. */
export function narrationAutoLang(config: Pick<NarrationConfig, "templates" | "defaultTemplateId">): NarrationLang | null {
  const templates = config.templates ?? [];
  return templates.find((t) => t.id === config.defaultTemplateId)?.lang ?? (templates.some((t) => t.lang === "tg") ? "tg" : templates[0]?.lang ?? null);
}

export type NarrationChoiceInput = {
  /** Выбор человека (кнопка, мастер): уважается всегда. */
  templateId?: string | null; endingId?: string | null;
  /** Что у объекта уже стоит (его прошлая версия): остаётся, пока подходит типу; новый случайный выбор его не повторяет. */
  previous?: { templateId?: string | null; endingId?: string | null } | null;
  /** Чего избегать у НОВОГО объекта: прошлый выбор сотрудника. Не «остаётся», а только исключается из случайного выбора. */
  avoid?: { templateId?: string | null; endingId?: string | null } | null;
  /** «Другой шаблон»: и шаблон, и концовка новые случайные, не равные прошлым. */
  reroll?: boolean;
  /** Явно «без концовки» (клиент прислал готовый текст или выбрал без неё): концовка не подставляется. */
  noEnding?: boolean;
  /** Язык случайного выбора (кнопка выбора языка); без него: язык прошлого шаблона, иначе умолчание владельца. */
  lang?: NarrationLang;
  random?: NarrationRandom;
};
/**
 * Какой шаблон и какую концовку поставить объекту. Порядок:
 *  1. Человек выбрал шаблон: он (и выбранная концовка, иначе прошлая, если подходит, иначе случайная).
 *  2. Есть прошлый шаблон объекта и он подходит типу: остаётся тем же, вместе с прошлой концовкой. Смена цены
 *     даёт тот же текст с новой ценой, а не новую случайность.
 *  3. Иначе случайный шаблон языка (язык прошлого, иначе `narrationAutoLang`) из подходящих по типу и не «только
 *     вручную», не равный прошлому; концовка так же случайная и не равная прошлой.
 * Шаблон «только вручную» (прежние стартовые, со своим призывом внутри) концовку не получает, пока её не выбрали.
 * Нет подходящих для случайного выбора: запасной шаблон по умолчанию (`pickNarrationTemplate`).
 */
export function chooseNarration(config: Pick<NarrationConfig, "templates" | "endings" | "defaultTemplateId">, type: string | null | undefined, input: NarrationChoiceInput = {}): { templateId: string | null; endingId: string | null } {
  const templates = config.templates ?? [];
  const endings = config.endings ?? [];
  const random = input.random ?? Math.random;
  const prevTemplate = templates.find((t) => t.id === input.previous?.templateId) ?? null;
  const prevEnding = endings.find((e) => e.id === input.previous?.endingId) ?? null;
  const avoidTemplate = templates.find((t) => t.id === input.avoid?.templateId) ?? null;
  const avoidEnding = endings.find((e) => e.id === input.avoid?.endingId) ?? null;
  const chosen = templates.find((t) => t.id === input.templateId) ?? null;
  let template: NarrationTemplate | null = chosen;
  let reused = false;
  if (!template && !input.reroll && prevTemplate && narrationFitsType(prevTemplate, type) && (!input.lang || prevTemplate.lang === input.lang)) { template = prevTemplate; reused = true; }
  if (!template) {
    const lang = input.lang ?? prevTemplate?.lang ?? avoidTemplate?.lang ?? narrationAutoLang(config);
    const exclude = prevTemplate?.id ?? avoidTemplate?.id;
    // Сначала обычные шаблоны языка и типа; нет их (например, русские только «вручную») — «вручную» того же языка и типа;
    // потом любой шаблон языка; запасной по умолчанию лишь когда языка нет вовсе.
    template = pickAvoiding(templates.filter((t) => t.lang === lang && !t.manualOnly && narrationFitsType(t, type)), exclude, random)
      ?? pickAvoiding(templates.filter((t) => t.lang === lang && narrationFitsType(t, type)), exclude, random)
      ?? pickAvoiding(templates.filter((t) => t.lang === lang), exclude, random)
      ?? pickNarrationTemplate(config, null);
  }
  if (!template) return { templateId: null, endingId: null };
  if (input.noEnding) return { templateId: template.id, endingId: null };
  const sameLang = endings.filter((e) => e.lang === template!.lang);
  const picked = sameLang.find((e) => e.id === input.endingId);
  if (picked) return { templateId: template.id, endingId: picked.id };
  if (template.manualOnly) return { templateId: template.id, endingId: null };
  const keep = !input.reroll && (!!chosen || reused) && prevEnding && prevEnding.lang === template.lang && narrationFitsType(prevEnding, type) ? prevEnding : null;
  const ending = keep ?? pickAvoiding(sameLang.filter((e) => narrationFitsType(e, type)), prevEnding?.id ?? avoidEnding?.id, random);
  return { templateId: template.id, endingId: ending?.id ?? null };
}

/** Голос по умолчанию: выбранный владельцем, иначе первый в списке. */
export function pickNarrationVoice(config: Pick<NarrationConfig, "voices" | "defaultVoiceId">, voiceId?: string | null): string | null {
  return config.voices.find((v) => v.id === voiceId)?.id ?? config.voices.find((v) => v.id === config.defaultVoiceId)?.id ?? config.voices[0]?.id ?? null;
}

/**
 * Что уходит в ElevenLabs: таджикские цифры (агент мог вписать «3 ҳуҷра»)
 * превращаются в слова тем же модулем, что и голос Шабнам. Не получилось
 * (дата, дробь) — текст остаётся как есть, агент услышит и поправит.
 */
export function narrationSpeechText(script: string, lang: NarrationLang | null | undefined): string {
  // Произношение (CRM → «сиарэм») — здесь же: от этого текста считаются знаки, отпечаток звука и сам синтез.
  const spoken = applySpokenPronunciation(script);
  if (lang === "ru") return russianSpeechNumbers(spoken) ?? spoken;
  if (lang !== "tg") return spoken;
  return tajikSpeechNumbers(spoken) ?? spoken;
}

export const narrationDraftSchema = z.object({
  expectedRevision: z.number().int().min(0), requestKey: z.string().uuid(),
  script: z.string().trim().min(10).max(5000).optional(),
  voiceId: z.string().trim().max(100).optional(),
  templateId: z.string().trim().max(40).optional(),
  /** null — «без концовки» (клиент всегда присылает то, что показал); нет поля — решает сервер. */
  endingId: z.string().trim().max(40).nullable().optional(),
  /** Агент правит текст или голос и сразу просит новое аудио (только при включённой автоозвучке). */
  generate: z.boolean().optional(),
  /** Прослушал этот текст и голос кнопкой «▶ Прослушать» (21.11.2026): совпало — звук берётся без второй оплаты. */
  listenId: z.string().uuid().optional(),
});
/** Выбор агента в конце мастера (CRM и Шабнам): одно поле запроса создания объекта. */
export const narrationWizardChoiceSchema = z.object({
  /** «Без озвучки» (12.11.2026): ничего не генерируется и не тратится, монтажёру пометка. */
  none: z.literal(true).optional(),
  script: z.string().trim().min(10).max(5000).optional(),
  templateId: z.string().trim().max(40).optional(),
  endingId: z.string().trim().max(40).optional(),
  /** Шаблон и концовку мастер предвыбрал случайно, агент их не трогал: «последним выбором» они не становятся. */
  autoPicked: z.literal(true).optional(),
  voiceId: z.string().trim().max(100).optional(),
  /**
   * Сотрудник прослушал озвучку прямо в мастере (21.11.2026, владелец: «разве недостаточно, что выбрали озвучку?»).
   * Сервер сам сверяет, что текст и голос версии совпали с прослушанным, и только тогда берёт этот звук готовым и
   * одобренным (apps/api lib/narrationListen.ts). Не совпали — обычный путь: озвучка готовится и ждёт одобрения.
   */
  listenId: z.string().uuid().optional(),
});
export type NarrationWizardChoice = z.infer<typeof narrationWizardChoiceSchema>;
/** «▶ Прослушать» в мастере: текст, голос и язык ровно так, как их видит сотрудник. */
export const narrationListenRequestSchema = z.object({
  script: z.string().trim().min(10).max(5000),
  voiceId: z.string().trim().min(1).max(100),
  lang: z.enum(["tg", "ru"]),
  price: z.number().positive().optional(),
  currency: z.enum(["USD", "TJS"]).optional(),
}).strict();
export type NarrationListenRequest = z.infer<typeof narrationListenRequestSchema>;
/** Ответ «▶ Прослушать»: id звука (уходит в запрос создания как listenId) и ссылка на файл; cached — без оплаты. */
export type NarrationListenResult = { id: string; fileUrl: string; cached: boolean };
/** Карточка объекта: «Без озвучки» / «Включить озвучку». */
export const narrationModeSchema = z.object({ off: z.boolean() }).strict();
export const narrationActionSchema = z.object({ expectedRevision: z.number().int().positive(), confirmed: z.literal(true) });
export const narrationHandoffSchema = narrationActionSchema.extend({
  audioReviewed: z.literal(true),
  requestKey: z.string().uuid(), mode: z.enum(["AUDIO_ONLY", "WITH_SOURCES"]), editorId: z.string().uuid().optional(),
});
export type PropertyNarrationItem = {
  id: string; revision: number; script: string; voiceId: string | null; status: string;
  approvedAt: string | null; stale: boolean; hasAudio: boolean; errorCode: string | null; createdAt: string;
  canReconcile?: boolean;
  source?: string; templateId?: string | null; endingId?: string | null; language?: string | null; generateAfter?: string | null;
  /** Настоящая длина готового голоса, секунды (18.11.2026): есть — кнопку «Утвердить» решает она, а не оценка по тексту. */
  audioSec?: number | null;
  /** Только у последней версии: ждёт утверждения человеком (не утверждена или утверждена самой CRM на вышедшем ролике). */
  awaitsHuman?: boolean;
  /** Когда ElevenLabs начал озвучивать эту версию (20.11.2026): «идёт N мин» в карточке считается от него. */
  generationStartedAt?: string | null;
};
/** Что видит мастер: шаблоны и голоса без ключей и моделей. */
export type NarrationOptionsView = {
  templates: NarrationTemplate[]; endings: NarrationEnding[]; voices: Array<{ id: string; name: string; gender?: "male" | "female" }>;
  defaultTemplateId: string | null; defaultVoiceId: string | null; autoGenerate: boolean;
  /** Что этот сотрудник выбрал в прошлый раз (если голос и шаблон ещё в настройках). */
  lastChoice?: { voiceId?: string; templateId?: string; endingId?: string; usedTemplateId?: string; usedEndingId?: string };
  /** Готовые образцы голосов (кнопка «▶ Прослушать»). */
  samples?: NarrationVoiceSampleRef[];
  /** Курс доллара из Настроек (21.11.2026): мастер говорит долларовую цену в сомони тем же правилом, что сервер. */
  usdToTjs?: number | null;
  /** Рубильник «живые слова озвучки» (config.liveWords): мастер собирает текст тем же правилом, что сервер. */
  liveWords?: boolean;
};
export type PropertyNarrationView = {
  versions: PropertyNarrationItem[]; suggestedScript: string; config: NarrationConfig;
  /** Данные объекта для шаблона текста (14.11.2026: карточка собирает текст той же функцией, что мастер). */
  facts?: NarrationFacts;
  /** У объекта выбрано «Без озвучки» (12.11.2026). */
  off?: boolean;
  /** Номер объекта (ОБ-№) — для имени скачанного файла озвучки (25.11.2026). */
  propertyCode?: number;
  lastChoice?: { voiceId?: string; templateId?: string; endingId?: string; usedTemplateId?: string; usedEndingId?: string };
  configured: boolean; canApprove: boolean; canConfigure?: boolean; canDraft?: boolean; sendsEnabled: boolean;
  /** Агент объекта одобряет готовое аудио (автоозвучка), маркетинг — по-прежнему черновой текст. */
  canApproveAudio?: boolean; autoGenerate?: boolean;
  budget?: { usedChars: number; usedGenerations: number; dailyChars: number; dailyGenerations: number };
  /** Последняя генерация упала на «кредиты ElevenLabs закончились» (видно руководству). */
  quotaExceeded?: boolean;
  deliveries?: Array<{ id: string; status: string; mode: string; versionId: string; createdAt: string; lastError: string | null; planHash: string | null }>;
  ownerReportsEnabled?: boolean;
  ownerReport?: { active: boolean; revision: number; executionMode: string; deliveries: Array<{ id: string; status: string; period: string; lastError: string | null }> };
  readiness?: { voiceCount: number; modelConfigured: boolean; apiKeyConfigured: boolean };
  samples?: NarrationVoiceSampleRef[];
  /** Озвучку на этот ролик накладывает CRM (есть ролик без голоса от монтажёра); ошибка наложения — для руководства. */
  /** problem (14.11.2026): последняя озвучка не легла на вышедший ролик — VOICE_LONGER (ушла монтажёру удлинить ролик) или FAILED. */
  mix?: { hasMaster: boolean; error: string | null; problem?: "VOICE_LONGER" | "FAILED" | null;
    /** Одна строка агенту простыми словами (16.11.2026): CRM убирает старый голос, подогнала длину и т.п. */
    note?: string | null;
    /** Наложение текущей версии упало сбоем (20.11.2026): карточка предлагает «Попробовать ещё раз». Только сбой —
     *  не «длиннее ролика» и не отказ, после которого ролик ушёл монтажёру. */
    canRetry?: boolean };
  /** Длина вышедшего ролика, секунды (18.11.2026): по ней карточка считает «укладывается ли текст»; null — ролика нет. */
  clipSec?: number | null;
  /** Скорость речи по замерам уже озвученных версий (знаков в секунду); нет замеров — постоянная из shared. */
  charsPerSec?: Partial<Record<NarrationLang, number>>;
  /** Ролик объекта уже вышел в соцсети: новая озвучка выйдет только после «Утвердить и выпустить». */
  published?: boolean;
  /** Что поменялось с последней утверждённой озвучки: «цена», «этаж»… (narrationFactsChanges). */
  changed?: string[];
  /** Ход выпуска новой озвучки (18.11.2026): от утверждения до «старые посты сняты». */
  release?: NarrationReleaseView | null;
  /** Что будет с роликом после одобрения (26.12.2026, lib/narrationForecast.ts) — та же фраза, что в Шабнам. Только у
   *  вышедшего ролика: `releases: false` — заново не выйдет (в тексте причина), `voiceless` — выйдет с музыкой библиотеки. */
  forecast?: { releases: boolean; voiceless: boolean; text: string; warning: string | null } | null;
};
/** Канал выпуска новой озвучки: NEW — новый пост вышел; OLD_REMOVED — и старый снят; OLD_MANUAL — старый удалите сами (url);
 *  OLD_KEPT — старый оставлен (рубильник выключен); NEW_FAILED — новый не вышел, старый остался; WAITING — ещё выходит. */
export type NarrationReleaseChannel = { channel: string; state: "WAITING" | "NEW" | "OLD_REMOVED" | "OLD_MANUAL" | "OLD_KEPT" | "NEW_FAILED"; url?: string | null };
export type NarrationReleaseView = {
  /** MIXING — CRM накладывает голос; SCHEDULED — ждёт своего времени (at); PUBLISHING — уходит в сети; DONE — вышло. */
  stage: "MIXING" | "SCHEDULED" | "PUBLISHING" | "DONE";
  versionId: string; at: string | null; reason: string | null; channels: NarrationReleaseChannel[];
  /** MIXING (20.11.2026): когда CRM взяла ролик в работу (метка сведения); null — ролик ждёт очереди наложения. */
  since?: string | null;
};
/** Настройки CRM → «Озвучка роликов» (14.11.2026): вся техника, которую агент в карточке не видит. */
export type NarrationSettingsView = {
  config: NarrationConfig; apiKeyConfigured: boolean; sendsEnabled: boolean; quotaExceeded: boolean;
  canConfigure: boolean; configured: boolean; autoGenerate: boolean; samplesReady: number;
  budget: { usedChars: number; usedGenerations: number; dailyChars: number; dailyGenerations: number };
};
