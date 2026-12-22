import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { requireAuth } from "../auth/middleware.js";
import { requireProductOwner } from "../lib/productOwner.js";
import { resetWordFixCache, WORD_MEMORY_KIND } from "../lib/shabnamWords.js";

/**
 * «МЫСЛИ ШАБНАМ» (29.11.2026, «жизнь Шабнам»): журнал порывов и её память — для экрана CRM рядом с личкой директора.
 * Видит ТОЛЬКО владелец продукта (Agent.isOwner, решение владельца 29.11): директору и остальным 403. Телефонов в журнале и памяти нет (маска при записи, lib/shabnamLife/*).
 */
export const shabnamLifeRouter = Router();

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.coerce.date().optional(),
});

shabnamLifeRouter.get("/impulses", requireAuth, requireProductOwner, async (req, res) => {
  const parsed = listQuery.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры" });
  const { limit, before } = parsed.data;
  const items = await prisma.shabnamImpulse.findMany({
    where: before ? { createdAt: { lt: before } } : {},
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { id: true, createdAt: true, action: true, form: true, text: true, why: true, topic: true, blockedReason: true },
  });
  const mind = await prisma.shabnamMind.findFirst({ orderBy: { updatedAt: "desc" }, select: { mood: true, onMyMind: true, notesForLater: true, updatedAt: true } });
  res.json({ items, mind });
});

const memoryQuery = z.object({
  kind: z.string().max(20).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

shabnamLifeRouter.get("/memories", requireAuth, requireProductOwner, async (req, res) => {
  const parsed = memoryQuery.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры" });
  const list = (where: Prisma.ShabnamMemoryWhereInput) => prisma.shabnamMemory.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: parsed.data.limit,
    select: { id: true, kind: true, text: true, quote: true, occurredAt: true, useCount: true, expiresAt: true },
  });
  if (parsed.data.kind) return res.json({ items: await list({ kind: parsed.data.kind }) });
  // Выученные слова действуют на все её тексты, поэтому всегда сверху: за пару недель их вытеснил бы ночной дневник.
  const [words, rest] = await Promise.all([list({ kind: WORD_MEMORY_KIND }), list({ kind: { not: WORD_MEMORY_KIND } })]);
  res.json({ items: [...words, ...rest] });
});

shabnamLifeRouter.delete("/memories/:id", requireAuth, requireProductOwner, async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Неверный номер" });
  const row = await prisma.shabnamMemory.findUnique({ where: { id: id.data }, select: { kind: true, text: true } });
  // Слово стираем вместе с его двойниками, иначе пара продолжила бы действовать.
  const removed = await prisma.shabnamMemory.deleteMany({ where: row?.kind === WORD_MEMORY_KIND ? { kind: row.kind, text: row.text } : { id: id.data } });
  if (!removed.count) return res.status(404).json({ error: "Не найдено" });
  // Удалили выученное слово: перестаёт действовать сразу, во втором процессе в пределах минуты.
  resetWordFixCache();
  res.json({ ok: true });
});
