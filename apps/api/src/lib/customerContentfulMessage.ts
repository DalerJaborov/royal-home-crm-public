import { ackReactionCandidate } from "../ai/ackTurnDoor.js";
import { clientOwnWords } from "../ai/untrustedContent.js";
import { clientTalksBusiness } from "../messengers/sharedMedia.js";
import { isClosingMessage } from "./botFollowUps.js";

/**
 * «ОК», СМАЙЛИК, «СПАСИБО» — НЕ НОВОЕ ОБРАЩЕНИЕ (24.12.2026, поток P2 и ревью PR 642). Одна чистая проверка для всех, кто
 * по сообщению клиента что-то возвращает в работу: карточку из Корзины (lib/trashReturn.ts) и предложение «закрыть»
 * задачи «Дозвониться» (lib/mustReach.ts). Пустое: нет ни букв, ни цифр (смайлик, стикер), «ок / хорошо / жду», короткое
 * «спасибо» без слов о деле. «Спасибо, хочу купить квартиру» — не пустое.
 */
export function isEmptyCustomerMessage(raw: string | null | undefined): boolean {
  const text = clientOwnWords(raw ?? "").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return true;
  if (ackReactionCandidate(text)) return true;
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  return isClosingMessage(text) && words.length <= 4 && !clientTalksBusiness(text);
}

/** Реплики клиента в переписке (`BotConversation.messages`) после момента `since`: только его собственные слова. */
export function customerLinesSince(messages: unknown, since: Date): string[] {
  if (!Array.isArray(messages)) return [];
  const out: string[] = [];
  for (const raw of messages) {
    const m = raw as { role?: unknown; content?: unknown; at?: unknown } | null;
    if (!m || m.role !== "user" || typeof m.content !== "string" || typeof m.at !== "string") continue;
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || at < since.getTime()) continue;
    const text = clientOwnWords(m.content).trim();
    if (text) out.push(text);
  }
  return out;
}
