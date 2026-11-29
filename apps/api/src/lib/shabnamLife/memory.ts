import { prisma } from "../../db.js";
import { cosineSimilarity, embedText } from "../../ai/embeddings.js";
import { GEMINI_EMBEDDING_MODEL } from "../../ai/geminiTransport.js";
import { maskAssistantContacts } from "../assistantContacts.js";
import { memoryBlocked } from "./checks.js";

/**
 * ВЕЧНАЯ ПАМЯТЬ ШАБНАМ (29.11.2026, владелец: «будет вечная память, грамотно сделанная… всегда помнит и использует,
 * она растёт?»). Три слоя: окно недавнего — AssistantTelegramContext (7 дней, уже было); эта память — без срока,
 * с поиском по смыслу; дневник — kind = "diary", 90 дней.
 *
 * Эмбеддинги — только через ai/embeddings.ts (одна дверь): задача «эмбеддинги везде» переведёт её на
 * gemini-embedding-2, и память переедет вместе с ней. Нет вектора (сбой, нет ключа) — запись всё равно хранится,
 * её найдут по свежести.
 */

export const MEMORY_KINDS = ["person", "property", "client", "joke", "promise", "event", "taste", "diary"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
const DIARY_DAYS = 90;
const SCAN_LIMIT = 2000;

export interface NewMemory {
  chatId: string;
  kind: MemoryKind;
  text: string;
  quote?: string | null;
  authorAgentId?: string | null;
  authorTelegramId?: string | null;
  aboutAgentId?: string | null;
  aboutTelegramId?: string | null;
  propertyNumber?: number | null;
  occurredAt?: Date;
}

/** Записать воспоминания. Здоровье, семья, вера, долги — отклоняются (checks.memoryBlocked). Возвращает сколько записано. */
export async function rememberMany(items: NewMemory[], now = new Date()): Promise<number> {
  let saved = 0;
  for (const item of items.slice(0, 30)) {
    const text = maskAssistantContacts(item.text.trim()).slice(0, 500);
    const quote = item.quote ? maskAssistantContacts(item.quote.trim()).slice(0, 300) : null;
    if (!text || memoryBlocked(text) || (quote && memoryBlocked(quote))) continue;
    const vector = await embedText(text, "RETRIEVAL_DOCUMENT").catch(() => null);
    await prisma.shabnamMemory.create({
      data: {
        chatId: item.chatId, kind: item.kind, text, quote,
        authorAgentId: item.authorAgentId ?? null, authorTelegramId: item.authorTelegramId ?? null,
        aboutAgentId: item.aboutAgentId ?? null, aboutTelegramId: item.aboutTelegramId ?? null,
        propertyNumber: item.propertyNumber ?? null, occurredAt: item.occurredAt ?? now,
        expiresAt: item.kind === "diary" ? new Date(now.getTime() + DIARY_DAYS * 86_400_000) : null,
        embedding: vector ?? [], embeddingModel: vector ? GEMINI_EMBEDDING_MODEL : null,
      },
    });
    saved++;
  }
  return saved;
}

export interface RecalledMemory { id: string; kind: string; text: string; quote: string | null; occurredAt: Date }

/**
 * Вспомнить к разговору: по смыслу последних сообщений (косинус), плюс свежесть. Линейный проход в Node по
 * последним SCAN_LIMIT записям группы — как поиск объектов (lib/embeddingSearch.ts); при росте — pgvector.
 */
export async function recall(chatId: string, query: string, k = 8, now = new Date()): Promise<RecalledMemory[]> {
  const rows = await prisma.shabnamMemory.findMany({
    where: { chatId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    orderBy: { createdAt: "desc" },
    take: SCAN_LIMIT,
    select: { id: true, kind: true, text: true, quote: true, occurredAt: true, embedding: true },
  });
  if (!rows.length) return [];
  const vector = query.trim() ? await embedText(query.slice(0, 2000), "RETRIEVAL_QUERY").catch(() => null) : null;
  const scored = rows.map((row, i) => ({
    row,
    score: (vector && row.embedding.length ? cosineSimilarity(vector, row.embedding) : 0) + (1 - i / rows.length) * 0.05,
  }));
  scored.sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, k).map((s) => s.row);
  await prisma.shabnamMemory.updateMany({ where: { id: { in: picked.map((r) => r.id) } }, data: { lastUsedAt: now, useCount: { increment: 1 } } });
  return picked.map(({ embedding: _e, ...rest }) => rest);
}

/**
 * «ШАБНАМ, ЗАБУДЬ ПРО МЕНЯ» — всё, где человек автор или о нём речь, сразу и насовсем (по telegram id и по
 * сотруднику CRM, во всех группах). Возвращает, сколько стёрто.
 */
export async function forgetPerson(who: { telegramUserId?: string | null; agentId?: string | null }): Promise<number> {
  const or = [
    ...(who.telegramUserId ? [{ authorTelegramId: who.telegramUserId }, { aboutTelegramId: who.telegramUserId }] : []),
    ...(who.agentId ? [{ authorAgentId: who.agentId }, { aboutAgentId: who.agentId }] : []),
  ];
  if (!or.length) return 0;
  return (await prisma.shabnamMemory.deleteMany({ where: { OR: or } })).count;
}

/** Слова «забудь про меня» (рус./тадж.) — разбор кодом, без модели: просьба о данных выполняется всегда. */
export function isForgetMeRequest(text: string): boolean {
  return /забудь(?:те)?\s+(?:про\s+меня|обо\s+мне|меня)|маро\s+фаромӯш|маро\s+фаромуш/iu.test(text);
}

/** Дневник старше 90 дней — стирается (вечная память — без срока). */
export async function pruneExpiredMemories(now = new Date()): Promise<number> {
  return (await prisma.shabnamMemory.deleteMany({ where: { expiresAt: { lte: now } } })).count;
}
