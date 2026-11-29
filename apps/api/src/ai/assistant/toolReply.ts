/**
 * Результат инструмента, который сам доставил сообщение в этот чат (карточка Академии, видеоурок):
 * второй репликой модели дублировать нечего (lessonTools.ts, 29.11.2026). Отдельным модулем, а не в
 * ai/assistant.ts: его зовут и ядро, и Telegram (assistantBot.ts), а узкие подмены ai/assistant.js в
 * тестах не должны отрезать эту проверку.
 */
export function toolReplyNotNeeded(result: unknown): boolean {
  return Boolean(result && typeof result === "object" && (result as { replyNotNeeded?: unknown }).replyNotNeeded === true);
}
