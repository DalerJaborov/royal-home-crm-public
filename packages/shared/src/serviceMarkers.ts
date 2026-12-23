import { MESSAGE_PHONE_MASK } from "./maskContacts.js";
/**
 * Служебные пометки вместо текста сообщения и то, как их называть человеку (20.11.2026, кадры владельца).
 *
 * Бот кладёт в историю «[вложение без текста]» (клиент прислал только файл) и «[сообщение без текста]»
 * (реакция, место, неподдерживаемое), «[вложение: image]» — тип от Meta. Человеку скобки ничего не говорят.
 * ОДНА функция на все места показа (чат, список чатов, карточка клиента, push сотрудникам); сервер и
 * браузер зовут её отсюда, а не держат копии текстов.
 */
export const BARE_ATTACHMENT_MARKER = "[вложение без текста]";
export const BARE_MESSAGE_MARKER = "[сообщение без текста]";

const WHERE: Record<string, string> = {
  WHATSAPP: "WhatsApp", INSTAGRAM: "Instagram", FACEBOOK: "Messenger", MESSENGER: "Messenger", TELEGRAM: "Telegram", TELEGRAM_DIRECT: "Telegram",
};

/** «посмотрите в WhatsApp» — по каналу; неизвестный канал — «в самом мессенджере». */
export function whereToLook(channel?: string | null): string {
  const name = channel ? WHERE[channel.toUpperCase()] : undefined;
  return name ? `в ${name}` : "в самом мессенджере";
}

export type ServiceMarkerKind = "attachment" | "message";

/** Это целиком служебная пометка бота? Фраза внутри живого текста клиента — нет. */
export function serviceMarkerKind(text: string | null | undefined): ServiceMarkerKind | null {
  const bare = (text ?? "").trim();
  // Старые пометки бота, которыми реплика-носитель файла писалась до 26.11.2026 («[📎 файл не открылся]» — бот не смог
  // разобрать файл; «[📎]» — файл без подписи): в списке чатов они показывались как есть, скобками.
  if (bare === BARE_ATTACHMENT_MARKER || bare === "[📎 файл не открылся]" || bare === "[📎]") return "attachment";
  if (bare === BARE_MESSAGE_MARKER) return "message";
  return null;
}

/**
 * Подпись вместо пометки. null — это не пометка, текст остаётся как есть. Пустая строка — пометка лишняя
 * (файл показан рядом из `attachments`). `[сообщение без текста]` вложением не прикидываем: это реакция
 * или место, файла у него нет и не было.
 */
export function describeServiceMarker(
  text: string | null | undefined,
  opts: {
    hasAttachments?: boolean;
    channel?: string | null;
    /** Вложения реплики здесь не видны (список чатов, превью): файл мог сохраниться
     *  позже (lib/customerInputMedia.ts на сервере), утверждать «не сохранился» нельзя. */
    attachmentsUnknown?: boolean;
  } = {},
): string | null {
  const kind = serviceMarkerKind(text);
  if (!kind) return null;
  if (kind === "message") return "Сообщение без текста (реакция или место)";
  if (opts.hasAttachments) return "";
  if (opts.attachmentsUnknown) return "Клиент прислал файл";
  return `Клиент прислал файл — в CRM он не сохранился, посмотрите ${whereToLook(opts.channel)}`;
}

/**
 * Нейтральная подпись для push сотрудникам, когда текста нет и неизвестно, что именно пришло
 * (файл, голосовое или реакция): ничего не утверждает про то, сохранён ли файл в CRM.
 */
export const NO_TEXT_NOTE = "Клиент прислал сообщение без текста (файл, голосовое или реакцию) — откройте чат";


/**
 * Слова для push сотрудникам вместо служебной строки бота (`[вложение: image]`, `[сообщение без текста]`, пусто).
 * `[сообщение без текста]` пишется только там, где медиа точно не было (lib/customerHeldMessage.ts), поэтому
 * «реакция или место» здесь честно; «[вложение без текста]» и пустой текст — нейтрально (NO_TEXT_NOTE).
 * Обычный текст клиента возвращается как есть.
 */
export function describeForStaff(excerpt: string | null | undefined): string {
  const text = (excerpt ?? "").trim();
  if (!text) return NO_TEXT_NOTE;
  if (text === BARE_MESSAGE_MARKER) return "Сообщение без текста (реакция или место) — откройте чат";
  if (serviceMarkerKind(text) === "attachment") return NO_TEXT_NOTE;
  const kinds = /^\[вложение:\s*([^\]]+)\]$/u.exec(text);
  if (kinds) {
    const words = [...new Set(kinds[1].split(",").map((k) => attachmentWord(k).replace(/^вложение$/u, "файл")))];
    return `Клиент прислал ${words.join(", ")} — откройте чат`;
  }
  return text;
}

/**
 * ТИП ВЛОЖЕНИЯ ОТ META — СЛОВАМИ (владелец 24.12.2026: в списке чатов висело «[вложение: unsupported]»,
 * «[вложение: ig_reel]», «[вложение: template]»). Сервер пишет в историю `[вложение: <тип Meta>]`, когда текста нет;
 * хранимый текст не меняется (на него опирается бот), меняется только показ. Одна таблица на все места: превью
 * списка, пузырь переписки, push сотрудникам. Неизвестный тип — просто «вложение», без служебного слова.
 */
const ATTACHMENT_WORD: Record<string, string> = {
  image: "фото", photo: "фото", video: "видео", audio: "голосовое", voice: "голосовое", file: "файл", document: "документ",
  sticker: "стикер", location: "геометка", contact: "контакт", contacts: "контакт", template: "карточка",
  share: "публикация", post: "публикация", ig_post: "публикация", reel: "видео из Instagram", ig_reel: "видео из Instagram",
  story_mention: "упоминание в истории", ig_story: "история", story: "история",
};
const OWN_TEMPLATE_WORD = "наша карточка с кнопкой";
const PLATFORM: Record<string, string> = { WHATSAPP: "WhatsApp", INSTAGRAM: "Instagram", FACEBOOK: "Messenger", MESSENGER: "Messenger", TELEGRAM: "Telegram", TELEGRAM_DIRECT: "Telegram" };

/** Одно слово для типа вложения. `outgoing` — реплика наша (карточка с кнопкой — наша). */
export function attachmentWord(kind: string, opts: { outgoing?: boolean; channel?: string | null } = {}): string {
  const type = kind.trim().toLowerCase();
  if (type === "template" && opts.outgoing) return OWN_TEMPLATE_WORD;
  if (type === "unsupported") {
    const name = opts.channel ? PLATFORM[opts.channel.toUpperCase()] : undefined;
    return `сообщение, которое ${name ?? "мессенджер"} не показывает`;
  }
  return ATTACHMENT_WORD[type] ?? "вложение";
}

const ATTACHMENT_MARKER = /\[вложение:\s*([^\]\n]+)\]/gu;

/** Все `[вложение: a, b]` в тексте — словами («фото, видео»). Остальной текст не трогается. */
export function humanizeAttachmentMarkers(content: string, opts: { outgoing?: boolean; channel?: string | null } = {}): string {
  if (!content.includes("[вложение:")) return content;
  return content.replace(ATTACHMENT_MARKER, (_all, kinds: string) =>
    [...new Set(kinds.split(",").map((k) => attachmentWord(k, opts)))].join(", "));
}

/**
 * Текст последней реплики для превью в списке чатов, на главной и в блоках «Сегодня»: служебная пометка бота и тип
 * вложения — словами, реплика целиком из пометки — с большой буквы. Скрытый номер — словами «номер скрыт».
 */
export function chatPreviewText(content: string, channel?: string | null, opts: { outgoing?: boolean } = {}): string {
  const marker = describeServiceMarker(content, { channel, attachmentsUnknown: true });
  let text = marker ?? humanizeAttachmentMarkers(content, { channel, outgoing: opts.outgoing });
  if (marker === null && text !== content && /^\s*\[вложение:[^\]]+\]\s*$/u.test(content)) text = text.trim().charAt(0).toUpperCase() + text.trim().slice(1);
  return text.split(MESSAGE_PHONE_MASK).join("номер скрыт");
}
