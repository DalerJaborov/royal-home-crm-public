/**
 * ДАТЫ ОТКЛЮЧЕНИЯ МОДЕЛЕЙ GEMINI — ОДНО МЕСТО (29.11.2026).
 *
 * Источник: aistudio.google.com/docs/deprecations (ai.google.dev/gemini-api/docs/deprecations
 * редиректит туда), сверено 29.11.2026. Google называет даты «самыми ранними возможными»:
 * модель может умереть и в этот день, поэтому переезд — заранее, а не накануне.
 *
 * Кто читает:
 *  - сторож `tests/gemini-model-shutdowns.test.ts`: имя модели, до отключения которой
 *    осталось меньше SHUTDOWN_GUARD_DAYS, не должно встречаться строкой в коде — тест
 *    начинает краснеть сам, за четыре месяца до даты, без чьей-то памяти;
 *  - checkGeminiModelNames (ai/geminiSettings.ts): если такое имя пришло из .env сервера,
 *    раз за процесс пишется тревога в «Здоровье системы».
 *
 * Новая строка — с датой и заменой из той же страницы Google, не по памяти.
 */
export interface GeminiModelShutdown {
  model: string;
  /** Самая ранняя дата отключения, YYYY-MM-DD (по Google). */
  shutdown: string;
  /** Рекомендованная Google замена. */
  replacement: string;
  /** Google сам перенаправляет запросы на замену (и считает по её цене) — не 404, а молчаливая смена модели. */
  autoRoute?: true;
}

export const GEMINI_MODEL_SHUTDOWNS: readonly GeminiModelShutdown[] = [
  // С 01.12.2026 запросы сами уходят на замену и тарифицируются по ней.
  { model: "gemini-2.5-flash", shutdown: "2026-12-01", replacement: "gemini-3.5-flash-lite", autoRoute: true },
  { model: "gemini-2.5-pro", shutdown: "2026-12-01", replacement: "gemini-3.8-flash", autoRoute: true },
  { model: "gemini-2.5-flash-preview-tts", shutdown: "2026-12-18", replacement: "gemini-3.8-flash-tts" },
  { model: "gemini-2.5-pro-preview-tts", shutdown: "2026-12-18", replacement: "gemini-3.8-flash-tts" },
  // Была основной моделью озвучки подсказок агенту (lib/telephony/whisperAudio.ts) до 29.11.2026.
  { model: "gemini-3.1-flash-tts-preview", shutdown: "2026-12-18", replacement: "gemini-3.8-flash-tts" },
  { model: "gemini-embedding-2-preview", shutdown: "2026-11-06", replacement: "gemini-embedding-2" },
  // В коде не используются; в реестре, чтобы сторож не пустил их обратно (ролики, картинки, живой голос).
  { model: "gemini-omni-1.1-flash", shutdown: "2026-12-03", replacement: "gemini-omni-1.2-flash", autoRoute: true },
  { model: "gemini-2.5-flash-image", shutdown: "2027-03-15", replacement: "gemini-3.1-flash-lite-image" },
  { model: "gemini-2.5-flash-native-audio-preview-12-2025", shutdown: "2027-03-31", replacement: "gemini-3.8-live" },
  // Дешёвая ступень (GEMINI_LITE_MODEL_OVERRIDE, разбор продавцов, фото). Переход — рубильник
  // geminiLiteSuccessorEnabled после проверки качества; сторож покраснеет с 07.01.2027.
  { model: "gemini-3.1-flash-lite", shutdown: "2027-05-07", replacement: "gemini-3.5-flash-lite" },
  // Векторы объектов и базы знаний. Переход на embedding-2 — этап 1 задания «эмбеддинги везде» (замер качества
  // на таджикском, затем пересчёт векторов); рубильника для этого пока нет.
  { model: "gemini-embedding-001", shutdown: "2028-05-14", replacement: "gemini-embedding-2" },
];

/** За сколько дней до отключения имя модели запрещено в коде (сторож) и тревожит в .env. */
export const SHUTDOWN_GUARD_DAYS = 120;

const DAY_MS = 86_400_000;

export function geminiModelShutdown(model: string): GeminiModelShutdown | null {
  const name = model.trim();
  return GEMINI_MODEL_SHUTDOWNS.find((row) => row.model === name) ?? null;
}

/** Дней до отключения (отрицательное — уже отключена) или null, если даты нет. */
export function daysUntilShutdown(model: string, now: Date = new Date()): number | null {
  const row = geminiModelShutdown(model);
  if (!row) return null;
  return Math.floor((Date.parse(`${row.shutdown}T00:00:00Z`) - now.getTime()) / DAY_MS);
}

/** Модели, чьё имя в коде уже недопустимо: до даты осталось меньше SHUTDOWN_GUARD_DAYS. */
export function modelsDueForShutdown(now: Date = new Date(), guardDays = SHUTDOWN_GUARD_DAYS): GeminiModelShutdown[] {
  return GEMINI_MODEL_SHUTDOWNS.filter((row) => (daysUntilShutdown(row.model, now) ?? Infinity) < guardDays);
}
