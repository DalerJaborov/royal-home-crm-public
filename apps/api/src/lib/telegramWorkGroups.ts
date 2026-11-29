import { prisma } from "../db.js";
import { parseTelegramChatIds } from "./telegramChats.js";

/**
 * ВСЕ ГРУППЫ И КАНАЛЫ TELEGRAM, ГДЕ ЕСТЬ НАШ БОТ (director-control, 29.11.2026).
 *
 * Одно место ответа на «где у сотрудника может быть доступ в Telegram»: увольнение убирает
 * человека отовсюду отсюда (lib/staffAccessRevocation.ts), проверка прав бота при старте
 * идёт по этому же списку. Списка участников группы в Bot API нет, поэтому идём от групп:
 *  - группы, где включена Шабнам (`AssistantTelegramGroup`) — рабочие группы команды;
 *  - канал компании и группа-обсуждение (`Settings.telegramChannelId`, `telegramDiscussionGroupId`);
 *  - дополнительные чаты публикаций (`Settings.telegramExtraChatIds`);
 *  - группы цепочки новичка — Академия и группа Royal Home (`Settings.newcomerGroupChatIds`).
 * Группу, о которой бот не знает (его там нет), закрыть нельзя — это ручной шаг, и итог
 * увольнения говорит об этом прямо.
 */
export interface KnownTelegramChat {
  chatId: string;
  /** Откуда известна — для журнала и сообщения директору. */
  kind: "work_group" | "channel" | "discussion" | "extra" | "newcomer";
  label: string;
}

export async function listKnownTelegramChats(): Promise<KnownTelegramChat[]> {
  const [groups, settings] = await Promise.all([
    prisma.assistantTelegramGroup.findMany({ select: { chatId: true }, take: 500 }),
    prisma.settings.findUnique({
      where: { id: "singleton" },
      select: { telegramChannelId: true, telegramDiscussionGroupId: true, telegramExtraChatIds: true, newcomerGroupChatIds: true },
    }),
  ]);
  const out: KnownTelegramChat[] = [];
  const seen = new Set<string>();
  const push = (chatId: string | null | undefined, kind: KnownTelegramChat["kind"], label: string) => {
    const id = chatId?.trim();
    if (!id || seen.has(id.toLowerCase())) return;
    seen.add(id.toLowerCase());
    out.push({ chatId: id, kind, label });
  };
  (settings?.newcomerGroupChatIds ?? []).forEach((id, i) => push(id, "newcomer", i === 0 ? "Академия" : i === 1 ? "Группа Royal Home" : `Группа новичка №${i + 1}`));
  for (const g of groups) push(g.chatId, "work_group", "Рабочая группа");
  push(settings?.telegramChannelId, "channel", "Канал компании");
  push(settings?.telegramDiscussionGroupId, "discussion", "Группа обсуждения канала");
  for (const id of parseTelegramChatIds(settings?.telegramExtraChatIds, settings?.telegramChannelId)) push(id, "extra", "Доп. чат публикаций");
  return out;
}
