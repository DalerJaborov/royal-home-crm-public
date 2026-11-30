import { telegramCall } from "./api.js";

/**
 * ВТОРАЯ КНОПКА НА НЕОБРАТИМОЕ В TELEGRAM (director-control, этап 3, 29.11.2026; решение владельца: «вторая кнопка
 * подтверждения на необратимое»).
 *
 * Карточка, где хоть одно действие помечено `irreversible` (уволить, удалить, убрать из группы навсегда, опасный
 * рубильник…), исполняется только со ВТОРОГО нажатия: первое «Подтвердить» меняет кнопки на «⚠️ Да, выполнить» и
 * «Отмена». Второе нажатие принимается 2 минуты; позже (или после перезапуска процесса — отметка в памяти) первое
 * нажатие считается заново. Это защита от случайного пальца, а не от злоумышленника: права, код и стены проверяются
 * дальше как обычно. В CRM то же делает карточка (`ConfirmCard`, фаза «arming»).
 */

export const SECOND_CONFIRM_TTL_MS = 2 * 60_000;
const armed = new Map<string, number>();

type ActionRow = { status: string; preview: unknown };

export function needsSecondConfirm(actions: readonly ActionRow[]): boolean {
  return actions.some((a) => a.status === "PENDING" && (a.preview as { irreversible?: unknown } | null)?.irreversible === true);
}

export function secondConfirmButtons(bundleId: string) {
  return [[
    { text: "⚠️ Да, выполнить", callback_data: `as:ok2:${bundleId}` },
    { text: "✖ Отмена", callback_data: `as:no:${bundleId}` },
  ]];
}

/**
 * Решение по нажатию «ok»/«ok2». `armed` — кнопки заменены, исполнять НЕ надо; `pass` — исполнять.
 * Кнопки меняет сам (editMessageReplyMarkup); не вышло — всё равно `armed`: исполнения без второго нажатия нет.
 */
export async function secondConfirmGate(input: {
  verb: string;
  bundleId: string;
  actions: readonly ActionRow[];
  chatId: string | null;
  messageId: number | undefined;
  now?: number;
}): Promise<"armed" | "pass"> {
  if (!needsSecondConfirm(input.actions)) return "pass";
  const now = input.now ?? Date.now();
  for (const [id, at] of armed) if (now - at > SECOND_CONFIRM_TTL_MS) armed.delete(id);
  const at = armed.get(input.bundleId);
  if (input.verb === "ok2" && at !== undefined && now - at <= SECOND_CONFIRM_TTL_MS) {
    armed.delete(input.bundleId);
    return "pass";
  }
  armed.set(input.bundleId, now);
  if (input.chatId && input.messageId) {
    await telegramCall("editMessageReplyMarkup", {
      chat_id: input.chatId,
      message_id: input.messageId,
      reply_markup: { inline_keyboard: secondConfirmButtons(input.bundleId) },
    }).catch(() => undefined);
  }
  return "armed";
}

/** Только для тестов. */
export function __resetSecondConfirm(): void {
  armed.clear();
}
