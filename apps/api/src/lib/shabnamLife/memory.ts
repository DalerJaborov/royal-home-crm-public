import { prisma } from "../../db.js";
import { cosineSimilarity, embedText } from "../../ai/embeddings.js";
import { GEMINI_EMBEDDING_MODEL } from "../../ai/geminiTransport.js";
import { memoryBlocked } from "./checks.js";
import { BW, EW } from "../../ai/wordBoundary.js";
import { hidePhonesCompletely } from "../phoneTextMask.js";
import { WORD_MEMORY_KIND } from "../shabnamWords.js";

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
    const text = hidePhonesCompletely(item.text.trim()).slice(0, 500);
    const quote = item.quote ? hidePhonesCompletely(item.quote.trim()).slice(0, 300) : null;
    if (!text || memoryBlocked(text, item.kind) || (quote && memoryBlocked(quote, item.kind))) continue;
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
    // Поправки слов (lib/shabnamWords.ts) — словарь для кода, а не воспоминание к разговору.
    where: { chatId, kind: { not: WORD_MEMORY_KIND }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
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
 * «ШАБНАМ, ЗАБУДЬ ПРО МЕНЯ» (29.11.2026, уточнение владельца: «рабочие данные удалять нельзя»). Стирается ТОЛЬКО её
 * личная память о человеке: что он сказал о себе (вкусы, привычки; семья и здоровье не хранятся вовсе), внутренние шутки с ним и её дневник о нём.
 * НИКОГДА не стираются: клиенты, объекты, сделки, звонки, переписка, задачи, обещания по работе (kind promise),
 * события команды, журнал её сообщений — это рабочие данные CRM, и эта функция трогает только ShabnamMemory
 * личных видов. Возвращает, сколько стёрто.
 */
export const PERSONAL_MEMORY_KINDS = ["person", "joke", "diary"] as const;

export async function forgetPerson(who: { telegramUserId?: string | null; agentId?: string | null }): Promise<number> {
  const or = [
    ...(who.telegramUserId ? [{ authorTelegramId: who.telegramUserId }, { aboutTelegramId: who.telegramUserId }] : []),
    ...(who.agentId ? [{ authorAgentId: who.agentId }, { aboutAgentId: who.agentId }] : []),
  ];
  if (!or.length) return 0;
  // Выученное слово — не личное и остаётся, но кто и какими словами поправил, забываем (ревью 22.12.2026).
  await prisma.shabnamMemory.updateMany({ where: { kind: WORD_MEMORY_KIND, OR: or }, data: { quote: null, authorAgentId: null, authorTelegramId: null } });
  let removed = (await prisma.shabnamMemory.deleteMany({ where: { kind: { in: [...PERSONAL_MEMORY_KINDS] }, OR: or } })).count;
  // Без метки человека (дневник, шутка) — по имени сотрудника в тексте, ЦЕЛЫМ словом (третье ревью 29.11.2026: кусок
  // «Али» стирал «реалистично», «анализ», «Алишер»). База отбирает кандидатов подстрокой, решает граница слова.
  const name = who.agentId ? (await prisma.agent.findUnique({ where: { id: who.agentId }, select: { fullName: true } }))?.fullName.split(/\s+/u)[0] ?? "" : "";
  if (name.length >= 3) {
    const re = nameMentionPattern(name);
    const candidates = await prisma.shabnamMemory.findMany({
      where: { kind: { in: [...PERSONAL_MEMORY_KINDS] }, OR: [{ text: { contains: name, mode: "insensitive" } }, { quote: { contains: name, mode: "insensitive" } }] },
      select: { id: true, text: true, quote: true }, take: FORGET_SCAN_LIMIT,
    });
    const ids = candidates.filter((m) => re.test(m.text) || (m.quote !== null && re.test(m.quote))).map((m) => m.id);
    if (ids.length) removed += (await prisma.shabnamMemory.deleteMany({ where: { id: { in: ids } } })).count;
    // Журнал её порывов не удаляется, а обезличивается: по нему считаются потолки за сутки (wake.ts), и удаление
    // сбило бы счёт. Метки человека у порыва нет — имя убирается целым словом, вектор сказанного стирается.
    const impulses = await prisma.shabnamImpulse.findMany({
      where: { OR: [{ text: { contains: name, mode: "insensitive" } }, { why: { contains: name, mode: "insensitive" } }] },
      select: { id: true, text: true, why: true }, take: FORGET_SCAN_LIMIT,
    });
    for (const row of impulses) {
      const text = row.text.replace(nameMentionPattern(name, "g"), FORGOTTEN);
      const why = row.why.replace(nameMentionPattern(name, "g"), FORGOTTEN);
      if (text === row.text && why === row.why) continue;
      await prisma.shabnamImpulse.update({ where: { id: row.id }, data: { text, why, embedding: [] } });
      removed++;
    }
  }
  return removed;
}

const FORGET_SCAN_LIMIT = 5000;
const FORGOTTEN = "[забыто]";
/** Имя целым словом с обычными окончаниями и «-джон»: «Али», «Алию», «Али-джон», но не «Алишер» и не «анализ». */
export function nameMentionPattern(name: string, flags = ""): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`${BW}${escaped}(?:а|у|ю|я|е|ы|и|ом|ем|ой|ей|ро)?(?:-?(?:джон|ҷон|чон))?${EW}`, `iu${flags}`);
}

/** Слова «забудь про меня» (рус./тадж.) — разбор кодом, без модели: просьба о данных выполняется всегда. */
export function isForgetMeRequest(text: string): boolean {
  return /забудь(?:те)?\s+(?:про\s+меня|обо\s+мне|меня)|маро\s+фаромӯш|маро\s+фаромуш/iu.test(text);
}

/** Дневник старше 90 дней — стирается (вечная память — без срока). */
export async function pruneExpiredMemories(now = new Date()): Promise<number> {
  return (await prisma.shabnamMemory.deleteMany({ where: { expiresAt: { lte: now } } })).count;
}

/** Честный ответ (владелец 29.11): забыто личное, рабочее остаётся в CRM. Таджикский — показать носителю (?). */
export const FORGET_REPLY_RU = (removed: number): string => removed
  ? "Хорошо, забыла всё личное, что знала о вас. Рабочее (клиенты, объекты, сделки, задачи) остаётся в CRM."
  : "Личного про вас я ничего не записывала. Рабочее остаётся в CRM, его я не трогаю.";
export const FORGET_REPLY_TG = (removed: number): string => removed
  ? "Хуб, ҳамаи чизҳои шахсии шуморо фаромӯш кардам. Корҳо (мизоҷон, объектҳо, аҳдҳо) дар CRM мемонанд."
  : "Дар бораи шумо чизи шахсӣ нанавишта будам. Корҳо дар CRM мемонанд.";
