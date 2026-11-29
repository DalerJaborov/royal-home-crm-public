import { prisma } from "../../db.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { sendHtmlMessage, type TelegramIncomingMessage } from "../../telegram/api.js";

/**
 * СТИКЕРЫ ДЛЯ ПОЗДРАВЛЕНИЙ (28.11.2026). Набора в коде не было (ФАКТ: греп sticker — только тип сообщения).
 * Директор, администратор или РОП присылает стикер Шабнам в личку — она запоминает его file_id в Настройках
 * (Settings.shabnamCelebrationStickers) для поздравлений в группе. Тот же стикер ещё раз — убирает.
 */
export const MAX_CELEBRATION_STICKERS = 40;
const CAN_TEACH = new Set(["DIRECTOR", "ADMIN", "HEAD_OF_SALES"]);

/**
 * ДОБАВИТЬ СТИКЕР — ТОЛЬКО ПО ПРОСЬБЕ СЛОВАМИ (владелец 29.11.2026: «почему она ждёт стикеры?»). Раньше любой стикер
 * руководителя в личку молча добавлялся в набор поздравлений. Теперь: «добавь этот стикер в поздравления» (или «убери
 * стикер») открывает окно на 10 минут, и только стикеры в этом окне идут в набор; иначе стикер — просто стикер
 * (реакция, telegram/assistantPrivateHuman.ts).
 */
const TEACH_WINDOW_MS = 10 * 60_000;
const teachWindows = new Map<string, number>();

export function stickerTeachRequest(text: string): boolean {
  const t = text.trim();
  if (/(?:^|\s)(?:не\s+(?:надо|нужно)|не\s+добавл)/iu.test(t)) return false;
  // «Удали/убери стикер» без слова «поздравления» — не про набор (ревью 29.11.2026).
  if (/(?:добав|запомн|сохран|возьм)\p{L}*\s+(?:\p{L}+\s+){0,2}стикер|стикер\p{L}*\s+(?:для|в|к)\s+поздравлен/iu.test(t)) return true;
  // По-таджикски: «ин стикерро ба табрикҳо илова кун», «стикерро нигоҳ дор» (ревью 29.11.2026).
  if (/стикер\p{L}*\s+(?:\p{L}+\s+){0,2}(?:илова|нигоҳ|нигох|захира)|(?:илова|захира)\s+кун\p{L}*\s+(?:ин\s+)?стикер/iu.test(t)) return true;
  return /(?:убер|удал)\p{L}*\s+(?:\p{L}+\s+){0,2}стикер/iu.test(t) && /поздравлен/iu.test(t);
}

export async function openStickerTeachWindow(agentId: string, now = Date.now()): Promise<boolean> {
  // Поздравления выключены — и набор для них не собираем (находка соседнего чата 29.11.2026).
  if (!(await automationSwitchOn("shabnamCelebrateEnabled"))) return false;
  const who = await prisma.agent.findUnique({ where: { id: agentId }, select: { role: true } });
  if (!who || !CAN_TEACH.has(who.role)) return false;
  teachWindows.set(agentId, now + TEACH_WINDOW_MS);
  return true;
}

export function stickerTeachWindowOpen(agentId: string, now = Date.now()): boolean {
  const until = teachWindows.get(agentId);
  return Boolean(until && until > now);
}

/** Обработать стикер в личке. true — сообщение разобрано здесь. Только в окне после просьбы словами. */
export async function handleCelebrationSticker(msg: TelegramIncomingMessage, agent: { id: string }): Promise<boolean> {
  const fileId = msg.sticker?.file_id;
  if (!fileId || !stickerTeachWindowOpen(agent.id) || !(await automationSwitchOn("shabnamCelebrateEnabled"))) return false;
  // Окно — на один стикер (ревью 29.11.2026): дальше стикеры снова просто стикеры.
  teachWindows.delete(agent.id);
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
