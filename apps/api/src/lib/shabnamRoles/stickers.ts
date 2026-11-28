import { prisma } from "../../db.js";
import { sendHtmlMessage, type TelegramIncomingMessage } from "../../telegram/api.js";

/**
 * СТИКЕРЫ ДЛЯ ПОЗДРАВЛЕНИЙ (28.11.2026). Набора в коде не было (ФАКТ: греп sticker — только тип сообщения).
 * Директор, администратор или РОП присылает стикер Шабнам в личку — она запоминает его file_id в Настройках
 * (Settings.shabnamCelebrationStickers) для поздравлений в группе. Тот же стикер ещё раз — убирает.
 */
export const MAX_CELEBRATION_STICKERS = 40;
const CAN_TEACH = new Set(["DIRECTOR", "ADMIN", "HEAD_OF_SALES"]);

/** Обработать стикер в личке. true — сообщение разобрано здесь. */
export async function handleCelebrationSticker(msg: TelegramIncomingMessage, agent: { id: string }): Promise<boolean> {
  const fileId = msg.sticker?.file_id;
  if (!fileId) return false;
  const who = await prisma.agent.findUnique({ where: { id: agent.id }, select: { role: true } });
  if (!who || !CAN_TEACH.has(who.role)) return false;
  const settings = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamCelebrationStickers: true } });
  const list = settings.shabnamCelebrationStickers ?? [];
  const removing = list.includes(fileId);
  const next = removing ? list.filter((s) => s !== fileId) : [...list, fileId].slice(-MAX_CELEBRATION_STICKERS);
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamCelebrationStickers: next } });
  const text = removing
    ? `Убрала этот стикер из поздравлений. Осталось ${next.length}.`
    : `Запомнила, буду поздравлять команду этим стикером. Всего у меня ${next.length}. Пришлёте этот же ещё раз, уберу.`;
  await sendHtmlMessage(String(msg.chat.id), text, msg.message_id);
  return true;
}

export async function randomCelebrationSticker(rand: () => number = Math.random): Promise<string | null> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamCelebrationStickers: true } });
  const list = s?.shabnamCelebrationStickers ?? [];
  return list.length ? list[Math.floor(rand() * list.length)]! : null;
}
