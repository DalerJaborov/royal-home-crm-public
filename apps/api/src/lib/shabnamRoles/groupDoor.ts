import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../db.js";
import { sendAnimationByUrl, sendHtmlMessage, sendPhotoBuffer, sendStickerById, setMessageReaction } from "../../telegram/api.js";
import { sendAssistantVoiceReply } from "../../telegram/assistantVoice.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";

/**
 * СООБЩЕНИЕ ШАБНАМ В ГРУППУ КОМАНДЫ ПО ЕЁ ПОЧИНУ — ОДНА ДВЕРЬ (28.11.2026). Поздравления и карточки, которые
 * Шабнам пишет в группу сама, а не в ответ: журнал ShabnamGroupPost (один повод = одно сообщение по dedupKey,
 * последние тексты — чтобы не повторяться), уважение «Шабнам, помолчи» (proactiveMutedUntil), телефонов в тексте
 * нет никогда (проверка ниже — последняя линия, а не основная).
 */

const PHONE_RE = /(?:\+?992[\s-]?)?\b\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}\b/;

/**
 * Группа команды — ТОЛЬКО из Настроек (ревью 28.11.2026): угадывать «самую раннюю подключённую» нельзя, там может
 * оказаться не та группа. Задаёт директор или администратор словами в нужной группе («Шабнам, это группа команды»,
 * инструмент set_team_group) или полем в Настройках. Не задана — в группу ничего не шлём.
 */
export async function resolveTeamGroupChatId(): Promise<string | null> {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true } });
  return settings?.shabnamTeamGroupChatId || null;
}

/** Группа не задана — один раз напомнить директорам, как её задать (ключ повода без даты: одно напоминание). */
export async function remindTeamGroupMissing(): Promise<number> {
  const directors = await prisma.agent.findMany({ where: { role: "DIRECTOR", isActive: true, telegramChatId: { not: null } }, select: { id: true }, take: 10 });
  let sent = 0;
  for (const d of directors) {
    const status = await sendStaffNotice({
      agentId: d.id,
      kind: "celebration",
      html: "Хочу поздравлять команду в группе, но не знаю, какая группа ваша. Напишите в нужной группе: «Шабнам, это группа команды», и я запомню.",
      dedupKey: `shabnam-team-group-missing:${d.id}`,
      subject: "Группа команды",
    });
    if (status === "sent") sent++;
  }
  return sent;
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
  /** Гифка по ссылке (GIPHY, «жизнь Шабнам»); html — подпись к ней (может быть пустой). */
  animationUrl?: string | null;
  /** Ушло: номер записи журнала и сообщения (журнал порывов «жизни Шабнам» связывает их). */
  onSent?: (groupPostId: string, messageId: number | null) => void;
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
  let sent: { message_id?: number } | null;
  // «Жизнь Шабнам» (29.11.2026): её сообщение может быть одним стикером, без текста.
  const stickerOnly = !input.html.trim() && !input.image && !input.animationUrl && Boolean(input.stickerFileId);
  try {
    sent = (input.animationUrl
      ? await sendAnimationByUrl(chatId, input.animationUrl, input.html.trim() || undefined)
      : stickerOnly
      ? await sendStickerById(chatId, input.stickerFileId!)
      : input.image
      ? await sendPhotoBuffer(chatId, input.image, input.html, undefined, { parseMode: "HTML" })
      : await sendHtmlMessage(chatId, input.html)) as { message_id?: number } | null;
  } catch (err) {
    // Не ушло — повод отдаём обратно, следующий тик попробует снова.
    await prisma.shabnamGroupPost.delete({ where: { id: rowId } }).catch(() => undefined);
    void logSystemError("telegram", `Шабнам не написала в группу (${input.kind}): ${describeError(err)}`, { dedupKey: `shabnam-group-post:${input.kind}` });
    return "failed";
  }
  // Ушло: журнал остаётся при любых сбоях ниже, иначе следующий тик пошлёт поздравление второй раз. Номер сообщения
  // записываем СРАЗУ, до голоса и стикера (ревью 29.11.2026): иначе «Молодец, Фаридун!» на поздравление сочтут похвалой ей.
  await prisma.shabnamGroupPost.update({ where: { id: rowId }, data: { messageId: sent?.message_id ?? null } }).catch(() => undefined);
  if (input.voiceText && input.voiceText.length <= VOICE_MAX_CHARS) await sendAssistantVoiceReply(chatId, input.voiceText).catch(() => false);
  if (input.stickerFileId && !stickerOnly) await sendStickerById(chatId, input.stickerFileId).catch(() => undefined);
  input.onSent?.(rowId, sent?.message_id ?? null);
  return "sent";
}

/** Повод уже отправлен (или занят параллельным тиком): рисовать картинку и слать незачем. */
export async function groupPostExists(dedupKey: string): Promise<boolean> {
  return (await prisma.shabnamGroupPost.count({ where: { dedupKey } })) > 0;
}

/**
 * Реакция-эмодзи Шабнам на сообщение в группе команды («жизнь Шабнам», 29.11.2026) — та же дверь: только группа
 * команды, «помолчи» уважается. Журнал — ShabnamImpulse у вызывающего.
 */
export async function reactInTeamGroup(messageId: number, emoji: string, now = new Date()): Promise<"sent" | "no-group" | "muted" | "failed"> {
  const chatId = await resolveTeamGroupChatId();
  if (!chatId) return "no-group";
  const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } });
  if (group?.proactiveMutedUntil && group.proactiveMutedUntil > now) return "muted";
  return (await setMessageReaction(chatId, messageId, emoji)) === "sent" ? "sent" : "failed";
}
