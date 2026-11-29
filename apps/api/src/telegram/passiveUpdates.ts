import type { TelegramUpdate } from "./api.js";

/**
 * ТИПЫ СОБЫТИЙ, КОТОРЫЕ БОТ ПРИНИМАЕТ, НО НЕ РАЗБИРАЕТ (30.11.2026).
 *
 * Владелец: «принимать всё, что есть». Список allowed_updates (telegram/api.ts) теперь шире, чем умеет
 * диспетчер (telegram/bot.ts). Всё, что не из списка ниже, — пассивное: не сообщение группы, не запуск Шабнам,
 * не запись о дубле доставки, не строка в журнале ошибок. Только счётчик (и debug-строка при TELEGRAM_DEBUG_UPDATES=1).
 * `channel_post` — это каналы, а не наши чаты: даже если бота добавили в канал, клиентского разговора там нет.
 */
const HANDLED_UPDATE_KEYS = [
  "message", "edited_message", "callback_query", "chat_member", "my_chat_member", "chat_join_request", "message_reaction",
] as const;

const skipped = new Map<string, number>();

/** Название типа события или "unknown" (будущие типы Telegram, о которых этот код не знает). */
function passiveKind(update: TelegramUpdate): string | null {
  const record = update as unknown as Record<string, unknown>;
  if (HANDLED_UPDATE_KEYS.some((key) => record[key] != null)) return null;
  for (const key of Object.keys(record)) {
    if (key !== "update_id" && record[key] != null) return key;
  }
  return "unknown";
}

/** true — апдейт пассивный: его посчитали, дальше он не идёт. Никогда не бросает. */
export function skipPassiveTelegramUpdate(update: TelegramUpdate | null | undefined): boolean {
  if (!update || typeof update !== "object") return true;
  const kind = passiveKind(update);
  if (kind === null) return false;
  skipped.set(kind, (skipped.get(kind) ?? 0) + 1);
  if (process.env.TELEGRAM_DEBUG_UPDATES === "1") {
    console.debug(`[telegram] апдейт ${update.update_id}: тип ${kind} принят и пропущен`);
  }
  return true;
}

/** Сколько пассивных апдейтов пропущено по типам с запуска процесса (для отладки и тестов). */
export function passiveTelegramUpdateCounts(): Record<string, number> {
  return Object.fromEntries(skipped);
}

export function resetPassiveTelegramUpdateCounts(): void {
  skipped.clear();
}
