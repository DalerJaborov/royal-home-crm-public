import { prisma } from "../db.js";
import { resolveGeminiRuntime } from "./geminiSettings.js";
import {
  GEMINI_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_MODEL,
  geminiBatchEmbedUrlFor,
  geminiEmbedUrlFor,
  geminiProxyHeaders,
} from "./geminiTransport.js";
import { logAiCall } from "./shared.js";
import { logSystemError } from "../lib/systemError.js";
import { describeError } from "../lib/describeError.js";
import { hidePhonesCompletely, replacePhonesInText } from "../lib/phoneTextMask.js";
import { TYPE_RU, CONDITION_RU, formatPrice } from "./seoGenerator.js";

/**
 * ЭМБЕДДИНГИ GEMINI — семантический подбор объектов (23.08.2026, пункт 3 очереди ИИ).
 *
 * Стиль сознательно ближе к coverImage.ts, чем к geminiClient.ts: это фоновая,
 * не диалоговая функция (индексация карточки, разовый бэкафилл, поиск ассистента),
 * без бюджета в 75 секунд и без резервных моделей — при отказе просто отдаём null,
 * вызывающий код (embedAndSaveProperty) уже не блокирует ничего пользователя.
 */

/** RETRIEVAL_DOCUMENT — текст объекта при индексации; RETRIEVAL_QUERY — текст
 *  запроса клиента при поиске. Асимметричный поиск, разные task_type для двух
 *  сторон — так рекомендует документация Gemini, ощутимо влияет на качество. */
export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

/**
 * ДВЕ МОДЕЛИ ВЕКТОРОВ (29.11.2026, журнал 2026-11-29-embeddings-stage1).
 *
 * gemini-embedding-001 — прежняя (Google отключает 14.05.2028), только текст, принимает task_type.
 * gemini-embedding-2 — новая стабильная, мультимодальная (текст, фото, видео, звук, PDF), task_type НЕ
 * принимает: задача пишется префиксом в самом тексте (aistudio.google.com/docs/embeddings, 29.11.2026):
 * запрос — «task: search result | query: …», документ — «title: none | text: …». Пространства двух
 * моделей НЕСОВМЕСТИМЫ (там же): вектор запроса одной модели сравнивается только с векторами той же
 * модели — поэтому у объекта второй вектор хранится отдельной колонкой (Property.embeddingV2), а
 * поиск выбирает пространство целиком (lib/embeddingSearch.ts::propertyEmbeddingSpace).
 * Размерность обеих — 768 (у v2 из рекомендованных 768/1536/3072; v2 нормализует усечённый сам).
 * Какая модель считает НОВЫЕ векторы — рубильник embeddingModelV2Enabled (ВЫКЛ = 001), решение — по
 * замеру scripts/embeddings-eval.ts (поддержка таджикского Google не заявлена ни у одной).
 */
export const EMBEDDING_MODEL_LEGACY = GEMINI_EMBEDDING_MODEL;
export const EMBEDDING_MODEL_V2 = "gemini-embedding-2";
export type EmbeddingModelId = string;

/** Тело запроса одного текста для выбранной модели — одна дверь для одиночного и пакетного вызова. */
export function embeddingRequestContent(model: EmbeddingModelId, text: string, taskType: EmbeddingTaskType) {
  if (model === EMBEDDING_MODEL_V2) {
    const prefixed = taskType === "RETRIEVAL_QUERY" ? `task: search result | query: ${text}` : `title: none | text: ${text}`;
    return { model: `models/${model}`, content: { parts: [{ text: prefixed }] }, outputDimensionality: GEMINI_EMBEDDING_DIMENSIONS };
  }
  return { model: `models/${model}`, content: { parts: [{ text }] }, taskType, outputDimensionality: GEMINI_EMBEDDING_DIMENSIONS };
}

/**
 * Оценка входных токенов для журнала расходов: embedContent не возвращает счёт токенов, а ноль в
 * отчёте читается как «бесплатно». Три символа на токен — с запасом для кириллицы (ОЦЕНКА).
 */
export function estimateEmbeddingTokens(characters: number): number {
  return Math.ceil(characters / 3);
}

function spentFor(characters: number) {
  return { inputTokens: estimateEmbeddingTokens(characters), outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
}

/** Сколько ждём вектор одной попытки. Короче, чем генерация текста/картинки —
 *  embedContent не рассуждает, просто считает. */
const EMBED_TIMEOUT_MS = 20_000;

/** gemini-embedding-001 принимает не больше 2048 токенов на вызов (ai.google.dev/
 *  gemini-api/docs/embeddings, проверено 23.08.2026). Символов на токен для
 *  русского/таджикского текста меньше, чем для английского — берём с запасом
 *  вчетверо ниже теоретического потолка, а не впритык: карточка объекта и так
 *  укладывается на порядок короче, это просто отсечка от случайного мусора. */
const MAX_INPUT_CHARS = 6000;

/**
 * Вектор текста от Gemini, либо null при любом отказе (ключ не настроен, сеть,
 * пустой текст, ответ без вектора). Отказ уже залогирован (logSystemError) —
 * вызывающему коду достаточно молча пропустить объект/запрос.
 */
export interface EmbeddingAttemptMetadata {
  model: string;
  inputCharacters: number;
  taskType: EmbeddingTaskType;
  outputDimensions: number;
}
/**
 * Чем кончился вызов (30.11.2026, ревью): «rejected» — Google отверг САМО содержимое (HTTP 400/413/422, ответ без
 * вектора): повтор того же не поможет, запись надо отложить; «transient» — ключ не настроен, лимит, 5xx, сеть,
 * таймаут: виновата не запись, ждать и пробовать позже. Фон по этому решает, делить ли пачку пополам.
 */
export type EmbedFailureState = "ok" | "rejected" | "transient";
export interface EmbedReport {
  state: EmbedFailureState;
  error?: string;
}
export function embedFailureStateForStatus(status: number): Exclude<EmbedFailureState, "ok"> {
  return status === 400 || status === 413 || status === 422 ? "rejected" : "transient";
}
function reportFailure(report: EmbedReport | undefined, state: Exclude<EmbedFailureState, "ok">, error: string) {
  if (!report) return;
  // transient сильнее rejected: в одной пачке из нескольких кусков главное — «Google сейчас недоступен».
  if (report.state !== "transient") report.state = state;
  report.error = error;
}

export interface EmbeddingRequestOptions {
  /** Куда записать итог вызова (см. EmbedFailureState). */
  report?: EmbedReport;
  /** Статья расходов фона: запись AiLog получает endpoint `embeddings-batch:<ledger>` (дневной предел по видам, lib/embeddingReindex.ts). */
  ledger?: string;
  beforeAttempt?: (metadata: EmbeddingAttemptMetadata) => Promise<void>;
  signal?: AbortSignal;
  /** Explicit consumers may limit physical attempts without changing existing property indexing. */
  maxAttempts?: number;
  /** Модель векторов; по умолчанию прежняя (EMBEDDING_MODEL_LEGACY). */
  model?: EmbeddingModelId;
}
export async function embedText(text: string, taskType: EmbeddingTaskType, options: EmbeddingRequestOptions = {}): Promise<number[] | null> {
  options.signal?.throwIfAborted();
  if (options.maxAttempts !== undefined && (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1 || options.maxAttempts > 10)) {
    throw new Error("Embedding maxAttempts must be an integer between 1 and 10");
  }
  // Номер вон ДО отправки в Google — для любого вызывающего (ревью 3: объект, память и сны Шабнам шли без маски).
  const trimmed = stripPhones(text).trim().slice(0, MAX_INPUT_CHARS);
  if (!trimmed) return null;

  const started = Date.now();
  const runtime = await resolveGeminiRuntime();
  if (runtime.keys.length === 0) {
    reportFailure(options.report, "transient", "ключ Gemini не настроен");
    return null;
  }

  const model = options.model ?? EMBEDDING_MODEL_LEGACY;
  const body = JSON.stringify(embeddingRequestContent(model, trimmed, taskType));

  let lastError = "не с чем пробовать";
  // Перебор ключей, как и в coverImage.ts: 401/403 — беда конкретного ключа,
  // остальные коды относятся к модели/проекту и следующий ключ их не изменит.
  for (const apiKey of runtime.keys.slice(0, options.maxAttempts)) {
    options.signal?.throwIfAborted();
    // Reservation rejection is terminal and happens before provider I/O.
    await options.beforeAttempt?.({ model, inputCharacters: trimmed.length, taskType, outputDimensions: GEMINI_EMBEDDING_DIMENSIONS });
    options.signal?.throwIfAborted();
    try {
      const res = await fetch(geminiEmbedUrlFor(model), {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey, ...geminiProxyHeaders() },
        body,
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(EMBED_TIMEOUT_MS)]) : AbortSignal.timeout(EMBED_TIMEOUT_MS),
      });
      if (!res.ok) {
        const detail = (await res.text()).replace(/\s+/g, " ").slice(0, 300);
        lastError = `HTTP ${res.status}: ${detail}`;
        reportFailure(options.report, embedFailureStateForStatus(res.status), lastError);
        if (res.status !== 401 && res.status !== 403) break;
        continue;
      }
      const data = (await res.json()) as { embedding?: { values?: number[] } };
      const values = data.embedding?.values;
      if (!values || values.length === 0) {
        lastError = "Ответ без вектора";
        reportFailure(options.report, "rejected", lastError);
        break;
      }
      void logAiCall({
        endpoint: options.ledger ? `embeddings-batch:${options.ledger}` : `embeddings:${taskType.toLowerCase()}`,
        model,
        spent: spentFor(trimmed.length),
        ms: Date.now() - started,
        ok: true,
      });
      return values;
    } catch (err) {
      options.signal?.throwIfAborted();
      lastError = describeError(err);
      reportFailure(options.report, "transient", lastError);
    }
  }

  void logSystemError("ai", `Эмбеддинг не получен (${model}): ${lastError}`);
  return null;
}

/**
 * Номера телефонов вон из текста, который уходит в Google и в индекс (29.11.2026, бриф «индексировать только
 * текст, без телефонов»). С 30.11.2026 — общим детектором lib/phoneTextMask.ts (номер любой страны, любые
 * разделители, переносы, цифры других письменностей); цена с валютой, этаж, площадь не трогаются.
 */
export function stripPhones(text: string): string {
  // Номер — меткой «[номер]» (смысл текста цел), ник и ссылка-контакт — заглушкой группы.
  return hidePhonesCompletely(replacePhonesInText(text, "[номер]"));
}

/** Не больше стольких текстов в одном :batchEmbedContents (предел Google). */
export const EMBED_BATCH_MAX = 100;

/**
 * Векторы пачки текстов (фоновый пересчёт, замер). Результат — по месту каждого текста: вектор или null
 * (пустой текст, отказ). Пачки по EMBED_BATCH_MAX, таймаут на запрос, перебор ключей как у embedText;
 * отказ пачки — одна запись logSystemError, остальные пачки продолжают. Никогда не бросает, кроме отмены.
 */
export async function embedTextsBatch(
  texts: readonly string[],
  taskType: EmbeddingTaskType,
  options: BatchEmbedOptions & { model?: EmbeddingModelId } = {}
): Promise<(number[] | null)[]> {
  const model = options.model ?? EMBEDDING_MODEL_LEGACY;
  // Номер вон ДО отправки в Google, как и в embedText.
  const prepared = texts.map((text, index) => ({ index, text: stripPhones(text).trim().slice(0, MAX_INPUT_CHARS) })).filter((row) => row.text);
  return runEmbedBatches(texts.length, prepared.map((row) => ({
    index: row.index,
    request: embeddingRequestContent(model, row.text, taskType),
    tokens: estimateEmbeddingTokens(row.text.length),
  })), model, options.ledger ?? `${taskType.toLowerCase()}`, options);
}

/** Общие настройки пачечных вызовов: отмена, статья расходов (ledger), отчёт об отказе, тишина в журнале ошибок (её ведёт вызывающий). */
export interface BatchEmbedOptions {
  signal?: AbortSignal;
  ledger?: string;
  report?: EmbedReport;
  quiet?: boolean;
}

/**
 * Стоимость одного фото у gemini-embedding-2 — $0.00012 (ai/pricing.ts::EMBEDDING_IMAGE_USD). Журнал расходов
 * считает деньги по токенам, поэтому фото записывается равноценным числом входных токенов: 0.00012 / ($0.20 / 1e6) = 600.
 */
export const EMBEDDING_IMAGE_TOKEN_EQUIVALENT = 600;

/**
 * Векторы фото (gemini-embedding-2, мультимодальная; ФАКТ aistudio.google.com/docs/embeddings 29.11.2026: PNG и
 * JPEG, inline_data). Один вектор на одно фото — каждое отдельным запросом пачки. Вызывающий сам приводит фото к
 * JPEG небольшого размера (lib/semanticIndex.ts). Результат — по месту, null при отказе; никогда не бросает, кроме отмены.
 */
export async function embedImagesBatch(
  images: readonly { data: Buffer; mimeType: "image/jpeg" | "image/png" }[],
  options: BatchEmbedOptions = {}
): Promise<(number[] | null)[]> {
  return runEmbedBatches(images.length, images.map((image, index) => ({
    index,
    request: {
      model: `models/${EMBEDDING_MODEL_V2}`,
      content: { parts: [{ inline_data: { mime_type: image.mimeType, data: image.data.toString("base64") } }] },
      outputDimensionality: GEMINI_EMBEDDING_DIMENSIONS,
    },
    tokens: EMBEDDING_IMAGE_TOKEN_EQUIVALENT,
  })), EMBEDDING_MODEL_V2, options.ledger ?? "image", options);
}

/** Общий ход пачек для текстов и фото: по EMBED_BATCH_MAX, перебор ключей, учёт расходов, отказ — в журнал. */
async function runEmbedBatches(
  total: number,
  prepared: readonly { index: number; request: unknown; tokens: number }[],
  model: EmbeddingModelId,
  label: string,
  options: BatchEmbedOptions
): Promise<(number[] | null)[]> {
  const out: (number[] | null)[] = Array.from({ length: total }, () => null);
  if (prepared.length === 0) return out;
  const runtime = await resolveGeminiRuntime();
  if (runtime.keys.length === 0) {
    reportFailure(options.report, "transient", "ключ Gemini не настроен");
    return out;
  }
  for (let start = 0; start < prepared.length; start += EMBED_BATCH_MAX) {
    options.signal?.throwIfAborted();
    const chunk = prepared.slice(start, start + EMBED_BATCH_MAX);
    const body = JSON.stringify({ requests: chunk.map((row) => row.request) });
    const started = Date.now();
    let lastError = "не с чем пробовать";
    let done = false;
    for (const apiKey of runtime.keys) {
      try {
        const res = await fetch(geminiBatchEmbedUrlFor(model), {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey, ...geminiProxyHeaders() },
          body,
          signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(EMBED_TIMEOUT_MS * 3)]) : AbortSignal.timeout(EMBED_TIMEOUT_MS * 3),
        });
        if (!res.ok) {
          lastError = `HTTP ${res.status}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 300)}`;
          reportFailure(options.report, embedFailureStateForStatus(res.status), lastError);
          if (res.status !== 401 && res.status !== 403) break;
          continue;
        }
        const data = (await res.json()) as { embeddings?: { values?: number[] }[] };
        if (!Array.isArray(data.embeddings) || data.embeddings.length !== chunk.length) {
          lastError = `Ответ пачки без векторов (${data.embeddings?.length ?? 0} из ${chunk.length})`;
          reportFailure(options.report, "rejected", lastError);
          break;
        }
        chunk.forEach((row, i) => {
          const values = data.embeddings?.[i]?.values;
          out[row.index] = Array.isArray(values) && values.length > 0 ? values : null;
        });
        void logAiCall({
          endpoint: `embeddings-batch:${label}`,
          model,
          spent: { inputTokens: chunk.reduce((sum, row) => sum + row.tokens, 0), outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
          ms: Date.now() - started,
          ok: true,
        });
        done = true;
        break;
      } catch (err) {
        options.signal?.throwIfAborted();
        lastError = describeError(err);
        reportFailure(options.report, "transient", lastError);
      }
    }
    if (!done && !options.quiet) void logSystemError("ai", `Пачка эмбеддингов не получена (${model}, ${label}, ${chunk.length} шт.): ${lastError}`);
  }
  return out;
}

/** Косинусное сходство двух векторов: 1 — одинаковое направление, 0 — ортогональны,
 *  -1 — противоположное. Чистая функция, без сети и без Prisma — юнит-тестируется
 *  напрямую. Нормализует оба вектора сама (делит на произведение норм), поэтому
 *  усечённый (не перенормированный вручную) вектор gemini-embedding-001 даёт
 *  корректный результат без отдельного шага нормализации при сохранении. */
export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Поля объекта, из которых собирается текст для эмбеддинга — ровно то же
 *  подмножество, что и propertyEmbeddingText ждёт. Отдельным типом, чтобы
 *  вызывающий код (embedAndSaveProperty) явно видел, что именно нужно выбрать
 *  из базы, не утаскивая лишние колонки карточки. */
export interface PropertyForEmbedding {
  title: string;
  type: string;
  rooms: number | null;
  // unknown, а не number: в Prisma это Decimal (см. price/areaSqm в схеме), Number()
  // ниже приводит и Decimal, и обычное число из тестов одинаково.
  areaSqm: unknown;
  price: unknown;
  currency: string;
  district: { name: string } | null;
  // Закрытый объект (offSite) может остаться без адреса вовсе (владелец 14.09.2026) —
  // индексируем как есть, без выдумывания текста.
  address: string | null;
  condition: string;
  amenities: string[];
  description: string | null;
}

/**
 * Текст объекта для индексации — тот самый смысл, который ищет клиент словами
 * («светлая двушка рядом со школой», «есть где детей водить»): структурные поля
 * дают модели опору (тип, комнаты, район, цена), а amenities и description — то
 * свободное описание, которое структурный подбор (routes/matching.ts) не читает
 * вовсе. Порядок — от общего к частному, как в человеческом объявлении.
 *
 * Использует TYPE_RU/CONDITION_RU/formatPrice из ai/seoGenerator.ts — те же
 * человекочитаемые подписи, что уже применяются к SEO-описанию объекта, вместо
 * второй копии тех же трёх словарей.
 */
export function propertyEmbeddingText(property: PropertyForEmbedding): string {
  const parts: string[] = [
    property.title,
    TYPE_RU[property.type] ?? property.type,
    property.rooms != null ? `${property.rooms}-комнатная` : "",
    `${Number(property.areaSqm)} м²`,
    formatPrice(Number(property.price), property.currency),
    property.district?.name ?? "",
    property.address ?? "",
    CONDITION_RU[property.condition] ?? property.condition,
    property.amenities.length > 0 ? property.amenities.join(", ") : "",
    property.description ?? "",
  ];
  // Название, адрес, описание — свободный текст агента, там бывает номер собственника (ревью 3): вон до Google.
  return stripPhones(parts.filter((p) => p.trim().length > 0).join(". "));
}

/** Выбор колонок для embedAndSaveProperty — используется и здесь, и в бэкафилл-скрипте,
 *  чтобы оба места не расходились в том, что именно читается из базы. */
export const EMBEDDING_SELECT = {
  title: true,
  type: true,
  rooms: true,
  areaSqm: true,
  price: true,
  currency: true,
  address: true,
  condition: true,
  amenities: true,
  description: true,
  district: { select: { name: true } },
} as const;

/**
 * Поля карточки, от которых зависит текст эмбеддинга — при их изменении на PATCH
 * вектор пересчитывается заново (routes/properties.ts), тем же приёмом, что и
 * SEO_RELEVANT_FIELDS для описания объекта. districtId — а не district.name:
 * правка бьёт по колонке, которую видит Prisma-запрос PATCH. title не входит
 * намеренно: значение всегда пересобирается сервером из type/rooms/districtId
 * (buildPropertyTitle) — те уже в списке, и то, что пришлёт клиент в data.title,
 * на сохранённый заголовок не влияет вовсе.
 */
export const EMBEDDING_RELEVANT_FIELDS = [
  "type",
  "rooms",
  "areaSqm",
  "price",
  "currency",
  "districtId",
  "address",
  "condition",
  "amenities",
  "description",
] as const;

/**
 * Пересчитывает и сохраняет вектор объекта по его id — читает карточку заново из
 * базы (не полагается на то, что передал вызывающий код), поэтому пригодна и для
 * фонового вызова сразу после create/PATCH, и для разового бэкафилла.
 *
 * НИКОГДА НЕ БРОСАЕТ — вызывающий код (routes/properties.ts) зовёт её как
 * `void embedAndSaveProperty(id)`, не блокируя ответ пользователю на создание/
 * правку карточки; отказ эмбеддинга не должен ронять сохранение объекта.
 */
export async function embedAndSaveProperty(propertyId: string): Promise<void> {
  try {
    const property = await prisma.property.findUnique({
      where: { id: propertyId },
      select: EMBEDDING_SELECT,
    });
    // Объект удалён/не найден между постановкой в очередь и выполнением — гнаться
    // не за чем, это не ошибка.
    if (!property) return;

    const text = propertyEmbeddingText(property);
    const vector = await embedText(text, "RETRIEVAL_DOCUMENT");
    // embedText уже залогировал причину отказа (ключ не настроен, сеть, лимит) —
    // здесь просто не перезаписываем предыдущий вектор мусором.
    if (!vector) return;

    // Ответ Gemini шёл секунды, а правки описания запускают пересчёт параллельно
    // (crud.ts, `void embedAndSaveProperty`): поздний ответ по СТАРОМУ тексту затирал
    // вектор нового и ставил свежий embeddingUpdatedAt (CHANNEL-NEW-28). Перед записью
    // сверяем текст с текущим состоянием карточки; не совпал, значит есть более новый
    // пересчёт, и он сам запишет свой вектор. updatedAt для сверки не годится: его
    // меняет любая запись, включая сохранение самого вектора.
    const current = await prisma.property.findUnique({ where: { id: propertyId }, select: EMBEDDING_SELECT });
    if (!current || propertyEmbeddingText(current) !== text) return;

    await prisma.property.update({
      where: { id: propertyId },
      data: { embedding: vector, embeddingUpdatedAt: new Date() },
    });
  } catch (err) {
    console.error(`[embeddings] Объект ${propertyId}:`, err);
    void logSystemError("ai", `Эмбеддинг объекта ${propertyId} не сохранён: ${describeError(err)}`);
  }
}
