import { prisma } from "../../db.js";
import { getStickerSetStickers, sendHtmlMessage, type TelegramIncomingMessage } from "../../telegram/api.js";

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

/**
 * НАБОР СТИКЕРОВ ШАБНАМ ДЛЯ «ЖИЗНИ» (29.11.2026): ShabnamSticker = стикеры, присланные руководством (выше) +
 * публичные наборы из Настроек (shabnamStickerSets, имена из t.me/addstickers/<имя>; список даёт владелец) + свой
 * стикерпак Royal Home, когда его сделают (тоже имя набора). Эмодзи стикера — его «эмоция»: по нему Шабнам выбирает.
 * Раз в сутки (cron) и по требованию. Удалённый из Настроек набор уходит из выбора.
 */
export async function syncShabnamStickers(): Promise<{ added: number; sets: number; failed: string[] }> {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamStickerSets: true, shabnamCelebrationStickers: true } });
  const sets = [...new Set((settings?.shabnamStickerSets ?? []).map((n) => n.trim().replace(/^https?:\/\/t\.me\/addstickers\//u, "")).filter((n) => /^[A-Za-z0-9_]{1,64}$/u.test(n)))];
  let added = 0;
  const failed: string[] = [];
  const keep = new Set<string>();
  for (const fileId of settings?.shabnamCelebrationStickers ?? []) {
    keep.add(fileId);
    const r = await prisma.shabnamSticker.upsert({ where: { fileId }, create: { fileId, source: "director" }, update: {} });
    if (r.createdAt.getTime() > Date.now() - 60_000) added++;
  }
  for (const name of sets.slice(0, 20)) {
    const stickers = await getStickerSetStickers(name).catch(() => null);
    if (!stickers) { failed.push(name); continue; }
    for (const st of stickers.slice(0, 120)) {
      keep.add(st.fileId);
      await prisma.shabnamSticker.upsert({ where: { fileId: st.fileId }, create: { fileId: st.fileId, emoji: st.emoji, source: `set:${name}` }, update: { emoji: st.emoji } });
    }
    added += stickers.length;
  }
  // Убрали набор из Настроек или стикер у руководства — уходит из выбора (кроме наборов, которые не ответили сейчас).
  await prisma.shabnamSticker.deleteMany({
    where: { fileId: { notIn: [...keep] }, NOT: failed.map((name) => ({ source: `set:${name}` })) },
  });
  return { added, sets: sets.length, failed };
}
