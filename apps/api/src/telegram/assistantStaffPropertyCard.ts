import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { prisma } from "../db.js";
import { uploadsDir } from "../upload.js";
import { isTelegramEnabled, sendHtmlMessage, sendMediaGroupFiles, sendPhotoFromDisk, TelegramApiError, type TelegramInlineButton } from "./api.js";
import {
  cardAgent, cardField, linkableTelegramId, propertySelect, renderPropertyCard, visibleCaptionLength,
  type CardLanguage, type CardProperty, type CardVariant,
} from "./assistantPropertyCardText.js";

const PHOTO_LIMIT = 4;
const PHOTO_MAX_BYTES = 10_000_000;
const CAPTION_MAX_CHARS = 1024;
type CardDelivery = "sent" | "unavailable" | "uncertain";

/** Кнопки карточки (вид «card»): «Открыть» и агент объекта. Общая «Ещё» — отдельным сообщением под карточками (assistantPropertyPages.ts). */
export type StaffCardButtonOptions = { crmBase?: string | null };

const buttonWords = {
  ru: { open: "Открыть", agent: "Агент объекта" },
  tg: { open: "Кушодан", agent: "Агенти объект" },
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

export type StaffCardSendOptions = { variant?: CardVariant } & StaffCardButtonOptions;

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
  const html = renderPropertyCard(property, language, variant);
  const fits = visibleCaptionLength(html) <= CAPTION_MAX_CHARS;
  const [first, ...others] = fits ? await localPropertyPhotos(property.photos, variant === "card" ? 1 : PHOTO_LIMIT) : [];
  const options = { singleAttempt: true, replyTo, messageThreadId, parseMode: "HTML" } as const;
  try {
    if (variant === "card") {
      // Одна карточка = одно сообщение: фото с подписью и кнопками (у альбома кнопок нет, а подпись только на первом фото).
      const buttons = buildStaffCardButtons(property, language, card);
      const result = first
        ? await sendPhotoFromDisk(chatId, first, html, buttons.length ? buttons : undefined, 15_000, options)
        : await sendHtmlMessage(chatId, html, replyTo, buttons.length ? buttons : undefined, messageThreadId);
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
    if (error instanceof TelegramApiError && [400, 401, 403, 404, 429].includes(error.errorCode ?? 0)) return "unavailable";
    return "uncertain";
  }
}
