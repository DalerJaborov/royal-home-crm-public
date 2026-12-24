import fsp from "node:fs/promises";
import { openAsBlob } from "node:fs";
import { isInsideTelegramFilesDir } from "../messengers/attachments.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { admitOutbound, noteOutboundUndelivered, OutboundBlockedError, type OutboundOrigin } from "../lib/outboundShield.js";
import { logSystemError } from "../lib/systemError.js";
import { describeError } from "../lib/describeError.js";
import { raiseChannelKeyAlarm } from "../lib/channelKeyAlarm.js";
import { requireModerationAccepted, telegramDeleteOutcome, type ModerationOutcome } from "../messengers/commentModerationOutcome.js";
import { noteSentResult } from "./sentMessageLog.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;

/**
 * АДРЕС BOT API. По умолчанию — облако Telegram, как было: без переменной
 * окружения поведение не меняется ни на байт, и откат с локального сервера
 * обратно — это удаление одной переменной, а не правка кода.
 *
 * `TELEGRAM_API_BASE_URL=http://telegram-bot-api:8081` переключает бота на свою
 * копию Bot API (github.com/tdlib/telegram-bot-api, запуск с `--local`). Что это
 * даёт, дословно из core.telegram.org/bots/api: «Download files without a size
 * limit», «Upload files up to 2000 MB», «Receive the absolute local path as a
 * value of the file_path field without the need to download the file».
 *
 * ⚠️ Переключение односторонее на 10 минут: перед первым запуском на своём
 * сервере бота ОБЯЗАНО разлогинить в облаке (метод logOut, «You must log out the
 * bot before running it locally»), и вернуться в облако раньше чем через 10
 * минут Telegram не даст. Порядок — ops/telegram-local-botapi.md.
 */
const CLOUD_API_ROOT = "https://api.telegram.org";
const API_ROOT = (process.env.TELEGRAM_API_BASE_URL || CLOUD_API_ROOT).replace(/\/+$/, "");

/** Свой сервер это или облако. От этого зависят пределы размеров и то, отдаёт ли
 *  getFile путь на диске вместо адреса для скачивания. */
export const IS_LOCAL_BOT_API = API_ROOT !== CLOUD_API_ROOT;

const BASE_URL = TOKEN ? `${API_ROOT}/bot${TOKEN}` : null;

export function isTelegramEnabled(): boolean {
  return !!BASE_URL;
}

/**
 * МАСКИРУЕТ ТОКЕН БОТА ВНУТРИ ПУТИ НА ТОМЕ СВОЕГО BOT API-СЕРВЕРА (24.09.2026).
 *
 * `--local` раскладывает файлы по подкаталогу с именем самого бота, и `getFile`
 * отдаёт АБСОЛЮТНЫЙ путь вида `/var/lib/telegram-bot-api/<TOKEN>/videos/file_1.mp4`
 * — токен лежит в пути буквально, не только в URL скачивания. Без маскировки он
 * утёк бы в `journalctl`/«Здоровье системы» при первой же ошибке копирования или
 * строке ночной уборки тома (lib/telegramBotApiCleanup.ts).
 */
export function maskTelegramFilePath(value: string): string {
  if (!TOKEN) return value;
  return value.split(TOKEN).join("<bot-token>");
}

/** Обычный вызов Telegram API: секунды. Долгий ответ здесь — это уже отказ. */
const CALL_TIMEOUT_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ОТВЕТ TELEGRAM НА 429 (aудит «монтажёр ↔ CRM», 21.09.2026). Помимо обычного
 * `ok:false`, лимит частоты возвращает `error_code:429` и
 * `parameters.retry_after` — секунды, через которые можно повторить попытку.
 * core.telegram.org/bots/api#making-requests: «In case of an unsuccessful
 * request, […] the field 'parameters' […] can help to automatically handle
 * the error, e.g. […] retry after the specified number of seconds returned
 * in the 'retry_after' parameter». Дословно, а не «на глаз».
 */
export interface TelegramApiResponse<T> {
  ok: boolean;
  description?: string;
  error_code?: number;
  /** `migrate_to_chat_id` — ResponseParameters Bot API: «The group has been migrated to a supergroup with
   *  the specified identifier» (core.telegram.org/bots/api#responseparameters). */
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
  result?: T;
}

/**
 * Сколько раз ждать `retry_after` и повторять один и тот же вызов, прежде чем
 * сдаться. Не бесконечно: у монтажа есть очередь, а не только Telegram, и
 * зависший навсегда вызов держал бы её как зависшая транзакция. Три попытки —
 * это до нескольких МИНУТ ожидания суммарно (retry_after обычно секунды,
 * изредка десятки при перегрузке облака), с запасом на то, что лимит сам
 * снимется, но без риска зависнуть на объекте навсегда.
 */
const MAX_RATE_LIMIT_RETRIES = 3;
/** +1с сверх того, что просит Telegram, — тот же запас, что и у паузы между
 *  отправками (TELEGRAM_SEND_PAUSE_MS в lib/videoHandoff.ts): часы нашего
 *  сервера и Bot API не гарантированно синхронны день в день. */
const RATE_LIMIT_EXTRA_MS = 1_000;
/**
 * ДОЛЬШЕ МИНУТЫ НЕ ЖДЁМ (аудит 23.09.2026, круг 3, №85). При flood-wait
 * Telegram просит паузу и в сотни, и в тысячи секунд, а ожидание стоит
 * посреди цепочки сообщений одного чата (или задачи по расписанию): всё за
 * ней стояло столько же. Больше минуты — честный отказ сразу, повтор решит
 * вызывающий (очередь монтажа, следующий тик).
 */
const MAX_RETRY_AFTER_SEC = 60;

/** Сколько ждать перед повтором после 429 — или null, если повторять не надо. */
export function telegramRetryDelayMs(data: TelegramApiResponse<unknown>, attempt: number): number | null {
  const after = data.parameters?.retry_after;
  if (data.error_code !== 429 || typeof after !== "number" || attempt >= MAX_RATE_LIMIT_RETRIES) return null;
  if (!(after >= 0) || after > MAX_RETRY_AFTER_SEC) return null;
  return after * 1000 + RATE_LIMIT_EXTRA_MS;
}

export class TelegramApiError extends Error {
  /** Новый id, если обычную группу превратили в супергруппу (ResponseParameters.migrate_to_chat_id). */
  public readonly migrateToChatId?: number;
  /** Сколько секунд Telegram просит подождать при 429 (ResponseParameters.retry_after). */
  public readonly retryAfterSec?: number;
  constructor(public readonly errorCode: number | undefined, method: string, description: string, parameters?: TelegramApiResponse<unknown>["parameters"]) {
    super(`Telegram API ${method}: ${description}`);
    if (typeof parameters?.migrate_to_chat_id === "number") this.migrateToChatId = parameters.migrate_to_chat_id;
    if (typeof parameters?.retry_after === "number") this.retryAfterSec = parameters.retry_after;
  }
}

/**
 * Куда переехала группа, если отказ Telegram это сообщает; иначе null. Число принимается только как
 * id супергруппы (отрицательное, префикс -100): по документации оно укладывается в 52 бита, так что
 * Number его не портит, а чужое значение здесь не нужно никому.
 */
export function telegramMigratedChatId(err: unknown): string | null {
  const id = err instanceof TelegramApiError ? err.migrateToChatId : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) && String(id).startsWith("-100") ? String(id) : null;
}

async function call<T>(method: string, body: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS, validateResult?: (data: unknown, status: number) => T, beforePost?: () => Promise<void>, singleAttempt = false): Promise<T> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  for (let attempt = 0; ; attempt++) {
    // Без таймаута зависшее соединение вешает вызов навсегда. Для long polling это
    // означает тихо умерший бот: цикл опроса стоит на одном fetch, ошибки нет,
    // журнал молчит, клиентам никто не отвечает.
    await beforePost?.();
    const res = await fetch(`${BASE_URL}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as TelegramApiResponse<T>;
    if (data.ok) {
      const result = validateResult ? validateResult(data, res.status) : data.result as T;
      // Номер своего сообщения в личке — чтобы потом удалить его по просьбе (sentMessageLog.ts).
      noteSentResult(method, body.chat_id, data.result);
      return result;
    }
    const waitMs = telegramRetryDelayMs(data, attempt);
    if (!singleAttempt && waitMs !== null) {
      await sleep(waitMs);
      continue;
    }
    // 401 — ключ бота отозван или заменён в BotFather: молчит весь Telegram (channelKeyAlarm.ts).
    if (data.error_code === 401) {
      void raiseChannelKeyAlarm({
        key: "telegram-bot",
        label: "Telegram-бот",
        detail: data.description ?? "Unauthorized",
        source: "telegram",
        fix: "Проверьте ключ бота TELEGRAM_BOT_TOKEN на сервере (BotFather → /token).",
      });
    }
    throw new TelegramApiError(data.error_code, method, data.description ?? "неизвестная ошибка", data.parameters);
  }
}

/** Предел Telegram на текст одного сообщения. Сверх него API отвергает ЦЕЛИКОМ. */
const MESSAGE_MAX_CHARS = 4096;

/**
 * Режем длинный текст на куски ≤4096 по границе строки/пробела: длинный ответ
 * (сотрудник вставил список объектов, модель разошлась) раньше ронял отправку
 * целиком — клиент не получал НИЧЕГО, а в журнале лежал «message is too long».
 */
export function splitTelegramText(text: string): string[] {
  if (text.length <= MESSAGE_MAX_CHARS) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MESSAGE_MAX_CHARS) {
    const window = rest.slice(0, MESSAGE_MAX_CHARS);
    const cutAt = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
    const cut = cutAt > MESSAGE_MAX_CHARS / 2 ? cutAt : MESSAGE_MAX_CHARS;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function sendMessage(
  chatId: string,
  text: string,
  replyToMessageId?: number,
  directMessagesTopicId?: number,
  /**
   * ЩИТ ИСХОДЯЩИХ (17.09.2026, lib/outboundShield.ts) — `origin: "staff"` снимает
   * с сообщения все ограничения: живой сотрудник отвечает клиенту из CRM.
   * Умолчание — бот.
   */
  outbound?: { origin?: OutboundOrigin; beforePost?: () => Promise<void>; requireReply?: boolean; singleAttempt?: boolean; messageThreadId?: number;
    /** Без звука и вибрации (disable_notification): ночные служебные сообщения сотрудникам. */ silent?: boolean }
): Promise<unknown> {
  /**
   * ЩИТ СТОРОЖИТ ТОЛЬКО КЛИЕНТСКИЕ ЧАТЫ (`onlyIfKnown`).
   *
   * Через эту же функцию уходят служебные сообщения сотрудникам: привязка чата,
   * квитанции монтажёру, отчёты. Диалог становится «известным» щиту ровно тогда,
   * когда в него пришло настоящее входящее клиента (telegram/bot.ts →
   * handleClientMessages), поэтому служебные чаты проходят не тронутыми, а
   * клиентские — по всем правилам. Чат, привязанный к учётке сотрудника, щит
   * пропускает, даже если «знает» его с тех времён, когда человек писал боту
   * как клиент (lib/outboundShield.ts::isLinkedStaffChat, 17.11.2026).
   */
  const verdict = await admitOutbound({
    channel: "TELEGRAM",
    /**
     * DIRECT MESSAGES — КЛЮЧ ПО СОБЕСЕДНИКУ, А НЕ ПО КАНАЛУ (правка 22.09.2026).
     *
     * В инбоксе Direct Messages `chat_id` один на всех написавших, людей
     * разносит только `direct_messages_topic_id`. С ключом по `chatId` щит
     * считал бы реплики РАЗНЫМ людям монологом одному и поставил бы паузу
     * сразу всему каналу. Составной ключ понимает и lib/outboundShield.ts
     * (см. directKey там), когда ставит и снимает паузу.
     */
    subscriberId: directMessagesTopicId ? `${chatId}:${directMessagesTopicId}` : chatId,
    text,
    origin: outbound?.origin,
    onlyIfKnown: true,
  });
  if (!verdict.allowed) {
    console.warn(`[щит] TELEGRAM → ${chatId}: ${verdict.reasonText}`);
    throw new OutboundBlockedError(verdict);
  }

  // Без parse_mode: текст клиентского бота — обычная человеческая речь, разметки
  // в нём нет, а любой знак < или & в режиме HTML ронял отправку целиком.
  // Куски шлём последовательно — порядок частей обязан сохраниться.
  //
  // reply_to_message_id — только у ПЕРВОГО куска: длинный ответ, разрезанный
  // на части, в Telegram не может «отвечать сам себе» вторым куском — тредом
  // остаётся исходный комментарий, остальные части идут ниже без привязки.
  //
  // direct_messages_topic_id (01.09.2026) — ответ в Direct Messages канала:
  // все отправители делят один и тот же chat_id (сам канал), Telegram
  // разносит их только этим полем. Без него ответ ушёл бы «куда-то в канал»,
  // а не конкретному человеку.
  let last: unknown;
  let first = true;
  for (const part of splitTelegramText(text)) {
    // Только доставленные в счёт щита «подряд» (18.11.2026): явный отказ Telegram на первом куске — ничего не ушло.
    if (first) {
      try {
        last = await sendTextPart(part);
      } catch (err) {
        // Только явный отказ Telegram (4xx): 5xx — исход неизвестен, счёт не возвращаем (ревью #283, Н1).
        if (err instanceof TelegramApiError && typeof err.errorCode === "number" && err.errorCode >= 400 && err.errorCode < 500) {
          void noteOutboundUndelivered(verdict);
        }
        throw err;
      }
      first = false;
      continue;
    }
    last = await sendTextPart(part);
  }
  return last;

  async function sendTextPart(part: string): Promise<unknown> {
    return call("sendMessage", {
      chat_id: chatId,
      text: part,
      ...(outbound?.messageThreadId ? { message_thread_id: outbound.messageThreadId } : {}),
      ...(outbound?.silent ? { disable_notification: true } : {}),
      ...(directMessagesTopicId ? { direct_messages_topic_id: directMessagesTopicId } : {}),
      ...(first && replyToMessageId ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: !outbound?.requireReply } : {}),
    }, CALL_TIMEOUT_MS, outbound?.requireReply ? (data, status) => {
      if (status < 200 || status >= 300 || !data || typeof data !== "object" || !("ok" in data) || data.ok !== true || ("success" in data && data.success === false) || "error_code" in data || !("result" in data)) throw new Error("Telegram public reply unconfirmed");
      return (data as TelegramApiResponse<unknown>).result;
    } : undefined, outbound?.beforePost, outbound?.singleAttempt);
  }
}

/** Кнопка инлайн-клавиатуры: либо действие внутри бота (callback_data,
 *  обрабатывается в telegram/bot.ts → handleCallbackQuery), либо открытие
 *  сайта Mini App'ом (web_app) — Telegram сам разворачивает его в iframe/
 *  WebView внутри клиента, не выходя в системный браузер. */
/**
 * Цвет кнопки (Bot API 9.4, 09.02.2026, core.telegram.org/bots/api-changelog): primary — синий, success — зелёный,
 * danger — красный. Старые клиенты поле пропускают и рисуют обычную кнопку.
 */
export type TelegramButtonStyle = "primary" | "success" | "danger";
export type TelegramInlineButton =
  | { text: string; callback_data: string; style?: TelegramButtonStyle }
  | { text: string; web_app: { url: string }; style?: TelegramButtonStyle }
  | { text: string; url: string; style?: TelegramButtonStyle };

/** Инлайн-кнопки под сообщением (19.08.2026) — в отличие от reply-клавиатуры
 *  (requestContact) не занимают полосу ввода и остаются под конкретным
 *  сообщением, а не «висят» до следующего remove_keyboard. buttons — массив
 *  рядов, в ряду одна-две кнопки: больше не помещается на маленьком экране. */
export function sendMessageWithButtons(
  chatId: string,
  text: string,
  buttons: TelegramInlineButton[][],
  /** Ответом на сообщение (общая группа: карточка помощника под просьбой автора). */
  replyToMessageId?: number,
  messageThreadId?: number,
): Promise<TelegramSentMessage> {
  return call<TelegramSentMessage>("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: { inline_keyboard: buttons },
    ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true } : {}),
  });
}

/**
 * Обязательный ответ на нажатие инлайн-кнопки. Без него Telegram держит на
 * кнопке крутящийся индикатор загрузки у клиента до таймаута — выглядит как
 * зависший бот, даже если сам сценарий уже отработал.
 */
export function answerCallbackQuery(callbackQueryId: string, text?: string): Promise<unknown> {
  return call("answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
}

/**
 * Ответ на нажатие ссылкой: Telegram откроет её только нажавшему (Bot API, answerCallbackQuery.url: для обычного бота —
 * ссылки вида t.me/<бот>?start=XXXX). Шабнам: кнопка «Подключиться» в группе (telegram/assistantGroupLink.ts).
 */
export function answerCallbackQueryWithUrl(callbackQueryId: string, url: string): Promise<unknown> {
  return call("answerCallbackQuery", { callback_query_id: callbackQueryId, url });
}

/** Удалить своё сообщение в любом чате (боту можно свои до 48 часов). false — Telegram отказал, без исключения. */
export async function deleteBotMessage(chatId: string, messageId: number): Promise<boolean> {
  try {
    await call("deleteMessage", { chat_id: chatId, message_id: messageId });
    return true;
  } catch {
    return false;
  }
}

/** Просит клиента поделиться номером через нативную кнопку Telegram —
 * телефон приходит уже верифицированным самим Telegram, без риска опечаток/фейков. */
export function requestContact(chatId: string, text: string): Promise<unknown> {
  return call("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: {
      keyboard: [[{ text: "📱 Поделиться номером телефона", request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    },
  });
}

export function removeKeyboard(chatId: string, text: string): Promise<unknown> {
  return call("sendMessage", { chat_id: chatId, text, reply_markup: { remove_keyboard: true } });
}

/**
 * Тап эмодзи на сообщение клиента (Bot API 7.0+, июнь 2024) — не отдельное
 * сообщение, а настоящая реакция под конкретной репликой.
 *
 * Провал не бросает исключение выше: реакция — украшение поверх разговора,
 * которое уже состоялся, её отказ не должен ронять основной ответ (тот же
 * принцип, что у showReadAndTyping в messengers/meta.ts).
 */
export async function setMessageReaction(chatId: string, messageId: number, emoji: string): Promise<"sent" | "unavailable" | "uncertain"> {
  try {
    await call("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji ? [{ type: "emoji", emoji }] : [],
    }, 2_500, undefined, undefined, true);
    return "sent";
  } catch (err) {
    console.warn("[telegram] Реакция не поставлена (косметика, на переписку не влияет):", describeError(err));
    if (err instanceof TelegramApiError && err.errorCode === 400
      && /REACTION_INVALID|REACTIONS_TOO_MANY|reaction (?:is )?(?:invalid|not allowed|not available)/iu.test(err.message)) return "unavailable";
    return "uncertain";
  }
}

/**
 * «ПЕЧАТАЕТ…» ПЕРЕД ОТВЕТОМ БОТА (03.10.2026, аудит audit-1, находка 6). Каналы
 * Meta показывают индикатор и держат паузу «набора» (routes/webhooks.ts), а
 * Telegram отвечал в ту же секунду, как модель закончила, — так пишет автомат.
 * Индикатор живёт ~5 секунд или до первого сообщения. В Direct Messages канала
 * нужен topicId, иначе индикатор не попадёт в нужный разговор.
 *
 * Провал не бросает: индикатор — украшение, ответ важнее (как setMessageReaction).
 */
export async function sendChatAction(
  chatId: string,
  directMessagesTopicId?: number,
  action: "typing" | "record_voice" | "upload_voice" | "upload_photo" | "upload_video" | "upload_document" | "choose_sticker" = "typing",
  messageThreadId?: number,
): Promise<void> {
  if (!BASE_URL) return;
  try {
    await call("sendChatAction", {
      chat_id: chatId,
      action,
      ...(directMessagesTopicId != null ? { direct_messages_topic_id: directMessagesTopicId } : {}),
      ...(messageThreadId != null ? { message_thread_id: messageThreadId } : {}),
    }, 2_000, undefined, undefined, true);
  } catch (err) {
    console.warn("[telegram] Индикатор действия не показан:", action, describeError(err));
  }
}

/**
 * ФОТО/ВИДЕО/ФАЙЛ/ГОЛОСОВОЕ КЛИЕНТУ (19.08.2026) — Telegram был единственным
 * каналом, где бот умел только текст: у WhatsApp/Instagram/Messenger отправка
 * медиа из инбокса уже была (см. messengers/meta.ts), а Telegram-клиенты
 * оставались без фото объекта и голосового ответа агента.
 *
 * Как и у Meta-каналов — ссылкой, не файлом в теле запроса: Telegram сам
 * скачивает файл по публичному адресу (тот же приём, что и у Graph API,
 * см. lib/outgoingMedia.ts / lib/outgoingVoice.ts). Не нужен multipart и
 * второй путь загрузки на сервер.
 */
/** Предел Telegram на подпись к медиа. Длиннее — отправка отвергается целиком,
 *  поэтому хвост честно обрезаем: вложение с укороченной подписью лучше, чем ничего. */
export const TELEGRAM_CAPTION_MAX_CHARS = 1024;
const CAPTION_MAX_CHARS = TELEGRAM_CAPTION_MAX_CHARS;
const fitCaption = (caption?: string) =>
  caption ? { caption: caption.length > CAPTION_MAX_CHARS ? `${caption.slice(0, CAPTION_MAX_CHARS - 1)}…` : caption } : {};

export function sendPhoto(chatId: string, photoUrl: string, caption?: string, options?: { singleAttempt?: boolean }): Promise<unknown> {
  return call("sendPhoto", { chat_id: chatId, photo: photoUrl, ...fitCaption(caption) }, CALL_TIMEOUT_MS, undefined, undefined, options?.singleAttempt);
}

/**
 * Отправка файла ДОКУМЕНТОМ, не видео (01.09.2026, lib/videoHandoff.ts — сырой
 * ролик для монтажёра). Разница принципиальна: sendVideo (даже отправленный
 * файлом, не ссылкой) ВСЕГДА пережимает видео под свой плеер-превью — монтажёр
 * получил бы уже испорченное качество, с которым и работать дальше. sendDocument
 * передаёт байты как есть, один в один, ценой того, что получатель открывает файл
 * обычным способом, без встроенного плеера, — для рабочего исходника это ровно
 * то, что нужно, плеер тут не важен.
 */
/**
 * Правит подпись уже отправленного сообщения (издание поста в канале) —
 * lib/publishedListingSync.ts зовёт это, когда меняется цена уже опубликованного
 * объекта, чтобы обновить пост в канале, а не слать дубль. В отличие от
 * Instagram Graph API (см. Property.publishedPostIds в schema.prisma), Telegram
 * Bot API editMessageCaption — стандартная, давно стабильная операция.
 */
/**
 * Снять пост из канала. Бот удаляет только СВОИ сообщения, и именно так посты
 * объектов туда и попадают (publishTelegramVideo). Ошибку не глотаем: «убрали
 * из соцсетей» обязано быть правдой, иначе ролик с неверным текстом продолжит
 * висеть, а в CRM будет написано, что его нет.
 */
export async function deleteChannelMessage(chatId: string, messageId: number): Promise<void> {
  await call("deleteMessage", { chat_id: chatId, message_id: messageId });
}

/**
 * Удалить сообщение в ЛИЧНОМ чате с ботом (10.11.2026, код Google Authenticator,
 * telegram/assistantStepUp.ts): в личке бот вправе удалять и входящие. Best-effort:
 * false — Telegram отказал (сообщению больше 48 часов, сеть), вызывающий решает сам.
 */
export async function deletePrivateMessage(chatId: string, messageId: number): Promise<boolean> {
  try {
    await call("deleteMessage", { chat_id: chatId, message_id: messageId });
    return true;
  } catch {
    return false;
  }
}

/** Comments need the actual deletion confirmation; other channel consumers keep their contract. */
export async function deleteChannelCommentMessage(chatId: string, messageId: number): Promise<ModerationOutcome> {
  return call("deleteMessage", { chat_id: chatId, message_id: messageId }, CALL_TIMEOUT_MS,
    (data, status) => requireModerationAccepted(telegramDeleteOutcome(data, status)));
}

/** Сообщение, которое вернул Telegram на отправку, — нужен только его номер. */
export interface TelegramSentMessage {
  message_id: number;
}

/** Правит текст и клавиатуру уже отправленного сообщения (модерация: убрать
 *  кнопки и дописать «✅ Одобрено …»). `buttons: null` — кнопки снять. */
export async function editMessageText(
  chatId: string,
  messageId: number,
  text: string,
  buttons?: TelegramInlineButton[][] | null
): Promise<void> {
  await call("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: text.slice(0, MESSAGE_MAX_CHARS),
    reply_markup: { inline_keyboard: buttons ?? [] },
  });
}

/** Меняет только кнопки под сообщением (текст, подпись и файл остаются): подменю «Фильтр» в карточке голоса. */
export async function editMessageReplyMarkup(chatId: string, messageId: number, buttons: TelegramInlineButton[][]): Promise<void> {
  await call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: buttons } });
}

/**
 * Альбом файлами с диска (модерация: фото объекта). До 10 элементов — предел
 * Telegram. `fs.openAsBlob` читает файл лениво, а не целиком в память: на
 * контейнере API 768 МБ десять снимков по 2-3 МБ разом ни к чему.
 */
export interface TelegramDiskPhotoOptions {
  singleAttempt?: boolean;
  replyTo?: number;
  messageThreadId?: number;
  parseMode?: "HTML";
  /** Отказ чата (400/403) приходит как TelegramApiError с кодом, а не как обычный Error; повтор после 429 остаётся. */
  typedErrors?: boolean;
}

function appendPhotoRouting(form: FormData, options?: TelegramDiskPhotoOptions): void {
  if (options?.replyTo) form.append("reply_parameters", JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }));
  if (options?.messageThreadId) form.append("message_thread_id", String(options.messageThreadId));
}

export async function sendMediaGroupFiles(
  chatId: string,
  items: Array<{ type: "photo" | "video"; path: string; caption?: string }>,
  timeoutMs = 120_000,
  options?: TelegramDiskPhotoOptions,
): Promise<TelegramSentMessage[]> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  const { openAsBlob } = await import("node:fs");
  const blobs = await Promise.all(items.slice(0, 10).map((item) => openAsBlob(item.path)));
  const result = await postMultipartWithRetry(
    `${BASE_URL}/sendMediaGroup`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      appendPhotoRouting(form, options);
      const media = items.slice(0, 10).map((item, i) => ({
        type: item.type,
        media: `attach://f${i}`,
        ...(item.caption && options?.parseMode
          ? { caption: item.caption, parse_mode: options.parseMode }
          : fitCaption(item.caption)),
      }));
      form.append("media", JSON.stringify(media));
      blobs.forEach((blob, i) => form.append(`f${i}`, blob, `f${i}${items[i]!.type === "photo" ? ".webp" : ".mp4"}`));
      return form;
    },
    timeoutMs,
    "sendMediaGroup (файлами)",
    options?.singleAttempt,
  );
  return result as TelegramSentMessage[];
}

/** Одно фото файлом с диска, по желанию с кнопками (модерация «по одному»). */
export async function sendPhotoFromDisk(
  chatId: string,
  filePath: string,
  caption?: string,
  buttons?: TelegramInlineButton[][],
  timeoutMs = 60_000,
  options?: TelegramDiskPhotoOptions,
): Promise<TelegramSentMessage> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  const { openAsBlob } = await import("node:fs");
  const blob = await openAsBlob(filePath);
  const result = await postMultipartWithRetry(
    `${BASE_URL}/sendPhoto`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      if (caption) {
        form.append("caption", options?.parseMode ? caption : caption.slice(0, CAPTION_MAX_CHARS));
        if (options?.parseMode) form.append("parse_mode", options.parseMode);
      }
      if (buttons) form.append("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
      appendPhotoRouting(form, options);
      form.append("photo", blob, "photo.webp");
      return form;
    },
    timeoutMs,
    "sendPhoto (с диска)",
    options?.singleAttempt,
    options?.typedErrors,
  );
  return result as TelegramSentMessage;
}

/**
 * Фото из памяти (28.11.2026, материалы Шабнам: итог дня, карточки рынка, поздравления). Картинка рисуется
 * SVG → sharp и на диск не кладётся. Подпись — HTML, если задан parseMode.
 */
export async function sendPhotoBuffer(
  chatId: string,
  image: Buffer,
  caption?: string,
  buttons?: TelegramInlineButton[][],
  options?: TelegramDiskPhotoOptions,
): Promise<TelegramSentMessage> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  const result = await postMultipartWithRetry(
    `${BASE_URL}/sendPhoto`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      if (caption) {
        form.append("caption", options?.parseMode ? caption : caption.slice(0, CAPTION_MAX_CHARS));
        if (options?.parseMode) form.append("parse_mode", options.parseMode);
      }
      if (buttons?.length) form.append("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
      appendPhotoRouting(form, options);
      form.append("photo", new Blob([new Uint8Array(image)], { type: "image/png" }), "card.png");
      return form;
    },
    60_000,
    "sendPhoto (из памяти)",
    options?.singleAttempt,
  );
  return result as TelegramSentMessage;
}

/** Стикер по file_id (поздравления Шабнам в группе). */
export async function sendStickerById(chatId: string, fileId: string, messageThreadId?: number): Promise<unknown> {
  return call("sendSticker", { chat_id: chatId, sticker: fileId, ...(messageThreadId ? { message_thread_id: messageThreadId } : {}) }, CALL_TIMEOUT_MS, undefined, undefined, true);
}

/** Гифка по ссылке (GIPHY, «жизнь Шабнам» 29.11.2026): Telegram сам скачивает mp4/gif по URL. */
export async function sendAnimationByUrl(chatId: string, url: string, caption?: string, messageThreadId?: number): Promise<unknown> {
  return call("sendAnimation", {
    chat_id: chatId, animation: url, ...(caption ? { caption, parse_mode: "HTML" } : {}),
    ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
  }, CALL_TIMEOUT_MS, undefined, undefined, true);
}

/** Публичный набор стикеров по имени (t.me/addstickers/<name>): file_id и эмодзи каждого стикера. */
export async function getStickerSetStickers(name: string): Promise<Array<{ fileId: string; emoji: string; fileUniqueId: string }>> {
  const set = await call<{ stickers?: Array<{ file_id?: string; file_unique_id?: string; emoji?: string }> }>("getStickerSet", { name }, CALL_TIMEOUT_MS, undefined, undefined, true);
  return (set.stickers ?? []).flatMap((s) => (s.file_id ? [{ fileId: s.file_id, emoji: s.emoji ?? "", fileUniqueId: s.file_unique_id ?? "" }] : []));
}

/** Видео файлом с диска, лениво (см. sendMediaGroupFiles) — ролик агента бывает сотни МБ.
 *  `buttons` — инлайн-кнопки под самим видео (проверка готового ролика модератором,
 *  lib/clipReview.ts, 25.09.2026): видео, а не документ, чтобы смотреть прямо в чате. */
/**
 * Экранные размеры, длительность и обложка ролика (26.10.2026). Без них Telegram
 * гадает сам: чёрный кадр с «00:00», портретный ролик ложится боком
 * (lib/clipReviewPreview.ts).
 */
export interface SendVideoMeta {
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
  /** JPEG не больше 320 по стороне. */
  thumbnailPath?: string | null;
  /** protect_content: запрет пересылки и сохранения (видеоуроки в личке). */
  protectContent?: boolean;
}

/** Ответ sendVideo с диска: кроме номера сообщения — file_id видео, чтобы слать дальше по нему. */
export interface TelegramSentVideo extends TelegramSentMessage {
  video?: { file_id?: string };
}

export async function sendVideoFromDisk(
  chatId: string,
  filePath: string,
  caption?: string,
  timeoutMs = 300_000,
  buttons?: TelegramInlineButton[][],
  meta?: SendVideoMeta
): Promise<TelegramSentVideo> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  const { openAsBlob } = await import("node:fs");
  const blob = await openAsBlob(filePath);
  const thumb = meta?.thumbnailPath ? await openAsBlob(meta.thumbnailPath).catch(() => null) : null;
  const result = await postMultipartWithRetry(
    `${BASE_URL}/sendVideo`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      if (caption) form.append("caption", caption.slice(0, CAPTION_MAX_CHARS));
      form.append("supports_streaming", "true");
      if (meta?.protectContent) form.append("protect_content", "true");
      if (meta?.width) form.append("width", String(meta.width));
      if (meta?.height) form.append("height", String(meta.height));
      if (meta?.durationSec && meta.durationSec > 0) form.append("duration", String(Math.round(meta.durationSec)));
      if (thumb) form.append("thumbnail", thumb, "thumb.jpg");
      if (buttons) form.append("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
      form.append("video", blob, "video.mp4");
      return form;
    },
    timeoutMs,
    "sendVideo (с диска)",
    false,
    true
  );
  return result as TelegramSentVideo;
}

/** Повторная отправка уже загруженного видео по Telegram file_id (без загрузки файла). */
export async function sendVideoByFileId(
  chatId: string,
  fileId: string,
  caption?: string,
  options?: { protectContent?: boolean; timeoutMs?: number }
): Promise<TelegramSentMessage> {
  return call<TelegramSentMessage>(
    "sendVideo",
    {
      chat_id: chatId,
      video: fileId,
      supports_streaming: true,
      ...(options?.protectContent ? { protect_content: true } : {}),
      ...fitCaption(caption),
    },
    options?.timeoutMs ?? 60_000
  );
}

/**
 * Подпись уже отправленного медиа. `buttons` не передан — клавиатуру не трогаем
 * (посты канала); `null` — снять кнопки (решение по ролику на проверке).
 *
 * «message is not modified» — НЕ отказ (25.09.2026): подпись под постом уже
 * ровно такая, какую мы шлём, то есть цель достигнута. Раньше это летело
 * исключением, и «Обновить подписи» / обновление концовок писали в журнал
 * ошибку на каждый объект, где текст не поменялся (тот же приём, что уже
 * стоит в lib/telegramModeration.ts для editMessageText).
 */
export async function editMessageCaption(
  chatId: string,
  messageId: number,
  caption: string,
  buttons?: TelegramInlineButton[][] | null,
  singleAttempt = false
): Promise<void> {
  try {
    await call("editMessageCaption", {
      chat_id: chatId,
      message_id: messageId,
      caption: caption.slice(0, 1024),
      ...(buttons !== undefined ? { reply_markup: { inline_keyboard: buttons ?? [] } } : {}),
    }, CALL_TIMEOUT_MS, undefined, undefined, singleAttempt);
  } catch (err) {
    if (err instanceof Error && /message is not modified/i.test(err.message)) return;
    throw err;
  }
}

/**
 * Общий POST multipart с тем же ожиданием retry_after, что и у call() выше —
 * sendDocument/sendVideo файлом идут своим fetch (FormData, не JSON-тело) и
 * раньше вообще не знали про 429, хотя объект с 15-30 роликами (потолок
 * Settings.propertyVideoMaxCount — 30) на отправке подряд как раз в него
 * упирается первым.
 */
async function postMultipartWithRetry(
  url: string,
  buildForm: () => FormData,
  timeoutMs: number,
  label: string,
  singleAttempt = false,
  /** Бросать TelegramApiError с кодом (400/403…) и без singleAttempt: повтор после 429 остаётся. */
  typedErrors = false,
): Promise<unknown> {
  let sentChatId: unknown;
  for (let attempt = 0; ; attempt++) {
    const form = buildForm();
    sentChatId = form.get("chat_id");
    const res = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as TelegramApiResponse<unknown>;
    if (data.ok) {
      noteSentResult(url.slice(url.lastIndexOf("/") + 1), sentChatId, data.result);
      return data.result;
    }
    const waitMs = singleAttempt ? null : telegramRetryDelayMs(data, attempt);
    if (waitMs !== null) {
      await sleep(waitMs);
      continue;
    }
    if (singleAttempt || typedErrors) throw new TelegramApiError(data.error_code, label, data.description ?? "неизвестная ошибка", data.parameters);
    throw new Error(`Telegram API ${label}: ${data.description ?? "неизвестная ошибка"}`);
  }
}

/** Что Bot API реально прислал в ответ на sendDocument — нужен `document.file_id`
 *  (24.09.2026, досылка по file_id): один раз загруженный файл дальше пересылается
 *  этой строкой (`sendDocument` ниже принимает file_id вместо URL), без повторного
 *  чтения с диска. `document` может отсутствовать в теории (Bot API его не гарантирует
 *  документированно) — вызывающий код обязан пережить `undefined` молча. */
export interface TelegramSentDocument extends TelegramSentMessage {
  document?: TelegramDocument;
}

export const TELEGRAM_DOCUMENT_STAGING_PREFIX = "crm-telegram-document-";

async function sendLocalDocument(
  chatId: string,
  source: string,
  filename: string,
  caption: string | undefined,
  timeoutMs: number,
  singleAttempt: boolean,
  buttons?: TelegramInlineButton[][]
): Promise<TelegramSentDocument> {
  const root = process.env.TELEGRAM_LOCAL_FILES_DIR;
  if (!root || !path.isAbsolute(root)) throw new Error("Не настроен общий том Telegram Bot API");
  if (!filename || filename === "." || filename === ".." || /[\\/]/.test(filename)) {
    throw new Error("Недопустимое имя документа Telegram");
  }
  const info = await fsp.stat(source);
  if (!info.isFile() || info.size > TELEGRAM_BOT_SEND_LIMIT_BYTES) {
    throw new Error("Файл не подходит для отправки в Telegram");
  }
  const dir = await fsp.mkdtemp(path.join(root, TELEGRAM_DOCUMENT_STAGING_PREFIX));
  const staged = path.join(dir, filename);
  let keepForTelegram = false;
  try {
    // The Bot API reads the shared file itself. The CRM sends only its URI in JSON.
    await fsp.copyFile(source, staged);
    keepForTelegram = true;
    const sent = await call<TelegramSentDocument>("sendDocument", {
      chat_id: chatId,
      document: pathToFileURL(staged).href,
      ...(caption ? { caption } : {}),
      ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    }, timeoutMs, undefined, undefined, singleAttempt);
    keepForTelegram = false;
    return sent;
  } catch (error) {
    // A lost response can leave Telegram reading the file. The volume janitor
    // removes it later. A definitive rejection needs no retention.
    if (error instanceof TelegramApiError) keepForTelegram = false;
    throw error;
  } finally {
    if (!keepForTelegram) {
      await fsp.rm(staged, { force: true }).catch(() => {});
      await fsp.rmdir(dir).catch(() => {});
    }
  }
}

export async function sendDocumentFile(
  chatId: string,
  /** Передавайте путь для файлов на диске. Локальный Bot API читает их из общего тома. */
  file: Buffer | Blob | { path: string },
  filename: string,
  caption?: string,
  timeoutMs = 60_000,
  singleAttempt = false,
  /** Кнопки под документом (28.11.2026: «Очередь» и «Пропустить» под единственным файлом задания монтажёру). */
  buttons?: TelegramInlineButton[][],
): Promise<TelegramSentDocument> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  void sendChatAction(chatId, undefined, "upload_document");
  const text = caption && (caption.length > CAPTION_MAX_CHARS ? `${caption.slice(0, CAPTION_MAX_CHARS - 1)}…` : caption);
  if ("path" in file && IS_LOCAL_BOT_API) {
    return sendLocalDocument(chatId, file.path, filename, text, timeoutMs, singleAttempt, buttons);
  }
  const upload = "path" in file ? await openAsBlob(file.path) : file;
  const result = await postMultipartWithRetry(
    `${BASE_URL}/sendDocument`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      if (text) form.append("caption", text);
      if (buttons?.length) form.append("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
      form.append("document", upload instanceof Blob ? upload : new Blob([upload]), filename);
      return form;
    },
    timeoutMs,
    "sendDocument (файлом)",
    singleAttempt,
  );
  return result as TelegramSentDocument;
}

/**
 * КАРТОЧКА-ОБРАЗЕЦ (24.11.2026, выбор голоса в Шабнам): аудио с названием в плеере (title/performer, а не
 * имя файла), подписью и кнопками под ним — одно сообщение, а не файл, подпись и отдельное сообщение с кнопками.
 * Листание голосов правит это же сообщение (`editAudioCard`): в чате не копятся прежние образцы.
 */
export interface TelegramAudioCard {
  /** Имя файла при загрузке; в плеере не видно, нужно для расширения. Без путей и слэшей. */
  filename: string;
  title?: string;
  performer?: string;
  caption?: string;
  buttons?: TelegramInlineButton[][];
}
export interface TelegramSentAudio extends TelegramSentMessage {
  audio?: { file_id: string };
}
/** Что отправить: `fileId` (файл уже загружен в Telegram, уходит мгновенно), путь на диске или байты. */
export type TelegramAudioSource = { fileId: string } | { path: string } | Buffer;

/** Файл на общий том локального Bot API (как в sendLocalDocument): его читает сам сервер Bot API, в запросе только адрес. */
async function withLocalStagedFile<T>(source: string, filename: string, run: (uri: string) => Promise<T>): Promise<T> {
  const root = process.env.TELEGRAM_LOCAL_FILES_DIR;
  if (!root || !path.isAbsolute(root)) throw new Error("Не настроен общий том Telegram Bot API");
  if (!filename || filename === "." || filename === ".." || /[\\/]/.test(filename)) throw new Error("Недопустимое имя файла Telegram");
  const info = await fsp.stat(source);
  if (!info.isFile() || info.size > TELEGRAM_BOT_SEND_LIMIT_BYTES) throw new Error("Файл не подходит для отправки в Telegram");
  const dir = await fsp.mkdtemp(path.join(root, TELEGRAM_DOCUMENT_STAGING_PREFIX));
  const staged = path.join(dir, filename);
  let keepForTelegram = false;
  try {
    await fsp.copyFile(source, staged);
    keepForTelegram = true;
    const out = await run(pathToFileURL(staged).href);
    keepForTelegram = false;
    return out;
  } catch (error) {
    // Потерянный ответ мог оставить Telegram за чтением файла: уберёт уборщик тома. Явный отказ хранить не заставляет.
    if (error instanceof TelegramApiError) keepForTelegram = false;
    throw error;
  } finally {
    if (!keepForTelegram) {
      await fsp.rm(staged, { force: true }).catch(() => {});
      await fsp.rmdir(dir).catch(() => {});
    }
  }
}

function audioMeta(card: TelegramAudioCard): Record<string, string> {
  const caption = card.caption && (card.caption.length > CAPTION_MAX_CHARS ? `${card.caption.slice(0, CAPTION_MAX_CHARS - 1)}…` : card.caption);
  return { ...(caption ? { caption } : {}), ...(card.title ? { title: card.title.slice(0, 120) } : {}), ...(card.performer ? { performer: card.performer.slice(0, 120) } : {}) };
}

export async function sendAudioCard(chatId: string, source: TelegramAudioSource, card: TelegramAudioCard, timeoutMs = 60_000): Promise<TelegramSentAudio> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  const meta = audioMeta(card);
  const markup = card.buttons ? { reply_markup: { inline_keyboard: card.buttons } } : {};
  const viaJson = (audio: string) => call<TelegramSentAudio>("sendAudio", { chat_id: chatId, audio, ...meta, ...markup }, timeoutMs, undefined, undefined, true);
  if (!Buffer.isBuffer(source) && "fileId" in source) return viaJson(source.fileId);
  if (!Buffer.isBuffer(source) && "path" in source && IS_LOCAL_BOT_API) return withLocalStagedFile(source.path, card.filename, viaJson);
  const upload = Buffer.isBuffer(source) ? new Blob([new Uint8Array(source)]) : await openAsBlob((source as { path: string }).path);
  const result = await postMultipartWithRetry(
    `${BASE_URL}/sendAudio`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      for (const [k, v] of Object.entries(meta)) form.append(k, v);
      if (card.buttons) form.append("reply_markup", JSON.stringify(markup.reply_markup));
      form.append("audio", upload, card.filename);
      return form;
    },
    timeoutMs,
    "sendAudio (файлом)",
    true,
  );
  return result as TelegramSentAudio;
}

/**
 * Заменить аудио, подпись и кнопки в уже отправленной карточке (editMessageMedia). null — Telegram ответил
 * «не изменено» (повторное нажатие той же кнопки): правка уже стоит, ошибкой это не считается.
 */
export async function editAudioCard(chatId: string, messageId: number, source: TelegramAudioSource, card: TelegramAudioCard, timeoutMs = 60_000): Promise<TelegramSentAudio | null> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  const meta = audioMeta(card);
  const markup = card.buttons ? { reply_markup: { inline_keyboard: card.buttons } } : { reply_markup: { inline_keyboard: [] } };
  const viaJson = (media: string) => call<TelegramSentAudio>("editMessageMedia", { chat_id: chatId, message_id: messageId, media: { type: "audio", media, ...meta }, ...markup }, timeoutMs, undefined, undefined, true);
  try {
    if (!Buffer.isBuffer(source) && "fileId" in source) return await viaJson(source.fileId);
    if (!Buffer.isBuffer(source) && "path" in source && IS_LOCAL_BOT_API) return await withLocalStagedFile(source.path, card.filename, viaJson);
    const upload = Buffer.isBuffer(source) ? new Blob([new Uint8Array(source)]) : await openAsBlob((source as { path: string }).path);
    const result = await postMultipartWithRetry(
      `${BASE_URL}/editMessageMedia`,
      () => {
        const form = new FormData();
        form.append("chat_id", chatId);
        form.append("message_id", String(messageId));
        form.append("media", JSON.stringify({ type: "audio", media: "attach://audio", ...meta }));
        form.append("reply_markup", JSON.stringify(markup.reply_markup));
        form.append("audio", upload, card.filename);
        return form;
      },
      timeoutMs,
      "editMessageMedia (файлом)",
      true,
    );
    return result as TelegramSentAudio;
  } catch (err) {
    if (err instanceof Error && /message is not modified/i.test(err.message)) return null;
    throw err;
  }
}

export async function sendHtmlMessage(
  chatId: string, html: string, replyToMessageId?: number, buttons?: TelegramInlineButton[][],
  messageThreadId?: number,
): Promise<unknown> {
  return call("sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true } : {}),
  }, CALL_TIMEOUT_MS, undefined, undefined, true);
}

/** Правка своего сообщения с разметкой HTML (карточка расходов листается и правится на месте). */
export async function editHtmlMessage(
  chatId: string, messageId: number, html: string, buttons?: TelegramInlineButton[][] | null,
): Promise<void> {
  await call("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: buttons ?? [] },
  });
}

/** Repeat a known voice for this bot, with no ambiguous automatic retry. */
export async function sendAssistantVoiceId(
  chatId: string, fileId: string, replyToMessageId?: number, messageThreadId?: number,
): Promise<unknown> {
  return call("sendVoice", {
    chat_id: chatId, voice: fileId,
    ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true } : {}),
  }, CALL_TIMEOUT_MS, undefined, undefined, true);
}

/** Голосовое сообщение (OGG/Opus) — ответ помощницы голосом (telegram/assistantVoice.ts). */
export async function sendVoiceFile(
  chatId: string, audio: Buffer, replyToMessageId?: number, timeoutMs = 60_000, messageThreadId?: number,
): Promise<unknown> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  return postMultipartWithRetry(
    `${BASE_URL}/sendVoice`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      if (replyToMessageId) { form.append("reply_to_message_id", String(replyToMessageId)); form.append("allow_sending_without_reply", "true"); }
      if (messageThreadId) form.append("message_thread_id", String(messageThreadId));
      form.append("voice", new Blob([audio], { type: "audio/ogg" }), "assistant.ogg");
      return form;
    },
    timeoutMs,
    "sendVoice",
    true,
  );
}


/** Имя бота (без @) — нужно для прямой ссылки-приглашения t.me/<имя>?start=<код>
 *  (01.09.2026, привязка личного Telegram агента). Кэшируется в памяти процесса:
 *  имя бота не меняется на лету, спрашивать Telegram на каждой ссылке незачем. */
let cachedBotUsername: string | null = null;
/**
 * Проверка доступа бота к чату/каналу — дешёвый вызов без побочных эффектов.
 * Нужна суточной самопроверке (lib/integrationHealth.ts): бота могли исключить
 * из канала или лишить прав админа, и раньше это выяснялось только в момент
 * публикации ролика — объект в CRM «опубликован», а в канале пусто.
 */
export async function getChatTitle(chatId: string): Promise<string | null> {
  const chat = await call<{ title?: string; username?: string }>("getChat", { chat_id: chatId });
  return chat.title ?? chat.username ?? null;
}

export async function getBotUsername(): Promise<string | null> {
  if (cachedBotUsername) return cachedBotUsername;
  if (!BASE_URL) return null;
  try {
    const me = await call<{ username?: string }>("getMe", {});
    cachedBotUsername = me.username ?? null;
    return cachedBotUsername;
  } catch (err) {
    console.error("[telegram] getMe:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** id бота — не меняется на лету, тот же кэш-приём, что у getBotUsername выше.
 *  Нужен getChatMemberStatus ниже: Bot API просит числовой user_id, не username. */
let cachedBotId: number | null = null;
export async function getBotId(): Promise<number | null> {
  if (cachedBotId) return cachedBotId;
  if (!BASE_URL) return null;
  try {
    const me = await call<{ id?: number }>("getMe", {});
    cachedBotId = me.id ?? null;
    return cachedBotId;
  } catch (err) {
    console.error("[telegram] getMe:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Статус бота в чате/канале и права писать — те же поля, что Bot API отдаёт
 *  на getChatMember: can_post_messages у канала, can_send_messages у
 *  ограниченного участника группы. Нужна суточной самопроверке дополнительных
 *  чатов Telegram (26.09.2026, lib/integrationHealth.ts). */
export interface TelegramChatMemberStatus {
  status: string;
  can_post_messages?: boolean;
  can_send_messages?: boolean;
}

export async function getChatMemberStatus(chatId: string): Promise<TelegramChatMemberStatus> {
  const botId = await getBotId();
  if (!botId) throw new Error("не удалось определить id бота (getMe)");
  return call<TelegramChatMemberStatus>("getChatMember", { chat_id: chatId, user_id: botId });
}

/**
 * Проба «чат ещё тот же» для сторожа переезда групп (lib/assistantGroupWatchdog.ts). Зовётся ТОЛЬКО когда
 * getChatMember уже сказал «бота в чате нет» (left/kicked): боту некуда показать индикатор, так что людям
 * ничего не видно, а Telegram на переехавшую в супергруппу группу отвечает отказом с
 * parameters.migrate_to_chat_id. В отличие от sendChatAction выше НЕ глотает ошибку: решает вызывающий.
 * Чьи методы вообще отдают этот параметр, документация не говорит; на проде 20.11.2026 это был sendChatAction.
 */
export async function probeChatAction(chatId: string): Promise<void> {
  await call("sendChatAction", { chat_id: chatId, action: "typing" }, 5_000, undefined, undefined, true);
}

/** Может ли бот писать в чат — can_post_messages у канала (администратор без
 *  этого права не может постить), can_send_messages у ограниченного участника
 *  группы; kicked/left — бота в чате вообще нет. Остальные статусы (member,
 *  administrator без явного false, creator) считаются «может». Общая для
 *  суточной самопроверки (lib/integrationHealth.ts) и кнопки «Проверить» в
 *  Настройках (routes/marketing.ts) — одно правило, а не два разных. */
export function canBotWriteToChat(member: TelegramChatMemberStatus): boolean {
  if (member.status === "left" || member.status === "kicked") return false;
  if (member.can_post_messages === false) return false;
  if (member.can_send_messages === false) return false;
  return true;
}

/**
 * ВИДЕО В КАНАЛ ТЕЛОМ ЗАПРОСА, НЕ ССЫЛКОЙ (20.09.2026). Найдено на проде: из 8
 * объектов с публикациями TELEGRAM дошёл только у одного, `ErrorLog` копил
 * `Bad Request: failed to get HTTP URL content` (9 записей, последняя в тот же
 * день) — ссылка рабочая (изнутри контейнера `telegram-bot-api` скачивается
 * `HTTP/1.1 200`, правильный `Content-Length`), User-Agent ни при чём, подпись
 * ссылки живёт сутки (истечение исключено), а `uploads` в контейнер Bot API не
 * смонтирован (значит и путь на диске ему не передать) — то есть загрузчик
 * ссылок внутри самого Bot API падает по причине, которую дальше копать не
 * дешевле, чем перестать от неё зависеть. Свой Bot API (`--local`) принимает
 * тело до 2 ГБ (см. TELEGRAM_BOT_SEND_LIMIT_BYTES) — этого с запасом хватает на
 * ролики в десятки мегабайт. Здесь используется multipart без скачивания
 * по публичной ссылке.
 *
 * sendVideo (пережимает под плеер) — ровно то, что нужно для канала, в отличие
 * от sendDocumentFile у монтажёра (см. докстринг там). thumbnail — тем же
 * multipart-полем: Bot API распознаёт обложку по имени поля "thumbnail", когда
 * это настоящая часть формы, а не строка attach://.
 */
/**
 * Реальные width/height/duration ролика (lib/ffmpeg.ts::probeVideoDimensions,
 * вызывается в socialPublish.ts до отправки). Раньше, когда видео уходило
 * ССЫЛКОЙ, Telegram определял их сам при скачивании; при отправке телом
 * запроса он их не знает и без этих полей рисует вертикальный Reels квадратом
 * (регрессия PR #586, найдено 21.09.2026 на объекте ОБ-000113). Необязательны:
 * ffprobe мог не определить размеры (недоступен, битый файл) — тогда просто не
 * передаём поля, как было, и вызывающий обязан записать причину в журнал.
 */
export interface TelegramVideoDimensions {
  width: number;
  height: number;
  /** Секунды, целое — Bot API ожидает Integer. */
  duration: number;
}

export async function sendVideoFile(
  chatId: string,
  /** Blob с диска (socialPublish: ролик до 2 ГБ не читается в память целиком, №80) или буфер. */
  buffer: Buffer | Blob,
  filename: string,
  caption?: string,
  thumbnail?: { buffer: Buffer; filename: string } | null,
  /**
   * 120с — то же, что раньше было отведено на скачивание ролика ПО ССЫЛКЕ
   * Telegram'ом (TELEGRAM_VIDEO_TIMEOUT_MS в socialPublish.ts). Теперь это
   * время уходит на отправку тела запроса нашим сервером в контейнер Bot API
   * (локальная сеть, быстро) и его собственную передачу байтов в инфраструктуру
   * Telegram (внешняя сеть, самое узкое место) — тот же порядок величины, что и
   * раньше, менять не за что: ролики те же десятки мегабайт, путь тот же провод.
   */
  timeoutMs = 120_000,
  dimensions?: TelegramVideoDimensions | null
): Promise<unknown> {
  if (!BASE_URL) throw new Error("TELEGRAM_BOT_TOKEN не настроен");
  return postMultipartWithRetry(
    `${BASE_URL}/sendVideo`,
    () => {
      const form = new FormData();
      form.append("chat_id", chatId);
      if (caption) form.append("caption", caption.length > CAPTION_MAX_CHARS ? `${caption.slice(0, CAPTION_MAX_CHARS - 1)}…` : caption);
      form.append("video", buffer instanceof Blob ? buffer : new Blob([buffer]), filename);
      if (thumbnail) form.append("thumbnail", new Blob([thumbnail.buffer]), thumbnail.filename);
      if (dimensions) {
        form.append("width", String(Math.round(dimensions.width)));
        form.append("height", String(Math.round(dimensions.height)));
        form.append("duration", String(Math.round(dimensions.duration)));
        // Вертикальные Reels 1080x1920 — должны проигрываться во всю высоту, не
        // требуя полной закачки перед стартом (см. докстринг регрессии выше).
        form.append("supports_streaming", "true");
      }
      return form;
    },
    timeoutMs,
    "sendVideo (файлом)"
  );
}

export function sendVideo(chatId: string, videoUrl: string, caption?: string, timeoutMs?: number, thumbnailUrl?: string | null): Promise<unknown> {
  // timeoutMs — для публикации в канал (socialPublish): Telegram качает видео по
  // ссылке синхронно внутри запроса, и стандартных 15 секунд большому ролику мало.
  // thumbnail (31.08.2026) — та же обложка, что уходит в Instagram (lib/video/
  // coverStill.ts); Bot API принимает её тем же способом, что video/photo выше —
  // прямой HTTP(S)-ссылкой, без multipart-загрузки.
  return call(
    "sendVideo",
    { chat_id: chatId, video: videoUrl, ...(thumbnailUrl ? { thumbnail: thumbnailUrl } : {}), ...fitCaption(caption) },
    timeoutMs
  );
}

export function sendDocument(chatId: string, fileUrl: string, caption?: string, buttons?: TelegramInlineButton[][]): Promise<unknown> {
  void sendChatAction(chatId, undefined, "upload_document");
  return call("sendDocument", {
    chat_id: chatId,
    document: fileUrl,
    ...fitCaption(caption),
    ...(buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}

/** Голосовое — строго audio/ogg с кодеком Opus, как и у WhatsApp: тот же файл,
 *  что transcodeToOggOpus уже готовит для Meta-каналов, подходит без изменений.
 *  direct_messages_topic_id — тот же смысл, что у sendMessage выше: без него
 *  голосовое в Direct Messages канала ушло бы «куда-то в канал», а не в топик
 *  конкретного человека (13.09.2026, голосовые ответы бота). */
export function sendVoice(chatId: string, voiceUrl: string, directMessagesTopicId?: number): Promise<unknown> {
  return call("sendVoice", {
    chat_id: chatId,
    voice: voiceUrl,
    ...(directMessagesTopicId ? { direct_messages_topic_id: directMessagesTopicId } : {}),
  });
}

/** Голосовое/аудио во входящем сообщении — берём только метаданные, файл качаем по file_id. */
export interface TelegramVoice {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
  /** У аудиофайла (msg.audio): имя файла и название — чтобы назвать запись в вопросе «что с ней сделать». */
  file_name?: string;
  title?: string;
}

/** Один из размеров присланного фото. Telegram отдаёт лесенку превью — нам нужен
 * последний элемент массива (самый крупный): на сжатом превью текст интерфейса
 * в скриншоте нечитаем, а именно ради него скриншот и присылают. */
export interface TelegramPhotoSize {
  file_id: string;
  width?: number;
  height?: number;
  file_size?: number;
}

/** Файл, присланный документом. Скриншот с компьютера часто приходит именно так
 * («отправить без сжатия»), а не фотографией. */
export interface TelegramDocument {
  file_id: string;
  /** Второй идентификатор Bot API — тот же файл может иметь разный file_id у
   *  разных ботов/сессий, а file_unique_id — нет (24.09.2026, досылка по file_id). */
  file_unique_id?: string;
  mime_type?: string;
  file_name?: string;
  file_size?: number;
}

/** Медиа-часть входящего сообщения. Вынесена отдельно, чтобы разбор вложений
 * жил одним куском кода (telegram/attachments.ts): клиент присылает и фото
 * квартиры, и голосовое, и документ. */
/** Обычное видео (не кружок video_note) — сейчас нужно только для приёма готового
 *  ролика от монтажёра (01.09.2026, см. lib/videoHandoff.ts); в клиентском боте
 *  видео от клиента не встречалось раньше и не разбиралось вовсе. */
export interface TelegramVideoFile {
  file_id: string;
  file_size?: number;
  mime_type?: string;
  duration?: number;
}

export interface TelegramMedia {
  voice?: TelegramVoice;
  audio?: TelegramVoice;
  video_note?: TelegramVoice;
  video?: TelegramVideoFile;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  /** Стикер/гиф-анимация — нужны только затем, чтобы отличить их от готового
   *  ролика в чате монтажёра и ответить по существу (23.09.2026, находка B1),
   *  содержимое файла не используется нигде. */
  /** emoji — «смысл» стикера: по нему Шабнам отвечает реакцией (29.11.2026). */
  sticker?: { file_id: string; emoji?: string };
  animation?: { file_id: string; duration?: number; file_size?: number };
  /** Геометка. Содержимое не используется — нужна, чтобы сообщение с одной
   *  геометкой не исчезало из переписки без следа (ночная проверка 24.09.2026). */
  location?: { latitude: number; longitude: number };
  /** Место из поиска Telegram («Отправить место»): точка плюс название. */
  venue?: { location: { latitude: number; longitude: number }; title?: string; address?: string };
}

/** Обычное сообщение клиентскому боту. */
export interface TelegramIncomingMessage extends TelegramMedia {
  /** Время правки (секунды) — только у edited_message (24.12.2026, lib/messageEdits.ts). */
  edit_date?: number;
  /** Не заполнен у синтетических сообщений старых тестов — только новый код
   *  (комментарии группы-обсуждения) полагается на это поле. */
  message_id?: number;
  chat: {
    id: number;
    /** "private" — личка с ботом (клиент/сотрудник); "group"/"supergroup" —
     *  группа, в частности группа-обсуждение канала; "channel" сюда не
     *  приходит — посты канала боту доставляются от лица группы-зеркала.
     *  Direct Messages канала (01.09.2026) — тоже "supergroup", отличить
     *  можно только по `is_direct_messages` ниже, не по type. */
    type?: string;
    /** true — это инбокс Direct Messages канала (проверено вживую 01.09.2026):
     *  один и тот же chat.id общий для ВСЕХ, кто написал каналу напрямую,
     *  Telegram различает их через direct_messages_topic.topic_id. */
    is_direct_messages?: boolean;
  };
  /** id нужен сверке «визитка — своя»: нативная кнопка request_contact несёт
   *  contact.user_id отправителя, чужая визитка из телефонной книги — нет. */
  from?: { id?: number; username?: string; first_name?: string; last_name?: string; is_bot?: boolean };
  /** Сообщение от имени канала или группы (анонимный админ, «от лица канала»). */
  sender_chat?: { id: number; type?: string };
  text?: string;
  /** Подпись к фото/файлу — это тоже слова клиента, а не служебное поле. */
  caption?: string;
  /** Альбом: клиент отправил несколько фото одной пачкой. Telegram шлёт их
   * ОТДЕЛЬНЫМИ сообщениями с общим идентификатором, а подпись кладёт лишь в одно
   * из них — по этому полю мы склеиваем их обратно в одно обращение (telegram/bot.ts). */
  media_group_id?: string;
  contact?: { phone_number: string; first_name?: string; user_id?: number };
  new_chat_members?: { id: number; is_bot: boolean; username?: string }[];
  left_chat_member?: { id: number; is_bot: boolean; username?: string };
  /** Служебное сообщение «группа стала супергруппой» (старая группа): новый id чата. Приходит один раз,
   *  повторно Telegram его не доставит. Документация: «The group has been migrated to a supergroup with the
   *  specified identifier». */
  migrate_to_chat_id?: number;
  /** Парное служебное сообщение в НОВОЙ супергруппе: id прежней группы («The supergroup has been migrated
   *  from a group with the specified identifier»). */
  migrate_from_chat_id?: number;
  /** true — Telegram сам переслал пост канала в группу-обсуждение (зеркало).
   *  Комментарий приходит ОТДЕЛЬНЫМ сообщением с reply_to_message на это зеркало,
   *  а не на сам пост в канале — у поста и у зеркала разные message_id. */
  is_automatic_forward?: boolean;
  /** У зеркала поста — откуда оно переслано: для поста канала `message_id` исходного
   *  поста в канале (по нему комментарий привязывается к объекту, «голос рынка»). */
  forward_origin?: { type?: string; message_id?: number };
  /** Устаревшее поле Bot API с тем же смыслом, что forward_origin.message_id. */
  forward_from_message_id?: number;
  /** Заполнено, если это ответ на другое сообщение группы — так отличаем
   *  комментарий «под постом» от случайной реплики в общем чате. */
  reply_to_message?: TelegramIncomingMessage;
  /** Разметка текста и кнопки под сообщением: важен только факт, что они есть (lib/shabnamWordLearning.ts). */
  entities?: unknown[];
  reply_markup?: unknown;
  /** Ветка обсуждения. В группе-обсуждении канала Telegram ставит его КАЖДОМУ
   *  комментарию под постом и равным message_id зеркала поста — в том числе
   *  ответу на чужой комментарий и ответу на реплику бота, у которых
   *  reply_to_message указывает уже не на зеркало (см. isCommentUnderPost).
   *  У самого зеркала совпадает с его message_id. */
  message_thread_id?: number;
  /** Direct Messages канала (01.09.2026, реальный вид апдейта проверен через
   *  getUpdates). topic_id — ключ конкретного отправителя внутри общего
   *  chat.id; user — его данные, готовые, без отдельного резолва. */
  direct_messages_topic?: {
    topic_id: number;
    user?: { id: number; is_bot?: boolean; username?: string; first_name?: string };
  };
}

/** Нажатие инлайн-кнопки. from.id нужен, чтобы отличить чат клиента от группы
 *  (в личке с ботом chat.id и from.id совпадают, но полагаться на это нельзя). */
export interface TelegramCallbackQuery {
  id: string;
  data?: string;
  /** message_id — чтобы модерация (lib/telegramModeration) правила именно то
   *  сообщение, под которым нажали кнопку. */
  message?: { chat: { id: number; type?: string }; message_id?: number; date?: number; text?: string; caption?: string };
  from?: { id: number; username?: string; first_name?: string };
}

/** Участник чата в событии chat_member / my_chat_member (Bot API ChatMember, нужные поля). */
export interface TelegramChatMemberState {
  status: string;
  user?: { id: number; is_bot?: boolean; username?: string; first_name?: string; last_name?: string };
  /** У «restricted»: человек в группе (true) или только ограничен, а сам вышел (false). */
  is_member?: boolean;
}

/**
 * Смена состава группы (29.11.2026, telegram/groupMembershipUpdates.ts). `chat_member` приходит только
 * боту-администратору и только если тип назван в allowed_updates; `my_chat_member` — про самого бота.
 * `invite_link` — по какой ссылке человек вошёл (свою ссылку бот получает целиком).
 */
export interface TelegramChatMemberUpdated {
  chat: { id: number; type?: string; title?: string };
  from?: { id: number; is_bot?: boolean; username?: string; first_name?: string };
  date?: number;
  old_chat_member?: TelegramChatMemberState;
  new_chat_member?: TelegramChatMemberState;
  invite_link?: { invite_link?: string; name?: string; creates_join_request?: boolean };
  via_join_request?: boolean;
}

/** Заявка на вступление (ссылка с creates_join_request или группа «по заявкам»). */
export interface TelegramChatJoinRequest {
  chat: { id: number; type?: string; title?: string };
  from: { id: number; is_bot?: boolean; username?: string; first_name?: string };
  user_chat_id?: number;
  date?: number;
  invite_link?: { invite_link?: string; name?: string };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramIncomingMessage;
  /** Used by opted-in group evidence only. An edit must never run the reply pipeline. */
  edited_message?: TelegramIncomingMessage;
  callback_query?: TelegramCallbackQuery;
  /** Реакция человека на сообщение в группе (29.11.2026, «жизнь Шабнам»): приходит, только если бот — администратор
   *  группы и message_reaction есть в allowed_updates. Тело проверяет lib/shabnamLife/reactions.ts (zod). */
  message_reaction?: unknown;
  chat_member?: TelegramChatMemberUpdated;
  my_chat_member?: TelegramChatMemberUpdated;
  chat_join_request?: TelegramChatJoinRequest;
  /** Приходят по подписке (30.11.2026), но пока НЕ разбираются: telegram/passiveUpdates.ts только считает их. Тип unknown — тело не доверенное. */
  message_reaction_count?: unknown;
  channel_post?: unknown;
  edited_channel_post?: unknown;
  poll?: unknown;
  poll_answer?: unknown;
  chat_boost?: unknown;
  removed_chat_boost?: unknown;
}

export function telegramUpdateChatId(update: TelegramUpdate): number | undefined {
  return update.edited_message?.chat?.id ?? update.callback_query?.message?.chat?.id ?? update.message?.chat?.id
    ?? update.chat_member?.chat?.id ?? update.my_chat_member?.chat?.id ?? update.chat_join_request?.chat?.id;
}

/**
 * КАКИЕ СОБЫТИЯ БОТ ПРОСИТ У TELEGRAM — ОДНО МЕСТО (29.11.2026). `chat_member` и `chat_join_request`
 * Telegram по умолчанию НЕ присылает: без них цепочка новичка и сверка «по ссылке вошёл свой» слепы.
 * Список один для long polling и вебхука; вебхук, подписанный раньше, досылает сторож
 * lib/telegramGroupRights.ts (ensureWebhookAllowedUpdates) — тот же адрес и секрет, только список.
 */
// message_reaction — реакции людей в группе для «жизни Шабнам» (29.11.2026); приходят, только если бот — администратор группы.
// 30.11.2026 (владелец: «принимать всё, что есть»): добавлены типы обычного бота, у которых есть смысл. Разбирается из них
// только message_reaction; остальные (каналы, опросы, бусты, счётчики реакций) принимает и считает telegram/passiveUpdates.ts —
// не сообщение группы и не запуск Шабнам. НЕ просим: inline_query/chosen_inline_result (inline-режима нет),
// shipping_query/pre_checkout_query (платежей нет), business_* (бот не бизнес-аккаунт).
export const TELEGRAM_ALLOWED_UPDATES = [
  "message", "edited_message", "channel_post", "edited_channel_post", "callback_query", "poll", "poll_answer",
  "my_chat_member", "chat_member", "chat_join_request", "message_reaction", "message_reaction_count",
  "chat_boost", "removed_chat_boost",
] as const;

/** Long polling держит соединение открытым до 25 секунд штатно, поэтому общий
 * таймаут ему не подходит — рвать надо с запасом, иначе каждый тихий опрос
 * (клиенты молчат — обычное дело ночью) выглядел бы отказом связи. */
const POLL_TIMEOUT_SEC = 25;
const POLL_ABORT_MS = (POLL_TIMEOUT_SEC + 10) * 1000;

export function getUpdates(offset: number): Promise<TelegramUpdate[]> {
  return call<TelegramUpdate[]>("getUpdates", {
    offset,
    timeout: POLL_TIMEOUT_SEC,
    // Сообщения и нажатия инлайн-кнопок клиентскому боту: личная переписка
    // директора (Telegram Business) по-прежнему не разбирается.
    allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
  }, POLL_ABORT_MS);
}

/**
 * Переключение на вебхук (19.08.2026). secretToken уходит Telegram и потом
 * возвращается в каждом запросе заголовком X-Telegram-Bot-Api-Secret-Token —
 * это единственный способ убедиться, что POST /webhooks/telegram зовёт
 * реально Telegram, а не кто угодно, кто угадал публичный адрес.
 */
export function setWebhook(url: string, secretToken: string): Promise<unknown> {
  return call("setWebhook", {
    url,
    secret_token: secretToken,
    allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
    // Сбрасываем недоставленные апдейты старого long polling — иначе первый
    // вебхук-запрос принёс бы вперемешку хвост из очереди getUpdates.
    drop_pending_updates: true,
  });
}

/** Возврат на long polling — снимает вебхук, чтобы Telegram не пытался
 *  стучаться на адрес, который сервер больше не слушает. */
export function deleteWebhook(): Promise<unknown> {
  return call("deleteWebhook", { drop_pending_updates: false });
}

/** Лимит на скачиваемое вложение: голосовое в Telegram — десятки КБ, всё крупнее
 * почти наверняка не голосовое, и буферизовать его в память незачем. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 20_000;

/**
 * Адрес файла на файловом CDN Telegram.
 *
 * Файл забирается в два шага: getFile по file_id отдаёт относительный путь, и уже
 * по нему идёт скачивание — с маркером бота ПРЯМО В АДРЕСЕ. Поэтому такой адрес
 * нельзя писать в журнал и отдавать наружу: он равнозначен маркеру.
 *
 * Возвращаем адрес, а не байты, нарочно: скачиванием, определением типа и лимитом
 * размера занимается общий загрузчик вложений (messengers/attachments.ts) — тот же,
 * что обслуживает Instagram, WhatsApp и Messenger. Второй такой же здесь не нужен.
 *
 * null — файла нет, он слишком большой или Telegram недоступен.
 */
/**
 * Где именно лежит файл Telegram: адресом для скачивания (облако) или путём на
 * нашем диске (свой сервер с `--local`, который «receive the absolute local path
 * as a value of the file_path field»).
 *
 * Разделение нужно потому, что дальше пути расходятся принципиально: адрес надо
 * качать через safeFetch со всеми проверками переходов, а путь — просто прочесть.
 * Склеивать их в одну строку нельзя: `file://` в общем загрузчике вложений
 * означал бы дыру ровно того класса, от которой этот загрузчик и защищается.
 */
export type TelegramFileRef = { kind: "path"; path: string } | { kind: "url"; url: string };

/** Абсолютный путь: `/var/lib/telegram-bot-api/...` или `C:\...`. */
function isAbsoluteFilePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * СВОЙ ТАЙМАУТ ДЛЯ getFile НА СВОЁМ BOT API-СЕРВЕРЕ (24.09.2026).
 *
 * На облаке Telegram getFile — мгновенный ответ, 15с общего `CALL_TIMEOUT_MS`
 * с запасом хватает всегда. На своём сервере (`TELEGRAM_API_BASE_URL`,
 * `IS_LOCAL_BOT_API`) getFile — это не просто чтение метаданных: сервер сам
 * СКАЧИВАЕТ файл у Telegram, если ещё не скачал, и отвечает только когда
 * докачал целиком. На 200+ МБ ролике монтажёра или при медленном канале это
 * секунды-десятки секунд, иногда больше — общий 15-секундный лимит отказывал
 * там, где сервер просто ещё качал, а не был недоступен (разбор 24.09.2026).
 * 180с — тот же потолок, что у самых дорогих внешних шагов конвейера
 * сообщения (см. STALE_AFTER_MS в lib/webhookDedupe.ts: разбор Gemini File
 * API/расшифровки).
 */
const GET_FILE_TIMEOUT_MS = 180_000;

export async function resolveTelegramFile(
  fileId: string,
  maxBytes: number = MAX_FILE_BYTES,
  timeoutMs: number = GET_FILE_TIMEOUT_MS
): Promise<TelegramFileRef | null> {
  if (!TOKEN) return null;
  try {
    const file = await call<{ file_path?: string; file_size?: number }>(
      "getFile",
      { file_id: fileId },
      Math.min(GET_FILE_TIMEOUT_MS, Math.max(1_000, timeoutMs))
    );
    if (!file.file_path) return null;
    // Размер Telegram сообщает сам — отсекаем ДО скачивания, а не после.
    if (file.file_size && file.file_size > maxBytes) {
      console.warn(`[telegram] файл ${fileId} слишком большой (${file.file_size} байт) — пропускаем`);
      return null;
    }
    if (isAbsoluteFilePath(file.file_path)) {
      // Запас: путь от своего Bot API-сервера читаем, только если он внутри его
      // тома — та же проверка, что у вложений клиентов (пустой том — отказ).
      if (!isInsideTelegramFilesDir(file.file_path)) {
        void logSystemError("telegram", `getFile ${fileId}: путь вне тома Bot API — не читаем`);
        return null;
      }
      return { kind: "path", path: file.file_path };
    }
    return { kind: "url", url: `${API_ROOT}/file/bot${TOKEN}/${file.file_path}` };
  } catch (err) {
    console.error("[telegram] getFile:", err instanceof Error ? err.message : err);
    void logSystemError("telegram", `getFile ${fileId}: ${describeError(err)}`);
    return null;
  }
}

/**
 * Адрес для скачивания. Остаётся ради вызывающих, которым нужен именно адрес;
 * на своём сервере в режиме `--local` адреса не существует — там файл уже лежит
 * на диске, и такой вызывающий обязан перейти на resolveTelegramFile.
 */
export async function fileDownloadUrl(fileId: string, maxBytes: number = MAX_FILE_BYTES): Promise<string | null> {
  const ref = await resolveTelegramFile(fileId, maxBytes);
  if (!ref) return null;
  if (ref.kind === "url") return ref.url;
  void logSystemError(
    "telegram",
    `Файл ${fileId} отдан локальным Bot API путём (${ref.path}), а вызывающему нужен адрес — используйте resolveTelegramFile`
  );
  return null;
}

/**
 * Адрес самой свежей фотографии профиля пользователя Telegram (getUserProfilePhotos → getFile).
 *
 * null — фото нет, профиль закрыт, или Telegram недоступен: аватар клиента — приятное
 * дополнение к карточке, а не условие обработки сообщения, поэтому здесь всегда
 * возвращается либо адрес, либо null, и ничего не бросается наружу.
 *
 * Как и fileDownloadUrl, адрес несёт маркер бота ПРЯМО В СЕБЕ — его нельзя сохранять
 * в базу как есть, только скачать и сохранить локальную копию (см. lib/clientAvatar.ts).
 */
export async function getUserProfilePhotoUrl(userId: string): Promise<string | null> {
  if (!BASE_URL) return null;
  // Отрицательный id — это группа/канал, а не человек: getUserProfilePhotos на такой
  // id либо ответит ошибкой, либо (страшнее) фотографией чужой группы. chatId ==
  // userId верно только для личных чатов, ровно на них и рассчитан этот вызов.
  if (!/^\d+$/.test(userId)) return null;
  try {
    const res = await call<{ total_count: number; photos: Array<Array<{ file_id: string }>> }>(
      "getUserProfilePhotos",
      { user_id: Number(userId), limit: 1 }
    );
    const fileId = res.photos?.[0]?.[0]?.file_id;
    if (!fileId) return null;
    return await fileDownloadUrl(fileId);
  } catch (err) {
    console.error("[telegram] getUserProfilePhotos:", err instanceof Error ? err.message : err);
    // Сеть и таймаут: миниатюра в списке чатов не стоит записи в журнал ошибок (кружок с буквой остаётся).
    if (!/timeout|timed out|таймаут|fetch failed|ECONNRESET|ENOTFOUND|ECONNREFUSED|UND_ERR/i.test(describeError(err))) {
      void logSystemError("telegram", `getUserProfilePhotos ${userId}: ${describeError(err)}`);
    }
    return null;
  }
}

/**
 * ПОТОЛКИ TELEGRAM — ИХ ДВА, И ОНИ РАЗНЫЕ. Путать их дорого: до 12.09.2026
 * отправка монтажёру была зажата потолком СКАЧИВАНИЯ, и ролики 20–50 МБ не
 * доходили файлом, хотя облако их пропускает.
 *
 * Дословно из core.telegram.org/bots/api:
 *  — отправка: «Bots can currently send files of any type of up to 50 MB in size»;
 *  — скачивание: «For the moment, bots can download files of up to 20MB in size»;
 *  — свой сервер: «Download files without a size limit. Upload files up to 2000 MB».
 *
 * На своём сервере скачивание не ограничено вовсе, но бесконечности в коде нет —
 * ставим тот же 2 ГБ, что и на отправку: это предохранитель от того, чтобы
 * прочитать в память файл произвольного размера, а не лимит Telegram.
 */
const LOCAL_API_LIMIT_BYTES = 2000 * 1024 * 1024;

/** Сколько бот может СКАЧАТЬ (getFile). Облако — 20 МБ, свой сервер — без предела. */
export const TELEGRAM_BOT_DOWNLOAD_LIMIT_BYTES = IS_LOCAL_BOT_API ? LOCAL_API_LIMIT_BYTES : 20 * 1024 * 1024;

/** Сколько бот может ОТПРАВИТЬ (sendDocument). Облако — 50 МБ, свой сервер — 2 ГБ. */
export const TELEGRAM_BOT_SEND_LIMIT_BYTES = IS_LOCAL_BOT_API ? LOCAL_API_LIMIT_BYTES : 50 * 1024 * 1024;

/** Итог «дай путь или буфер» (23.09.2026, приём ролика от монтажёра — см.
 *  lib/videoHandoff.ts::receiveEditedVideoFromFile). Файл своего Bot API
 *  (kind "path") отдаётся путём и НЕ читается в память здесь: он лежит на общем
 *  томе и принадлежит процессу bot-api, а не нам — читать гигабайтный ролик в
 *  буфер только ради того, чтобы тут же записать его копию на диск, лишняя
 *  память процесса (лимит контейнера — 768 МБ, см. dispatchToEditor). Облачный
 *  файл (kind "buffer") скачивать иначе, кроме как в память, нечем. */
export type TelegramFileMaterialization = { kind: "path"; path: string } | { kind: "buffer"; buffer: Buffer };

/**
 * Резолвит file_id в путь ИЛИ буфер, без лишнего чтения с диска. Ровно то же
 * определение размера и таймауты, что у downloadFile (он теперь построен поверх
 * этой функции — второй копии одной и той же сетевой логики в файле нет).
 */
export async function resolveTelegramFileMaterialization(
  fileId: string,
  maxBytes: number = MAX_FILE_BYTES
): Promise<TelegramFileMaterialization | null> {
  const ref = await resolveTelegramFile(fileId, maxBytes);
  if (!ref) return null;
  if (ref.kind === "path") return { kind: "path", path: ref.path };
  try {
    const res = await fetch(ref.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
      await res.body?.cancel();
      console.error(`[telegram] скачивание файла ${fileId}: HTTP ${res.status}`);
      void logSystemError("telegram", `Скачивание файла ${fileId}: HTTP ${res.status}`);
      return null;
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    return buffer.byteLength > maxBytes ? null : { kind: "buffer", buffer };
  } catch (err) {
    console.error("[telegram] downloadFile:", err instanceof Error ? err.message : err);
    void logSystemError("telegram", `Скачивание файла ${fileId}: ${describeError(err)}`);
    return null;
  }
}

/** Скачивает файл Telegram по file_id (getFile → CDN). null, если файл слишком
 * большой, недоступен или сеть подвела — вызывающий код должен пережить это без падения.
 * maxBytes по умолчанию рассчитан на голосовые (крохотные). Для приёма ролика от
 * монтажёра (lib/videoHandoff.ts) эта функция больше не годится напрямую — там
 * нужен resolveTelegramFileMaterialization, чтобы не читать файл Bot API в память
 * зря; здесь оставлена ради остальных вызывающих, которым нужен именно буфер. */
export async function downloadFile(fileId: string, maxBytes: number = MAX_FILE_BYTES): Promise<Buffer | null> {
  const material = await resolveTelegramFileMaterialization(fileId, maxBytes);
  if (!material) return null;
  if (material.kind === "buffer") return material.buffer;
  // Свой сервер уже положил файл на общий том — читаем с диска, ничего не качая.
  // Размер проверяем по stat ДО чтения: иначе двухгигабайтный файл окажется
  // в памяти процесса раньше, чем мы поймём, что он слишком большой.
  try {
    const stat = await fsp.stat(material.path);
    if (stat.size > maxBytes) {
      console.warn(`[telegram] файл ${fileId} слишком большой (${stat.size} байт) — пропускаем`);
      return null;
    }
    return await fsp.readFile(material.path);
  } catch (err) {
    console.error("[telegram] чтение локального файла:", err instanceof Error ? err.message : err);
    void logSystemError("telegram", `Чтение файла ${fileId} с диска (${material.path}): ${describeError(err)}`);
    return null;
  }
}

/** Состояние вебхука бота (core.telegram.org/bots/api#getwebhookinfo): адрес, очередь, последняя ошибка доставки. */
export interface TelegramWebhookInfo {
  url?: string;
  pending_update_count?: number;
  last_error_date?: number;
  last_error_message?: string;
  /** Пусто — «все типы, кроме chat_member, message_reaction…» (умолчание Telegram). */
  allowed_updates?: string[];
  /** Вебхук на своём (самоподписанном) сертификате — повторный setWebhook без файла сертификата его бы снял. */
  has_custom_certificate?: boolean;
  max_connections?: number;
}

/**
 * Досылает вебхуку список событий, НЕ меняя адрес и секрет и не сбрасывая очередь (29.11.2026).
 * Отдельно от setWebhook выше: тот — первичное переключение с drop_pending_updates. Здесь только
 * allowed_updates; max_connections передаётся прежний — иначе Telegram вернул бы умолчание. ip_address
 * НЕ передаём: в getWebhookInfo это текущий адрес по DNS, а в setWebhook — жёсткая привязка к нему.
 */
export function refreshWebhookAllowedUpdates(info: TelegramWebhookInfo, secretToken: string): Promise<unknown> {
  if (!info.url) throw new Error("вебхук не установлен — обновлять нечего");
  return call("setWebhook", {
    url: info.url,
    secret_token: secretToken,
    allowed_updates: [...TELEGRAM_ALLOWED_UPDATES],
    drop_pending_updates: false,
    ...(info.max_connections ? { max_connections: info.max_connections } : {}),
  });
}

/** Только чтение: как Telegram доставляет обновления бота в CRM (сторож lib/telegramDeliveryWatch.ts). */
export function getWebhookInfo(): Promise<TelegramWebhookInfo> {
  return call<TelegramWebhookInfo>("getWebhookInfo", {}, 15_000, undefined, undefined, true);
}

/**
 * Общий вход для администрирования групп (telegram/groupAdmin.ts, 29.11.2026): тот же `call` —
 * тайм-аут, повтор на 429, тревога на 401 и `TelegramApiError` с описанием отказа. Отдельной
 * обёрткой, чтобы новые методы Bot API жили в своём файле, а не растили этот.
 */
export function telegramCall<T>(method: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
  return call<T>(method, body, timeoutMs);
}

/**
 * Загрузка файлов методом Bot API (multipart), для администрирования стикерпаков (telegram/stickerSets.ts, 30.11.2026).
 * Те же адрес и ключ, что у остальных вызовов; 429 до 60 секунд переждёт сам, дольше — бросит TelegramApiError с
 * retryAfterSec, решает вызывающий. Ключ нигде не печатается.
 */
export function telegramUpload<T>(method: string, buildForm: () => FormData, timeoutMs = 120_000): Promise<T> {
  if (!BASE_URL) return Promise.reject(new Error("TELEGRAM_BOT_TOKEN не настроен"));
  return postMultipartWithRetry(`${BASE_URL}/${method}`, buildForm, timeoutMs, method, false, true) as Promise<T>;
}
