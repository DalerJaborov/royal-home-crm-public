import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { requireAuth, requirePermission } from "../auth/middleware.js";
import { cardWhereFromParam } from "../lib/cardIdParam.js";
import { resolveClientCardAccess } from "../lib/clientCardAccess.js";
import { mustReachCardView, mustReachStats } from "../lib/mustReach.js";
import { clientPhoneHint } from "../lib/clientPhoneSuspect.js";

/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА (24.12.2026, lib/mustReach.ts) — API для карточки и для контроля первой недели.
 *  GET  /api/v1/must-reach/clients/:id                 — задача «Дозвониться» карточки (или null) и подсказка о номере
 *                                                         (phoneHint: «в номере не хватает одной цифры…» или null, 24.12.2026);
 *  GET  /api/v1/must-reach/stats?days=7                — задач на агента в день и чем закрыты (руководство).
 */
export const mustReachRouter = Router();

async function loadCard(req: Parameters<typeof resolveClientCardAccess>[0], raw: string) {
  const where = cardWhereFromParam(raw);
  if (!where) return null;
  const client = await prisma.client.findUnique({
    where,
    select: { id: true, deletedAt: true, assignedAgentId: true, lastAgentId: true, acceptedAt: true, phone: true },
  });
  if (!client || client.deletedAt) return null;
  const access = await resolveClientCardAccess(req, client);
  return { client, access };
}

mustReachRouter.get("/clients/:id", requireAuth, async (req, res) => {
  const card = await loadCard(req, String(req.params.id));
  if (!card) return res.status(404).json({ error: "Клиент не найден" });
  if (card.access === "denied") return res.status(403).json({ error: "Недостаточно прав" });
  // Подсказка о номере — и у карточек без задачи «Дозвониться» (старые клиенты): строка у кнопки «Позвонить» та же.
  // Цифр она не раскрывает (только «не хватает цифры»), поэтому видна и тем, кому номер закрыт маской.
  const [duty, phoneHint] = await Promise.all([mustReachCardView(card.client.id), clientPhoneHint(card.client).catch(() => null)]);
  res.json({ duty, phoneHint });
});

const statsQuery = z.object({ days: z.coerce.number().int().min(1).max(31).default(7) });

mustReachRouter.get("/stats", requireAuth, requirePermission("clients.assign"), async (req, res) => {
  const parsed = statsQuery.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры", details: parsed.error.flatten() });
  res.json({ rows: await mustReachStats(parsed.data.days) });
});
