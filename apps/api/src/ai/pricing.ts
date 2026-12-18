/**
 * Цены на модели ИИ — доллары за миллион токенов.
 *
 * Четыре вида токенов стоят по-разному, и это главная причина, по которой одна
 * сумма «сколько токенов израсходовано» ничего не говорит о деньгах: чтение
 * кэша дешевле обычного входа в десять раз, а выход дороже входа в пять.
 * Запись в кэш берётся по пятиминутному сроку жизни (1.25 от входа) — часовой
 * (2.0) мы не используем.
 *
 * Сверено со справочником поставщика 26.07.2026; Gemini — 29.11.2026 (aistudio.google.com/docs/pricing). При смене цен правится только
 * эта таблица; пересчитать старые записи можно по полю AiLog.model.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  /** Звук на входе/выходе, если у модели он стоит иначе текста (Live API). Не
   *  задано — звук считается по input/output. */
  audioInput?: number;
  audioOutput?: number;
}

const PER_MILLION: Record<string, ModelPrice> = {
  "claude-sonnet-5": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  // Gemini (сверено с ai.google.dev/pricing 20.08.2026). До этого дня стоимость
  // вызовов Gemini оставалась null и в месячную строку «расходы на ИИ» не
  // попадала вовсе — то есть строка врала в меньшую сторону ровно на Gemini.
  // Кэш Google тарифицирует иначе (за хранение), мы его не используем — ставки
  // записи/чтения условно нулевые, а не выдуманные.
  /**
   * GEMINI — СВЕРЕНО С aistudio.google.com/docs/pricing 29.11.2026 (платный тариф, Standard).
   *
   * До 29.11 здесь стояли оценки $0.30/$2.50 «по семейству» — реальная ставка flash
   * 3.6/3.8 оказалась $0.75/$3.75, то есть «расходы на ИИ» занижались в 2,5 раза.
   * gemini-3.7-flash убрана из AI Studio и сама перенаправляется Google на
   * gemini-3.8-flash (страница deprecations), 3.5-flash — на 3.6-flash, поэтому их строки
   * считаются по ставкам модели, куда реально уходит запрос. С 01.01.2027 flash и TTS
   * дорожают вдвое — это GEMINI_PRICE_CHANGES ниже, а не правка задним числом.
   */
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cacheWrite: 0, cacheRead: 0.075 },
  "gemini-3.7-flash": { input: 0.75, output: 3.75, cacheWrite: 0, cacheRead: 0.075 },
  "gemini-3.6-flash": { input: 0.75, output: 3.75, cacheWrite: 0, cacheRead: 0.075 },
  "gemini-3.5-flash": { input: 0.75, output: 3.75, cacheWrite: 0, cacheRead: 0.075 },
  // Своя ставка на странице pricing (сверено 29.11.2026, ревью #548): $0.50/$3.00, звук на входе $1.00,
  // кэш $0.05; подорожания не объявлено.
  "gemini-3-flash-preview": { input: 0.5, output: 3, cacheWrite: 0, cacheRead: 0.05, audioInput: 1 },
  // Закрыта для новых 22.08.2026; с 01.12.2026 Google тарифицирует её по 3.8-flash.
  // Строка остаётся: по ней пересчитываются старые записи AiLog.
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.31 },
  // Промпт до 200 тыс. токенов (дальше $4/$18 — у нас таких нет).
  "gemini-3.1-pro-preview": { input: 2, output: 12, cacheWrite: 0, cacheRead: 0.2 },
  // Дешёвая ступень (geminiLiteModel): текст/фото/видео $0.25, звук на входе $0.50.
  // До 29.11 стояла оценка $0.125/$0.75 — вдвое ниже реальной.
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5, cacheWrite: 0, cacheRead: 0.025, audioInput: 0.5 },
  // Преемник дешёвой ступени (рубильник geminiLiteSuccessorEnabled): дороже 3.1-lite на
  // выходе в 1,7 раза, но живёт без даты отключения; 3.1-lite отключается 07.05.2027.
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheWrite: 0, cacheRead: 0.03 },
  // Озвучка: вход — текст, выход — звук (audioOutput); вход текста ставкой input.
  "gemini-3.8-flash-tts": { input: 0.5, output: 9, cacheWrite: 0, cacheRead: 0, audioOutput: 9 },
  "gemini-3.8-flash-lite-tts": { input: 0.5, output: 6, cacheWrite: 0, cacheRead: 0, audioOutput: 6 },
  // Эмбеддинги — только вход (текст). Фото у embedding-2 — поштучно, EMBEDDING_IMAGE_USD.
  "gemini-embedding-001": { input: 0.15, output: 0, cacheWrite: 0, cacheRead: 0 },
  "gemini-embedding-2": { input: 0.2, output: 0, cacheWrite: 0, cacheRead: 0 },
  /**
   * ЖИВОЙ ГОЛОС (03.10.2026). До этого дня строки не было вовсе, и каждый звонок
   * робота писался в AiLog с costUsd=null — в «расходах на ИИ» звонки были
   * бесплатными. У Live API звук и текст тарифицируются по-разному, поэтому две пары
   * ставок.
   *
   * ⚠️ ЗАГЛУШКА, НЕ СВЕРЕНО С ai.google.dev/pricing: страницу с этих машин не
   * открыть (геоблок), а цен именно этих двух моделей в доступных сводках нет.
   * Ставки взяты по ближайшей известной модели того же класса (Live «native
   * audio» Flash: текст $0.50 / $2.00, звук $3.00 / $12.00 за миллион). Сверить с
   * биллингом Google и поправить здесь — пересчёт старых записей по AiLog.model.
   */
  "gemini-3.8-live": { input: 0.5, output: 2, cacheWrite: 0, cacheRead: 0.125, audioInput: 3, audioOutput: 12 },
  "gemini-3.1-flash-live-preview": {
    input: 0.5,
    output: 2,
    cacheWrite: 0,
    cacheRead: 0.125,
    audioInput: 3,
    audioOutput: 12,
  },
  /**
   * РИСОВАНИЕ GEMINI 3 PRO IMAGE (17.12.2026). До этого дня строки не было, и обложки,
   * ретушь и улучшение фото писались в AiLog с costUsd=null — «бесплатно» в Финансах.
   * Выход — почти целиком токены картинки. Ставка выхода выведена из счёта Google
   * за 17.11–16.12.2026 (ФАКТ: 112 тыс. токенов = $13,4, то есть ~$120 за миллион);
   * вход — как у 3.1 Pro текстом ($2).
   */
  "gemini-3-pro-image": { input: 2, output: 120, cacheWrite: 0, cacheRead: 0 },
  // OpenAI (25.09.2026): чтение цифр с обложки ChatGPT (lib/video/coverOpenAi.ts).
  // Сама картинка gpt-image-1 считается поштучно — ai/openaiClient.ts.
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheWrite: 0, cacheRead: 0.1 },
};

/**
 * ОБЪЯВЛЕННЫЕ GOOGLE ПОДОРОЖАНИЯ (страница pricing, 29.11.2026): с 01.01.2027 вдвое —
 * 3.8-flash, 3.6-flash (и, значит, 3.7/3.5, которые туда перенаправляются), обе TTS 3.8.
 * Ставка выбирается по моменту вызова: старые записи AiLog не дорожают задним числом.
 */
const FLASH_2027: ModelPrice = { input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0.15 };
export const GEMINI_PRICE_CHANGES: Record<string, { from: string; price: ModelPrice }> = {
  "gemini-3.8-flash": { from: "2027-01-01", price: FLASH_2027 },
  "gemini-3.7-flash": { from: "2027-01-01", price: FLASH_2027 },
  "gemini-3.6-flash": { from: "2027-01-01", price: FLASH_2027 },
  "gemini-3.5-flash": { from: "2027-01-01", price: FLASH_2027 },
  "gemini-3.8-flash-tts": { from: "2027-01-01", price: { input: 1, output: 18, cacheWrite: 0, cacheRead: 0, audioOutput: 18 } },
  "gemini-3.8-flash-lite-tts": { from: "2027-01-01", price: { input: 1, output: 12, cacheWrite: 0, cacheRead: 0, audioOutput: 12 } },
};

/** Batch API Google — ровно половина обычной ставки (pricing, 29.11.2026). */
export const GEMINI_BATCH_DISCOUNT = 0.5;
/** gemini-embedding-2: одно фото — $0.00012 (Batch — $0.00006). */
export const EMBEDDING_IMAGE_USD = 0.00012;

/** Ставка модели на момент `at` (с учётом объявленных подорожаний) или undefined. */
export function priceAt(model: string, at: Date = new Date()): ModelPrice | undefined {
  const change = GEMINI_PRICE_CHANGES[model];
  if (change && at.getTime() >= Date.parse(`${change.from}T00:00:00Z`)) return change.price;
  return PER_MILLION[model];
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  /** Часть inputTokens/outputTokens, которая звук (см. ModelPrice.audioInput). */
  audioInputTokens?: number;
  audioOutputTokens?: number;
}

/**
 * Стоимость вызова в долларах. null — цены для модели нет: например, Gemini
 * тарифицируется у другого поставщика. Врать нулём нельзя: ноль в отчёте
 * читается как «бесплатно», а не как «неизвестно».
 */
export function estimateCostUsd(model: string | undefined, usage: TokenUsage, at: Date = new Date()): number | null {
  const price = model ? priceAt(model, at) : undefined;
  if (!price) return null;

  // Звук — часть входа/выхода, не сверх него: отделяем и считаем по своей ставке.
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const audioIn = Math.min(input, Math.max(0, usage.audioInputTokens ?? 0));
  const audioOut = Math.min(output, Math.max(0, usage.audioOutputTokens ?? 0));
  const cost =
    ((input - audioIn) * price.input +
      audioIn * (price.audioInput ?? price.input) +
      (output - audioOut) * price.output +
      audioOut * (price.audioOutput ?? price.output) +
      (usage.cacheWriteTokens ?? 0) * price.cacheWrite +
      (usage.cacheReadTokens ?? 0) * price.cacheRead) /
    1_000_000;

  // Шесть знаков — столько же, сколько хранит колонка costUsd.
  return Math.round(cost * 1_000_000) / 1_000_000;
}
