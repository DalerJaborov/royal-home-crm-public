import { prisma } from "../db.js";
import { isTelegramEnabled, telegramCall } from "../telegram/api.js";
import { setChatCommands, type BotCommand } from "../telegram/groupAdmin.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/**
 * МЕНЮ КОМАНД БОТА ПО РОЛЯМ (director-control, этап 1, 29.11.2026; Bot API setMyCommands со scope).
 *
 * Бот один на клиентов и команду, поэтому меню делится по тому, КТО его видит:
 *  - сотрудник CRM с привязанным Telegram — в своей личке (scope chat): /new и /start Шабнам;
 *  - администраторы групп (scope all_chat_administrators): /assistant_* — включить, выключить, тише, режим;
 *  - клиенты (scope default) — НЕ трогаем: меню клиентов могли настроить в BotFather, и молча переписать
 *    его — сюрприз. Меню чата сотрудника перекрывает умолчание только в его личке.
 * В меню только команды, которые бот уже понимает (telegram/assistantBot.ts): новых обработчиков здесь нет.
 * Уволенному меню снимается (deleteMyCommands по его чату) — вместе с отвязкой Telegram оно и так бесполезно.
 */

export const STAFF_PRIVATE_COMMANDS: readonly BotCommand[] = [
  { command: "new", description: "Начать разговор с Шабнам заново" },
  { command: "start", description: "Что умеет Шабнам" },
];

export const GROUP_ADMIN_COMMANDS: readonly BotCommand[] = [
  { command: "assistant_on", description: "Включить Шабнам в этой группе" },
  { command: "assistant_off", description: "Выключить Шабнам в этой группе" },
  { command: "assistant_quiet", description: "Шабнам молчит, пока не позовут" },
  { command: "assistant_resume", description: "Шабнам снова отвечает как обычно" },
  { command: "assistant_mode", description: "Как Шабнам ведёт себя в группе" },
  { command: "assistant_memory", description: "Что Шабнам помнит о группе" },
];

export interface CommandMenuSyncResult {
  staff: number;
  failed: number;
  groupAdmins: boolean;
}

/** Раз в сутки и после выката: меню сотрудникам и админам групп. Ошибка одного чата не валит остальные. */
export async function syncBotCommandMenus(): Promise<CommandMenuSyncResult> {
  if (!isTelegramEnabled()) return { staff: 0, failed: 0, groupAdmins: false };
  let groupAdmins = false;
  try {
    await telegramCall("setMyCommands", { commands: GROUP_ADMIN_COMMANDS, scope: { type: "all_chat_administrators" } });
    groupAdmins = true;
  } catch (err) {
    void logSystemError("telegram", `Меню команд для админов групп не задано: ${describeError(err)}`, { dedupKey: "telegram-command-menu-admins", dedupWindowMs: 24 * 60 * 60_000 });
  }
  const staff = await prisma.agent.findMany({
    where: { isActive: true, telegramChatId: { not: null } },
    select: { telegramChatId: true },
    take: 500,
  });
  let done = 0;
  let failed = 0;
  for (const row of staff) {
    // Только личка: положительный chat_id. Группу сюда не пускаем — там своё меню админов.
    if (!row.telegramChatId || row.telegramChatId.startsWith("-")) continue;
    try {
      await setChatCommands(row.telegramChatId, [...STAFF_PRIVATE_COMMANDS]);
      done += 1;
    } catch {
      // Человек заблокировал бота — обычное дело; отдельного шума не поднимаем.
      failed += 1;
    }
  }
  return { staff: done, failed, groupAdmins };
}

/** Уволенному — снять меню из его лички (best-effort, шаг гашения доступов). */
export async function clearStaffCommandMenu(telegramChatId: string | null | undefined): Promise<void> {
  if (!telegramChatId || telegramChatId.startsWith("-") || !isTelegramEnabled()) return;
  await telegramCall("deleteMyCommands", { scope: { type: "chat", chat_id: telegramChatId } }).catch(() => undefined);
}
