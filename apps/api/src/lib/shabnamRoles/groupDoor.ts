import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../db.js";
import { sendHtmlMessage, sendPhotoBuffer, sendStickerById } from "../../telegram/api.js";
import { sendAssistantVoiceReply } from "../../telegram/assistantVoice.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";

/**
 * СООБЩЕНИЕ ШАБНАМ В ГРУППУ КОМАНДЫ ПО ЕЁ ПОЧИНУ — ОДНА ДВЕРЬ (28.11.2026). Поздравления и карточки, которые
 * Шабнам пишет в группу сама, а не в ответ: журнал ShabnamGroupPost (один повод = одно сообщение по dedupKey,
 * последние тексты — чтобы не повторяться), уважение «Шабнам, помолчи» (proactiveMutedUntil), телефонов в тексте
 * нет никогда (проверка ниже — последняя линия, а не основная).
 */

const PHONE_RE = /(?:\+?992[\s-]?)?\b\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}\b/;

/** Группа команды: из Настроек, иначе самая ранняя подключённая и не отказавшаяся от памяти. */
export async function resolveTeamGroupChatId(): Promise<string | null> {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true } });
  if (settings?.shabnamTeamGroupChatId) return settings.shabnamTeamGroupChatId;
  const group = await prisma.assistantTelegramGroup.findFirst({ where: { contextOptOutAt: null }, orderBy: { createdAt: "asc" }, select: { chatId: true } });
  return group?.chatId ?? null;
}

/** Последние тексты вида — чтобы новый не повторял их. */
export async function recentGroupTexts(kind: string, take = 30): Promise<string[]> {
  const rows = await prisma.shabnamGroupPost.findMany({ where: { kind }, orderBy: { createdAt: "desc" }, take, select: { text: true } });
  return rows.map((r) => r.text);
}

export interface GroupPostInput {
  kind: string;
  dedupKey: string;
  html: string;
  image?: Buffer | null;
  stickerFileId?: string | null;
  /** Короткая реплика голосом Шабнам (до VOICE_MAX_CHARS, числа словами делает озвучка). */
  voiceText?: string | null;
}

/** Голосом в группу — только короткое: месячный лимит знаков ElevenLabs общий. */
export const VOICE_MAX_CHARS = 200;

export type GroupPostStatus = "sent" | "duplicate" | "no-group" | "muted" | "blocked" | "failed";

export async function postToTeamGroup(input: GroupPostInput, now = new Date()): Promise<GroupPostStatus> {
  if (PHONE_RE.test(input.html.replace(/<[^>]+>/g, ""))) return "blocked";
  const chatId = await resolveTeamGroupChatId();
  if (!chatId) return "no-group";
  const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } });
  if (group?.proactiveMutedUntil && group.proactiveMutedUntil > now) return "muted";
  let rowId: string;
  try {
    rowId = (await prisma.shabnamGroupPost.create({ data: { chatId, kind: input.kind, dedupKey: input.dedupKey, text: input.html } })).id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return "duplicate";
    throw err;
  }
  try {
    const sent = (input.image
      ? await sendPhotoBuffer(chatId, input.image, input.html, undefined, { parseMode: "HTML" })
      : await sendHtmlMessage(chatId, input.html)) as { message_id?: number } | null;
    if (input.voiceText && input.voiceText.length <= VOICE_MAX_CHARS) await sendAssistantVoiceReply(chatId, input.voiceText).catch(() => false);
    if (input.stickerFileId) await sendStickerById(chatId, input.stickerFileId).catch(() => undefined);
    await prisma.shabnamGroupPost.update({ where: { id: rowId }, data: { messageId: sent?.message_id ?? null } });
    return "sent";
  } catch (err) {
    await prisma.shabnamGroupPost.delete({ where: { id: rowId } }).catch(() => undefined);
    void logSystemError("telegram", `Шабнам не написала в группу (${input.kind}): ${describeError(err)}`, { dedupKey: `shabnam-group-post:${input.kind}` });
    return "failed";
  }
}
