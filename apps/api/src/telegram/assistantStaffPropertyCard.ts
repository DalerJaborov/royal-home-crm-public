import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { prisma } from "../db.js";
import { uploadsDir } from "../upload.js";
import { isTelegramEnabled, sendHtmlMessage, sendMediaGroupFiles, sendPhotoFromDisk, TelegramApiError, type TelegramDiskPhotoOptions, type TelegramInlineButton } from "./api.js";
import {
  cardAgent, cardField, linkableTelegramId, propertySelect, renderPropertyCard, visibleCaptionLength,
  type CardDistance, type CardLanguage, type CardProperty, type CardVariant,
} from "./assistantPropertyCardText.js";
import { loadUsdRateInfo } from "../lib/money.js";

const PHOTO_LIMIT = 4;
const PHOTO_MAX_BYTES = 10_000_000;
const CAPTION_MAX_CHARS = 1024;
/** Больше этого по стороне или по весу — фото карточки уменьшаем перед отправкой: иначе долгая загрузка и таймаут. */
const SHRINK_SIDE_PX = 1600;
const SHRINK_BYTES = 700_000;
/**
 * sent — ушла; unavailable — этот объект отправить нельзя; uncertain — ответа нет, могла уйти (повтор даст дубль);
 * retry — Telegram сейчас не принимает (429, 5xx, нет связи): карточку держим в очереди. Только для вида «card».
 */
export type CardDelivery = "sent" | "unavailable" | "uncertain" | "retry";

/** Кнопки карточки (вид «card»): «Открыть» и агент объекта. Общая «Ещё» — отдельным сообщением под карточками (assistantPropertyPages.ts). */
export type StaffCardButtonOptions = { crmBase?: string | null };

const buttonWords = {
  ru: { open: "Открыть в CRM", agent: "Агент объекта" },
  tg: { open: "Дар CRM кушодан", agent: "Агенти объект" },
};

function crmOrigin(raw: string | null | undefined): string | null {
  try {
    const url = new URL((raw ?? "").trim());
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

/**
 * Кнопки отдельной карточки. ТЕЛЕФОНА СОБСТВЕННИКА ЗДЕСЬ НЕТ И БЫТЬ НЕ МОЖЕТ (владелец 29.11.2026): ни `tel:`,
 * ни «Позвонить владельцу», ни номера в callback_data. Агент объекта — только имя и упоминание по Telegram-id
 * (tg://user), не номер. Связь с собственником — кнопки «Позвонить»/«Написать» в CRM по правилу lib/ownerContact.ts.
 */
export function buildStaffCardButtons(property: CardProperty, language: CardLanguage, options: StaffCardButtonOptions = {}): TelegramInlineButton[][] {
  const w = buttonWords[language];
  const rows: TelegramInlineButton[][] = [];
  const origin = crmOrigin(options.crmBase);
  if (origin) rows.push([{ text: `🔗 ${w.open}`, url: `${origin}/properties/${property.id}` }]);
  const agent = cardAgent(property);
  const agentId = linkableTelegramId(agent);
  const name = cardField(agent?.fullName, 40);
  if (agentId && name) rows.push([{ text: `👤 ${w.agent}: ${name}`.slice(0, 60), url: `tg://user?id=${agentId}` }]);
  return rows;
}

async function localPropertyPhotos(photos: CardProperty["photos"], limit = PHOTO_LIMIT): Promise<string[]> {
  if (!photos.length) return [];
  const root = await realpath(uploadsDir).catch(() => null);
  if (!root) return [];
  const result = new Set<string>();
  for (const { url } of photos) {
    const name = /^\/uploads\/([a-z\d_.-]+\.(?:jpe?g|png|webp))$/iu.exec(url)?.[1];
    if (!name) continue;
    try {
      const file = await realpath(path.join(root, name));
      if (path.relative(root, file) !== name || result.has(file)) continue;
      const info = await stat(file);
      if (!info.isFile() || info.size === 0 || info.size > PHOTO_MAX_BYTES) continue;
      const { format, width, height, pages } = await sharp(file).metadata();
      if (!["jpeg", "png", "webp"].includes(format ?? "") || !width || !height || (pages ?? 1) !== 1
        || width + height > 10_000 || Math.max(width, height) / Math.min(width, height) > 20) continue;
      result.add(file);
      if (result.size === limit) break;
    } catch {
      // Stale or corrupt photo records cannot prevent delivery of the other photos or the card.
    }
  }
  return [...result];
}

function confirmedMessage(value: unknown): boolean {
  const id = value && typeof value === "object" && "message_id" in value ? value.message_id : null;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

export type StaffCardSendOptions = { variant?: CardVariant; distance?: CardDistance } & StaffCardButtonOptions;

/** Уменьшенная копия во временной папке; не вышло или фото и так лёгкое — null, уйдёт оригинал. */
async function shrunkPhoto(file: string): Promise<{ path: string; dispose: () => Promise<void> } | null> {
  let dir: string | null = null;
  const dispose = async () => { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined); };
  try {
    const [info, meta] = await Promise.all([stat(file), sharp(file).metadata()]);
    if (info.size <= SHRINK_BYTES && Math.max(meta.width ?? 0, meta.height ?? 0) <= SHRINK_SIDE_PX) return null;
    dir = await mkdtemp(path.join(tmpdir(), "shabnam-card-"));
    const target = path.join(dir, "photo.webp");
    await sharp(file).rotate().resize({ width: SHRINK_SIDE_PX, height: SHRINK_SIDE_PX, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 }).toFile(target);
    return { path: target, dispose };
  } catch {
    await dispose();
    return null;
  }
}

function retryLater(error: unknown): boolean {
  if (error instanceof TelegramApiError) return error.errorCode === 429 || (error.errorCode ?? 0) >= 500;
  // Таймаут — исход неизвестен. «fetch failed» — связи нет; не-JSON в ответе — страница ошибки шлюза (5xx).
  return error instanceof SyntaxError || (error instanceof TypeError && error.message === "fetch failed");
}

/** Одна карточка = одно сообщение: фото с подписью и кнопками (у альбома кнопок нет, а подпись только на первом фото). */
async function sendCardMessage(
  chatId: string, photo: string | undefined, html: string, buttons: TelegramInlineButton[][],
  options: TelegramDiskPhotoOptions,
): Promise<unknown> {
  const send = (rows: TelegramInlineButton[][]) => photo
    ? sendPhotoFromDisk(chatId, photo, html, rows.length ? rows : undefined, 15_000, options)
    : sendHtmlMessage(chatId, html, options.replyTo, rows.length ? rows : undefined, options.messageThreadId);
  try {
    return await send(buttons);
  } catch (error) {
    // Кнопку tg://user Telegram отвергает целиком, если агент закрыл ссылку на себя (BUTTON_USER_PRIVACY_RESTRICTED).
    // 400 — сообщение точно не ушло, повтор без этой кнопки дубля не даст.
    const rest = buttons.filter(row => !row.some(button => "url" in button && button.url.startsWith("tg://")));
    if (!(error instanceof TelegramApiError) || error.errorCode !== 400 || rest.length === buttons.length) throw error;
    return send(rest);
  }
}

/** Staff only. The private/group adapter must authorize the audience and the chosen property first. */
export async function sendStaffPropertyCard(
  chatId: string, propertyId: string, language: CardLanguage, replyTo?: number, messageThreadId?: number,
  card: StaffCardSendOptions = {},
): Promise<CardDelivery> {
  if (!isTelegramEnabled()) return "unavailable";
  const property = await prisma.property.findUnique({ where: { id: propertyId, deletedAt: null }, select: propertySelect })
    .catch(() => null);
  if (!property) return "unavailable";
  const variant = card.variant ?? "album";
  // Вторая валюта — только по заданному курсу из Настроек, без запасного.
  const usdToTjs = variant === "card" ? await loadUsdRateInfo().then(info => info.rate, () => null) : null;
  const html = renderPropertyCard(property, language, variant, { usdToTjs, distance: card.distance });
  const fits = visibleCaptionLength(html) <= CAPTION_MAX_CHARS;
  const [first, ...others] = fits ? await localPropertyPhotos(property.photos, variant === "card" ? 1 : PHOTO_LIMIT) : [];
  const options = { singleAttempt: true, replyTo, messageThreadId, parseMode: "HTML" } as const;
  const small = variant === "card" && first ? await shrunkPhoto(first) : null;
  try {
    if (variant === "card") {
      const result = await sendCardMessage(chatId, small?.path ?? first, html, buildStaffCardButtons(property, language, card), options);
      return confirmedMessage(result) ? "sent" : "uncertain";
    }
    if (first && others.length) {
      const result = await sendMediaGroupFiles(chatId, [
        { type: "photo", path: first, caption: html }, ...others.map(file => ({ type: "photo" as const, path: file })),
      ], 15_000, options);
      return Array.isArray(result) && result.length === others.length + 1 && result.every(confirmedMessage) ? "sent" : "uncertain";
    }
    const result = first
      ? await sendPhotoFromDisk(chatId, first, html, undefined, 15_000, options)
      : await sendHtmlMessage(chatId, html, replyTo, undefined, messageThreadId);
    return confirmedMessage(result) ? "sent" : "uncertain";
  } catch (error) {
    if (variant === "card" && retryLater(error)) return "retry";
    if (error instanceof TelegramApiError && [400, 401, 403, 404, 429].includes(error.errorCode ?? 0)) return "unavailable";
    return "uncertain";
  } finally {
    await small?.dispose();
  }
}
