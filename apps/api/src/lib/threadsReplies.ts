/**
 * Threads (Meta): чтение комментариев (ответов) под нашими постами и ответ на них.
 *
 * Клиент для будущих ответов бота. К боту НЕ подключён: ни один путь сервера и
 * ни одна задача по расписанию его не зовут, клиентам ничего не уходит. Ключ
 * (`accessToken`) приходит параметром каждой функции; модуль его не читает из
 * настроек, не хранит и не пишет в лог, а из текста любой ошибки вырезает.
 * Живых запросов к Threads ещё не было (аккаунты не подключены, 19.12.2026).
 *
 * Источники (документация Meta, прочитано 17.12.2026):
 *  - Обзор, лимиты и хосты: https://developers.facebook.com/documentation/threads/overview
 *  - Права на ответы и суточная квота ответов: https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies
 *  - Ответы и беседа: https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies/replies-and-conversations
 *  - Справочник управления ответами: https://developers.facebook.com/documentation/threads/reference/reply-management
 *  - Скрытие ответов: https://developers.facebook.com/documentation/threads/reply-management
 *  - Создание ответа: https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies/create-replies
 *  - Один объект медиа: https://developers.facebook.com/documentation/threads/reference/media-retrieval
 *  - Статусы контейнера и частота опроса: https://developers.facebook.com/documentation/threads/troubleshooting
 *  - Предел текста и подсчёт эмодзи: https://developers.facebook.com/documentation/threads/posts
 *  - Формат ошибок Graph API: https://developers.facebook.com/docs/graph-api/guides/error-handling
 *  - Коды ограничения частоты: https://developers.facebook.com/docs/graph-api/overview/rate-limiting
 *  - Постраничное чтение (курсоры, `next`): https://developers.facebook.com/docs/graph-api/results
 *
 * Хост — тот же `THREADS_GRAPH_BASE`, что и у публикации (`socialPublish.ts`),
 * версия "v1.0". Обзор Meta: API доступен и на graph.threads.com, и на
 * graph.threads.net; примеры части страниц написаны на .com, наш код — на .net.
 *
 * Ключ передаётся параметром `access_token` (строкой запроса для GET и полем
 * формы для POST), как в примерах документации и в `socialPublish.ts`.
 * Заголовок `Authorization: Bearer` в документации Threads не описан — нет данных.
 */
import { z } from "zod";
import { THREADS_GRAPH_BASE } from "./socialPublish.js";

export const THREADS_API_VERSION = "v1.0";

/** Таймаут одного HTTP-вызова по умолчанию (как CALL_TIMEOUT_MS в meta.ts). */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** Паузы между повторами ЧТЕНИЯ при временном сбое: 1с → 2с → 4с (как fetchWithRetry). */
export const READ_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

/**
 * Предел текста ответа. Документация (страница Posts, раздел Limitations):
 * «Text posts are limited to 500 characters», «Emojis are counted as the number
 * of UTF-8 bytes». Отдельного предела именно для ответов нет — нет данных; ответ
 * создаётся тем же `POST /threads` с `reply_to_id`, поэтому берём тот же 500.
 * https://developers.facebook.com/documentation/threads/posts
 */
export const THREADS_REPLY_TEXT_MAX = 500;

/**
 * Поля ответа, которые запрашиваем. Все есть в списках полей документации для
 * `/replies`, `/conversation` и `GET /{media-id}`.
 * https://developers.facebook.com/documentation/threads/reference/reply-management
 */
const REPLY_FIELDS = [
  "id",
  "text",
  "username",
  "timestamp",
  "media_type",
  "permalink",
  "has_replies",
  "root_post",
  "replied_to",
  "is_reply",
  "is_reply_owned_by_me",
  "hide_status",
].join(",");

// ─────────────────────────── Схемы ответов сервера ───────────────────────────

/**
 * `root_post` и `replied_to`: таблица полей на странице «replies and
 * conversations» называет их «Media ID», а примеры ответов там же и в вебхуках
 * показывают объект `{ "id": "..." }`. Принимаем обе формы и сводим к строке id.
 */
const MediaRefSchema = z
  .union([z.object({ id: z.string() }), z.string()])
  .transform((v) => (typeof v === "string" ? v : v.id));

/**
 * Один ответ (комментарий). Обязателен только `id` (возвращается всегда);
 * остальные поля документация отдаёт по условиям: `username` и `permalink` —
 * только для публичных авторов и нашего аккаунта, `root_post`, `replied_to`,
 * `is_reply_owned_by_me` и `hide_status` — только у ответов.
 * Значения `media_type`: TEXT_POST, IMAGE, VIDEO, CAROUSEL_ALBUM, AUDIO;
 * `hide_status`: NOT_HUSHED, UNHUSHED, HIDDEN, COVERED, BLOCKED, RESTRICTED.
 * Держим их строкой, а не перечислением: новое значение у Meta не должно ронять
 * чтение всей страницы.
 */
export const ThreadsReplySchema = z.object({
  id: z.string().min(1),
  text: z.string().optional(),
  username: z.string().optional(),
  timestamp: z.string().optional(),
  media_type: z.string().optional(),
  permalink: z.string().optional(),
  has_replies: z.boolean().optional(),
  root_post: MediaRefSchema.optional(),
  replied_to: MediaRefSchema.optional(),
  is_reply: z.boolean().optional(),
  is_reply_owned_by_me: z.boolean().optional(),
  hide_status: z.string().optional(),
});

/** Страница списка: `data` + `paging.cursors.before/after` (+ `next`/`previous` по общим правилам Graph API). */
export const ThreadsReplyPageSchema = z.object({
  data: z.array(ThreadsReplySchema),
  paging: z
    .object({
      cursors: z.object({ before: z.string().optional(), after: z.string().optional() }).optional(),
      next: z.string().optional(),
      previous: z.string().optional(),
    })
    .optional(),
});

const IdResponseSchema = z.object({ id: z.string().min(1) });
const SuccessResponseSchema = z.object({ success: z.boolean() });
const ContainerStatusSchema = z.object({
  id: z.string().optional(),
  status: z.string(),
  error_message: z.string().optional(),
});

/** Тело ошибки Graph API: https://developers.facebook.com/docs/graph-api/guides/error-handling */
const GraphErrorBodySchema = z.object({
  error: z.object({
    message: z.string().optional(),
    type: z.string().optional(),
    code: z.number().optional(),
    error_subcode: z.number().optional(),
    is_transient: z.boolean().optional(),
    fbtrace_id: z.string().optional(),
  }),
});

// ─────────────────────────── Наши типы ───────────────────────────

/** Ответ в удобном для бота виде (поля, которых сервер не прислал, — `null`). */
export interface ThreadsReply {
  id: string;
  text: string | null;
  /** Ник автора; документация: только для публичных авторов и нашего аккаунта. */
  username: string | null;
  timestamp: string | null;
  mediaType: string | null;
  permalink: string | null;
  hasReplies: boolean | null;
  rootPostId: string | null;
  /** Непосредственный родитель (`replied_to`). */
  replyToId: string | null;
  isReply: boolean | null;
  /** «Наш ли это ответ» (`is_reply_owned_by_me`); у верхнего поста поля нет → null. */
  isOwnedByMe: boolean | null;
  hideStatus: string | null;
}

export interface ThreadsReplyPage {
  replies: ThreadsReply[];
  /**
   * Курсор следующей страницы или `null`, если читать дальше нечего. Документация
   * Threads показывает только `paging.cursors`, поле `next` не описывает (проверено
   * 19.12.2026), а на живом аккаунте это ещё не проверено. Поэтому идём по `after`,
   * пока страница не пустая и курсор сдвигается; `next`, если Meta его пришлёт,
   * продолжает и пустую страницу. Без `next` цена — один лишний пустой запрос.
   * Зовущий всё равно ограничивает число страниц. Курсоры не хранить надолго.
   */
  nextCursor: string | null;
  cursors: { before: string | null; after: string | null };
}

export type ThreadsErrorKind =
  | "auth" // ключ просрочен, отозван или недействителен
  | "permission" // нет нужного права
  | "rate_limit" // достигнут лимит запросов
  | "transient" // временный сбой Meta или сети
  | "timeout" // не дождались ответа
  | "permanent" // осмысленный отказ, повтор не поможет
  | "invalid_response"; // ответ не совпал со схемой

export class ThreadsApiError extends Error {
  readonly name = "ThreadsApiError";
  /** HTTP-статус; 0 — ответа не было (сеть, таймаут). */
  readonly status: number;
  readonly code: number | null;
  readonly subcode: number | null;
  /** Есть смысл повторить позже (сам модуль повторяет только чтение и только при `transient`/`timeout`). */
  readonly retryable: boolean;
  readonly kind: ThreadsErrorKind;
  /**
   * Только для отправки: ответ мог уже уйти (таймаут или обрыв после отправки
   * запроса). Повторять нельзя — будет дубль; проверить через listReplies.
   */
  readonly outcomeUnknown: boolean;

  constructor(init: {
    message: string;
    kind: ThreadsErrorKind;
    status?: number;
    code?: number | null;
    subcode?: number | null;
    retryable?: boolean;
    outcomeUnknown?: boolean;
  }) {
    super(init.message);
    this.kind = init.kind;
    this.status = init.status ?? 0;
    this.code = init.code ?? null;
    this.subcode = init.subcode ?? null;
    this.retryable = init.retryable ?? false;
    this.outcomeUnknown = init.outcomeUnknown ?? false;
  }
}

/** Текст ответа длиннее предела или пустой. Бросается ДО любого запроса. */
export class ThreadsReplyTextError extends Error {
  readonly name = "ThreadsReplyTextError";
  constructor(message: string, readonly length: number, readonly limit: number) {
    super(message);
  }
}

/** Куда писать служебные строки (повторы). Ключ сюда никогда не попадает. */
export interface ThreadsLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** Общие необязательные настройки: для тестов и тонкой настройки при подключении. */
export interface ThreadsCallOptions {
  /** Таймаут ОДНОЙ попытки, мс. */
  timeoutMs?: number;
  /** Подмена `fetch` (тесты); по умолчанию глобальный. */
  fetchImpl?: typeof fetch;
  /** Подмена паузы (тесты). */
  sleep?: (ms: number) => Promise<void>;
  /** Паузы между повторами чтения; по умолчанию READ_RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
  logger?: ThreadsLogger;
  /** Хост API; по умолчанию THREADS_GRAPH_BASE. */
  baseUrl?: string;
}

// ─────────────────────────── Публичные функции ───────────────────────────

export interface ListRepliesParams extends ThreadsCallOptions {
  /** id нашего поста (или ответа) в Threads. */
  mediaId: string;
  accessToken: string;
  /** Курсор `after` предыдущей страницы. */
  after?: string;
  /**
   * Размер страницы. Параметр `limit` описан на странице «retrieve replies»
   * (для `/me/replies`), а в справочнике `/{media-id}/replies` и `/conversation`
   * его нет — нет данных, учитывает ли его Meta здесь. Передаём, только если задан.
   * Максимум для этих путей не указан — нет данных.
   */
  limit?: number;
  /** Порядок: `true` (по умолчанию у Meta) — новые сверху, `false` — по времени. */
  reverse?: boolean;
}

/**
 * Ответы ПЕРВОГО уровня к посту: `GET /{threads-media-id}/replies`.
 * Право: `threads_read_replies` (на все GET к ответам) + `threads_basic`.
 * Вглубь — по `hasReplies` (документация советует так решать, нужен ли следующий уровень).
 * https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies/replies-and-conversations
 * https://developers.facebook.com/documentation/threads/reference/reply-management
 */
export async function listReplies(params: ListRepliesParams): Promise<ThreadsReplyPage> {
  return listEdge("replies", params);
}

/**
 * Вся ветка одним плоским списком (ответы любой глубины):
 * `GET /{threads-media-id}/conversation`. Документация: предназначено только
 * для корневых постов с ответами («only intended to be used on the root-level
 * threads with replies»). Права те же, что у listReplies.
 * https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies/replies-and-conversations
 * https://developers.facebook.com/documentation/threads/reference/reply-management
 */
export async function listConversation(params: ListRepliesParams): Promise<ThreadsReplyPage> {
  return listEdge("conversation", params);
}

/**
 * Один ответ: `GET /{threads-media-id}?fields=...`.
 * Поля `is_reply_owned_by_me`, `replied_to`, `root_post`, `hide_status` есть в
 * списке полей этого пути. Право: `threads_basic` (+ `threads_read_replies` для
 * чтения ответов). Отдельно право на этот путь в справочнике не указано — нет данных.
 * https://developers.facebook.com/documentation/threads/reference/media-retrieval
 */
export async function getReply(params: { replyId: string; accessToken: string } & ThreadsCallOptions): Promise<ThreadsReply> {
  assertId(params.replyId, "replyId");
  const url = buildUrl(params, params.replyId, { fields: REPLY_FIELDS, access_token: params.accessToken });
  const body = await requestJson(params, { method: "GET", url }, "чтение ответа");
  return toReply(parseOrThrow(ThreadsReplySchema, body, params.accessToken, "чтение ответа"));
}

export interface ReplyToThreadParams extends ThreadsCallOptions {
  /** id ответа (или поста), на который отвечаем. */
  replyToId: string;
  text: string;
  accessToken: string;
  /** id нашего пользователя Threads (как `creds.userId` в socialPublish.ts). */
  userId: string;
  /**
   * Паузы перед проверками статуса контейнера, мс. Первая проверка — сразу.
   * По умолчанию: сразу, через 30 с (средняя задержка из документации «create
   * replies»), дальше раз в минуту до 5 минут (совет страницы troubleshooting).
   */
  statusPollDelaysMs?: readonly number[];
}

/** Сразу → 30 с → раз в минуту, всего не больше ~5 минут. */
export const DEFAULT_STATUS_POLL_DELAYS_MS: readonly number[] = [0, 30_000, 60_000, 60_000, 60_000, 60_000];

/**
 * Ответить на комментарий: два шага, как у публикации поста.
 *  1) `POST /{threads-user-id}/threads` с `media_type=TEXT`, `text`, `reply_to_id` → id контейнера;
 *  2) ждём готовности контейнера (`GET /{container-id}?fields=status,error_message`);
 *  3) `POST /{threads-user-id}/threads_publish` с `creation_id` → id нового ответа.
 *
 * Права: документация «create replies» — нужно быть владельцем корневого поста
 * ИЛИ иметь `threads_keyword_search`/`threads_manage_mentions`; страница
 * «retrieve and manage replies» — `threads_manage_replies` на POST к ответам,
 * `threads_content_publish` на публикацию. Какое из них Meta проверяет на
 * самом деле для ответа под своим постом — нет данных; у нас включены все.
 * Квота: 1000 ответов через API за скользящие 24 часа на профиль
 * (проверка: `GET /{threads-user-id}/threads_publishing_limit`, поле `reply_quota_usage`).
 *
 * ПОВТОРОВ НЕТ ни у создания контейнера, ни у публикации: обе операции
 * создают объект и не идемпотентны. Таймаут или обрыв не значит, что запрос не
 * дошёл: Meta могла уже опубликовать ответ, и повтор дал бы клиенту дубль. Такая
 * ошибка приходит с `outcomeUnknown: true` — проверять через listReplies, а не
 * повторять. Опрос статуса — чтение, его повторять можно.
 *
 * `media_type`: в документации «create replies» параметр назван, но значение
 * для текстового ответа там не приведено; берём `TEXT` из документации
 * публикации текстовых постов (страница Posts).
 * https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies/create-replies
 * https://developers.facebook.com/documentation/threads/retrieve-and-manage-replies
 * https://developers.facebook.com/documentation/threads/troubleshooting
 * https://developers.facebook.com/documentation/threads/posts
 */
export async function replyToThread(params: ReplyToThreadParams): Promise<{ id: string }> {
  assertId(params.replyToId, "replyToId");
  assertId(params.userId, "userId");
  assertReplyText(params.text);
  const { accessToken } = params;

  // Шаг 1: контейнер ответа. Без повтора (см. комментарий выше).
  const createBody = await requestJson(
    params,
    {
      method: "POST",
      url: buildUrl(params, `${params.userId}/threads`),
      form: { media_type: "TEXT", text: params.text, reply_to_id: params.replyToId, access_token: accessToken },
    },
    "создание ответа"
  );
  const containerId = parseOrThrow(IdResponseSchema, createBody, accessToken, "создание ответа").id;

  // Шаг 2: ждём FINISHED. Статусы: FINISHED, IN_PROGRESS, ERROR, EXPIRED, PUBLISHED.
  const sleep = params.sleep ?? defaultSleep;
  const delays = params.statusPollDelaysMs ?? DEFAULT_STATUS_POLL_DELAYS_MS;
  let ready = false;
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    const statusBody = await requestJson(
      params,
      { method: "GET", url: buildUrl(params, containerId, { fields: "status,error_message", access_token: accessToken }) },
      "статус ответа"
    );
    const st = parseOrThrow(ContainerStatusSchema, statusBody, accessToken, "статус ответа");
    if (st.status === "FINISHED") {
      ready = true;
      break;
    }
    if (st.status === "PUBLISHED") {
      // Контейнер уже опубликован (кем-то ещё). Публиковать второй раз нельзя,
      // а id ответа статус не даёт — сообщаем как «исход неизвестен».
      throw new ThreadsApiError({
        kind: "permanent",
        message: "Threads: контейнер ответа уже опубликован, id ответа неизвестен",
        outcomeUnknown: true,
      });
    }
    if (st.status === "ERROR" || st.status === "EXPIRED") {
      throw new ThreadsApiError({
        kind: "permanent",
        message: redact(`Threads: контейнер ответа в статусе ${st.status}${st.error_message ? `: ${st.error_message}` : ""}`, accessToken),
      });
    }
  }
  if (!ready) {
    throw new ThreadsApiError({
      kind: "timeout",
      message: "Threads: контейнер ответа не обработался за отведённое время",
      retryable: false,
    });
  }

  // Шаг 3: публикация. Без повтора: дубль ответа клиенту хуже, чем отказ.
  const publishBody = await requestJson(
    params,
    {
      method: "POST",
      url: buildUrl(params, `${params.userId}/threads_publish`),
      form: { creation_id: containerId, access_token: accessToken },
    },
    "публикация ответа",
    { markOutcomeUnknown: true }
  );
  const published = IdResponseSchema.safeParse(publishBody);
  if (!published.success) {
    // Meta ответила успехом, но id не разобрать: ответ, скорее всего, уже вышел.
    throw new ThreadsApiError({
      kind: "invalid_response",
      message: "Threads: публикация ответа — ответ не по схеме (ответ мог уже опубликоваться — не повторять, проверить через listReplies)",
      outcomeUnknown: true,
    });
  }
  return { id: published.data.id };
}

/**
 * Скрыть или показать ответ: `POST /{threads-reply-id}/manage_reply` с `hide=true|false`.
 * Ответ сервера: `{ "success": true }`. Право: `threads_manage_replies`.
 * Ограничение документации: работает на ответах ПЕРВОГО уровня; скрытие
 * распространяется на вложенные, а вложенный ответ отдельно скрыть нельзя.
 * Повтор: это POST, но с фиксированным значением `hide`; документация не
 * называет его идемпотентным — нет данных, поэтому не повторяем.
 * https://developers.facebook.com/documentation/threads/reply-management
 * https://developers.facebook.com/documentation/threads/reference/reply-management
 */
export async function setReplyHidden(
  params: { replyId: string; hidden: boolean; accessToken: string } & ThreadsCallOptions
): Promise<{ success: boolean }> {
  assertId(params.replyId, "replyId");
  const body = await requestJson(
    params,
    {
      method: "POST",
      url: buildUrl(params, `${params.replyId}/manage_reply`),
      form: { hide: params.hidden ? "true" : "false", access_token: params.accessToken },
    },
    params.hidden ? "скрытие ответа" : "показ ответа"
  );
  const parsed = parseOrThrow(SuccessResponseSchema, body, params.accessToken, "скрытие ответа");
  if (!parsed.success) {
    throw new ThreadsApiError({ kind: "permanent", message: "Threads: manage_reply вернул success=false" });
  }
  return parsed;
}

/**
 * Длина текста по правилу Threads: обычный символ (графема) = 1, эмодзи = число
 * его байт в UTF-8 («Emojis are counted as the number of UTF-8 bytes»,
 * страница Posts). Как Meta считает кириллицу и таджикские буквы, документация
 * прямо не говорит (сказано только «characters») — нет данных; считаем их по 1.
 */
export function threadsTextLength(text: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let total = 0;
  for (const { segment } of segmenter.segment(text)) {
    total += /\p{Extended_Pictographic}/u.test(segment) ? Buffer.byteLength(segment, "utf8") : 1;
  }
  return total;
}

// ─────────────────────────── Внутреннее ───────────────────────────

function listEdge(edge: "replies" | "conversation", params: ListRepliesParams): Promise<ThreadsReplyPage> {
  assertId(params.mediaId, "mediaId");
  if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 1)) {
    throw new RangeError("limit должен быть целым числом ≥ 1");
  }
  const query: Record<string, string> = { fields: REPLY_FIELDS };
  if (params.reverse !== undefined) query.reverse = String(params.reverse);
  if (params.limit !== undefined) query.limit = String(params.limit);
  if (params.after) query.after = params.after;
  query.access_token = params.accessToken;
  const what = edge === "replies" ? "чтение ответов" : "чтение беседы";
  return requestJson(params, { method: "GET", url: buildUrl(params, `${params.mediaId}/${edge}`, query) }, what).then((body) => {
    const page = parseOrThrow(ThreadsReplyPageSchema, body, params.accessToken, what);
    const before = page.paging?.cursors?.before ?? null;
    const after = page.paging?.cursors?.after ?? null;
    return {
      replies: page.data.map(toReply),
      nextCursor: after && after !== params.after && (page.data.length > 0 || page.paging?.next) ? after : null,
      cursors: { before, after },
    };
  });
}

function toReply(r: z.infer<typeof ThreadsReplySchema>): ThreadsReply {
  return {
    id: r.id,
    text: r.text ?? null,
    username: r.username ?? null,
    timestamp: r.timestamp ?? null,
    mediaType: r.media_type ?? null,
    permalink: r.permalink ?? null,
    hasReplies: r.has_replies ?? null,
    rootPostId: r.root_post ?? null,
    replyToId: r.replied_to ?? null,
    isReply: r.is_reply ?? null,
    isOwnedByMe: r.is_reply_owned_by_me ?? null,
    hideStatus: r.hide_status ?? null,
  };
}

function assertReplyText(text: string): void {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new ThreadsReplyTextError("Текст ответа пустой", 0, THREADS_REPLY_TEXT_MAX);
  }
  const length = threadsTextLength(text);
  if (length > THREADS_REPLY_TEXT_MAX) {
    // Не обрезаем молча: обрезанный ответ клиенту может потерять смысл или номер.
    throw new ThreadsReplyTextError(
      `Текст ответа длиннее предела Threads: ${length} из ${THREADS_REPLY_TEXT_MAX} (эмодзи считаются по байтам UTF-8)`,
      length,
      THREADS_REPLY_TEXT_MAX
    );
  }
}

/** id в путь идёт как есть — пропускаем только цифры/буквы/_/-, чтобы не сломать путь. */
function assertId(value: string, name: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError(`${name}: ожидается id Threads (цифры и буквы)`);
  }
}

function buildUrl(opts: ThreadsCallOptions, path: string, query?: Record<string, string>): string {
  const base = (opts.baseUrl ?? THREADS_GRAPH_BASE).replace(/\/+$/, "");
  const qs = query ? `?${new URLSearchParams(query).toString()}` : "";
  return `${base}/${THREADS_API_VERSION}/${path}${qs}`;
}

interface RequestSpec {
  method: "GET" | "POST";
  url: string;
  form?: Record<string, string>;
}

/**
 * Один вызов API с таймаутом на каждую попытку. Повторяет ТОЛЬКО GET и только
 * временные сбои (сеть, таймаут, HTTP 5xx, коды Graph 1/2, `is_transient`).
 * Лимит запросов не повторяем сами: частый повтор лишь продлит блокировку.
 */
async function requestJson(
  opts: ThreadsCallOptions & { accessToken: string },
  spec: RequestSpec,
  what: string,
  flags: { markOutcomeUnknown?: boolean } = {}
): Promise<unknown> {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const delays = spec.method === "GET" ? opts.retryDelaysMs ?? READ_RETRY_DELAYS_MS : [];
  const token = opts.accessToken;

  for (let attempt = 0; ; attempt++) {
    let error: ThreadsApiError;
    try {
      // Свежий сигнал на КАЖДУЮ попытку (урок fetchWithRetry от 20.08.2026).
      const init: RequestInit = { method: spec.method, signal: AbortSignal.timeout(timeoutMs) };
      if (spec.form) {
        init.headers = { "Content-Type": "application/x-www-form-urlencoded" };
        init.body = new URLSearchParams(spec.form).toString();
      }
      const res = await doFetch(spec.url, init);
      const body = await readBody(res);
      if (res.ok) return body;
      error = classifyHttpError(res.status, body, token, what);
    } catch (err) {
      error = classifyThrown(err, token, what, spec.method === "POST" && !!flags.markOutcomeUnknown);
    }

    if (flags.markOutcomeUnknown && (error.kind === "transient" || error.kind === "timeout" || error.status >= 500)) {
      // Публикация: сбой 5xx/сеть/таймаут не доказывает, что ответ не вышел.
      error = new ThreadsApiError({
        kind: error.kind,
        message: `${error.message} (ответ мог уже опубликоваться — не повторять, проверить через listReplies)`,
        status: error.status,
        code: error.code,
        subcode: error.subcode,
        retryable: false,
        outcomeUnknown: true,
      });
    }
    const canRetry = spec.method === "GET" && (error.kind === "transient" || error.kind === "timeout");
    if (!canRetry || attempt >= delays.length) throw error;
    opts.logger?.warn(`Threads: ${what} — временный сбой, повтор ${attempt + 1} из ${delays.length}`, {
      kind: error.kind,
      status: error.status,
      code: error.code,
    });
    await sleep(delays[attempt]);
  }
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { __nonJson: true };
  }
}

function classifyHttpError(status: number, body: unknown, token: string, what: string): ThreadsApiError {
  const parsed = GraphErrorBodySchema.safeParse(body);
  const e = parsed.success ? parsed.data.error : undefined;
  const code = e?.code ?? null;
  const subcode = e?.error_subcode ?? null;
  const metaMessage = e?.message ? redact(e.message, token) : `HTTP ${status}`;
  const message = `Threads: ${what} — ${metaMessage}`;
  const base = { message, status, code, subcode };

  // Коды из https://developers.facebook.com/docs/graph-api/guides/error-handling
  // и https://developers.facebook.com/docs/graph-api/overview/rate-limiting.
  // Отдельного списка кодов для Threads в документации нет — нет данных;
  // берём общие коды Graph API.
  if (code === 190 || code === 102 || (subcode !== null && [458, 459, 460, 463, 464, 467, 492].includes(subcode))) {
    return new ThreadsApiError({ ...base, kind: "auth", retryable: false });
  }
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 341) {
    return new ThreadsApiError({ ...base, kind: "rate_limit", retryable: true });
  }
  if (code === 3 || code === 10 || (code !== null && code >= 200 && code <= 299)) {
    return new ThreadsApiError({ ...base, kind: "permission", retryable: false });
  }
  if (code === 1 || code === 2 || e?.is_transient === true || (status >= 500 && code === null)) {
    return new ThreadsApiError({ ...base, kind: "transient", retryable: true });
  }
  if (status === 401) return new ThreadsApiError({ ...base, kind: "auth", retryable: false });
  if (status === 403) return new ThreadsApiError({ ...base, kind: "permission", retryable: false });
  if (status === 429) return new ThreadsApiError({ ...base, kind: "rate_limit", retryable: true });
  if (status >= 500) return new ThreadsApiError({ ...base, kind: "transient", retryable: true });
  // 368 (временная блокировка за нарушение правил), 506 (дубль) и прочее —
  // осмысленный отказ: сам повтор не поможет.
  return new ThreadsApiError({ ...base, kind: "permanent", retryable: false });
}

function classifyThrown(err: unknown, token: string, what: string, outcomeUnknown: boolean): ThreadsApiError {
  if (err instanceof ThreadsApiError) return err;
  const name = (err as { name?: string })?.name;
  const isTimeout = name === "TimeoutError" || name === "AbortError";
  const raw = err instanceof Error ? err.message : String(err);
  return new ThreadsApiError({
    kind: isTimeout ? "timeout" : "transient",
    message: redact(`Threads: ${what} — ${isTimeout ? "нет ответа за отведённое время" : `сетевой сбой: ${raw}`}`, token),
    retryable: !outcomeUnknown,
    outcomeUnknown,
  });
}

function parseOrThrow<T extends z.ZodTypeAny>(schema: T, body: unknown, token: string, what: string): z.output<T> {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const where = r.error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "(корень)"}: ${i.message}`)
    .join("; ");
  return throwInvalid(redact(`Threads: ${what} — ответ не по схеме (${where})`, token));
}

function throwInvalid(message: string): never {
  throw new ThreadsApiError({ kind: "invalid_response", message, retryable: false });
}

/** Вырезает ключ из любой строки (в том числе в URL-кодированном виде). */
function redact(text: string, token: string): string {
  if (!token) return text;
  let out = text;
  for (const variant of new Set([token, encodeURIComponent(token)])) {
    if (variant) out = out.split(variant).join("***");
  }
  return out;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
