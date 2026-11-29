import { z } from "zod";
import { prisma } from "../../db.js";
import { automationSwitchOn } from "../automationSwitches.js";

/**
 * РЕАКЦИИ ЛЮДЕЙ В ГРУППЕ (29.11.2026, «жизнь Шабнам», владелец: «она видит и понимает всё, что происходит в группе»).
 * Telegram присылает message_reaction, только если бот — администратор группы и тип есть в allowed_updates
 * (telegram/api.ts). Храним только для подключённых групп помощницы: кто (telegram id), на какое сообщение, какие
 * эмодзи сейчас. Пустой список — реакцию сняли. Отсюда «вкус»: что из её сообщений зашло (feed.ts, dream.ts).
 */

const reactionType = z.object({ type: z.string(), emoji: z.string().max(16).optional() }).passthrough();
const reactionUpdate = z.object({
  chat: z.object({ id: z.number().int(), type: z.string().optional() }),
  message_id: z.number().int().positive().max(2_147_483_647),
  user: z.object({ id: z.number().int().positive(), is_bot: z.boolean().optional() }).optional(),
  new_reaction: z.array(reactionType).max(20),
});

/** Эмодзи из новой реакции (платные и свои стикер-реакции пишем словом). */
export function reactionEmojis(raw: unknown): string[] | null {
  const parsed = reactionUpdate.safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.new_reaction.map((r) => (r.type === "emoji" && r.emoji ? r.emoji : r.type === "paid" ? "⭐" : "свой"));
}

export async function captureGroupReaction(raw: unknown): Promise<boolean> {
  const parsed = reactionUpdate.safeParse(raw);
  // Анонимные реакции (от имени чата) и реакции ботов не пишем: «кто» неизвестен.
  if (!parsed.success || !parsed.data.user || parsed.data.user.is_bot) return false;
  const chatId = String(parsed.data.chat.id);
  const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { chatId: true } });
  if (!group || !(await automationSwitchOn("shabnamLifePerceptionEnabled"))) return false;
  const emojis = reactionEmojis(raw) ?? [];
  const key = { chatId, messageId: parsed.data.message_id, telegramUserId: String(parsed.data.user.id) };
  await prisma.assistantGroupReaction.upsert({
    where: { chatId_messageId_telegramUserId: key },
    create: { ...key, emojis },
    update: { emojis },
  });
  return true;
}
