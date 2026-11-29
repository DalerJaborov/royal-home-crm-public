import { prisma } from "../db.js";
import { setGroupSentSink, TELEGRAM_DELETE_WINDOW_MS } from "./sentMessageLog.js";

/**
 * НОМЕРА СВОИХ СООБЩЕНИЙ В ГРУППАХ — В БАЗЕ (director-control, 29.11.2026).
 *
 * Зачем: директор просит «удали своё сообщение в группе» или «закрепи» — Bot API истории не отдаёт,
 * нужен message_id. В группы пишут два процесса (API — ответы Шабнам, worker — рассылки по расписанию),
 * поэтому память процесса не годится. Хранится только номер и время, без текста: это не журнал
 * переписки (владелец 29.11: журнал сообщений Шабнам в группах не делать). Срок — 48 часов,
 * дальше Telegram удалить всё равно не даст.
 */

/** Подключить запись номеров. Зовут оба процесса при старте; в тестах приёмника нет, пока не позовут. */
export function startGroupSentLog(): void {
  setGroupSentSink((chatId, messageId, at) => {
    void prisma.telegramGroupBotMessage
      .createMany({ data: [{ chatId, messageId, sentAt: new Date(at) }], skipDuplicates: true })
      // Вспомогательная запись: отправку не трогает и журнал ошибок не засоряет.
      .catch(() => {});
  });
}

/** Свои сообщения в группе, которые ещё можно удалить: свежие первыми. */
export async function recentGroupBotMessages(chatId: string, limit: number, now: Date = new Date()): Promise<{ messageId: number; sentAt: Date }[]> {
  return prisma.telegramGroupBotMessage.findMany({
    where: { chatId, sentAt: { gt: new Date(now.getTime() - TELEGRAM_DELETE_WINDOW_MS) } },
    orderBy: [{ sentAt: "desc" }, { messageId: "desc" }],
    take: Math.max(1, Math.min(limit, 100)),
    select: { messageId: true, sentAt: true },
  });
}

export async function forgetGroupBotMessages(chatId: string, messageIds: readonly number[]): Promise<void> {
  if (messageIds.length === 0) return;
  await prisma.telegramGroupBotMessage.deleteMany({ where: { chatId, messageId: { in: [...messageIds] } } });
}

/** Крон: строки старше 48 часов бесполезны. */
export async function cleanupGroupBotMessages(now: Date = new Date()): Promise<number> {
  const done = await prisma.telegramGroupBotMessage.deleteMany({ where: { sentAt: { lt: new Date(now.getTime() - TELEGRAM_DELETE_WINDOW_MS) } } });
  return done.count;
}
