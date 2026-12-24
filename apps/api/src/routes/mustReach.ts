import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { can, requireAuth, requirePermission, scopeToOwnAgent } from "../auth/middleware.js";
import { cardWhereFromParam } from "../lib/cardIdParam.js";
import { resolveClientCardAccess } from "../lib/clientCardAccess.js";
import { closeMustReachDuty, mustReachCardView, mustReachStats } from "../lib/mustReach.js";
import { logAudit } from "../lib/audit.js";

/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА (24.12.2026, lib/mustReach.ts) — API для карточки и для контроля первой недели.
 *  GET  /api/v1/must-reach/clients/:id                 — задача «Дозвониться» карточки (или null);
 *  POST /api/v1/must-reach/clients/:id/personal-phone  — агент поговорил с личного телефона (одна кнопка);
 *  GET  /api/v1/must-reach/stats?days=7                — задач на агента в день и чем закрыты (руководство).
 */
export const mustReachRouter = Router();

async function loadCard(req: Parameters<typeof resolveClientCardAccess>[0], raw: string) {
  const where = cardWhereFromParam(raw);
  if (!where) return null;
  const client = await prisma.client.findUnique({
    where,
    select: { id: true, deletedAt: true, assignedAgentId: true, lastAgentId: true, acceptedAt: true },
  });
  if (!client || client.deletedAt) return null;
  const access = await resolveClientCardAccess(req, client);
  return { client, access };
}

mustReachRouter.get("/clients/:id", requireAuth, async (req, res) => {
  const card = await loadCard(req, String(req.params.id));
  if (!card) return res.status(404).json({ error: "Клиент не найден" });
  if (card.access === "denied") return res.status(403).json({ error: "Недостаточно прав" });
  res.json({ duty: await mustReachCardView(card.client.id) });
});

mustReachRouter.post("/clients/:id/personal-phone", requireAuth, async (req, res) => {
  const card = await loadCard(req, String(req.params.id));
  if (!card) return res.status(404).json({ error: "Клиент не найден" });
  const own = scopeToOwnAgent(req);
  // Закрыть может держатель карточки или руководство с правом назначать агентов.
  if (card.access !== "full" || (own && card.client.assignedAgentId !== own && !can(req, "clients.assign"))) {
    return res.status(403).json({ error: "Недостаточно прав" });
  }
  const closed = await closeMustReachDuty(card.client.id, "personal_phone", { actorId: req.agent!.id });
  if (closed) logAudit(req, "MUST_REACH_PERSONAL_PHONE", "Client", card.client.id, {});
  res.json({ closed, duty: await mustReachCardView(card.client.id) });
});

const statsQuery = z.object({ days: z.coerce.number().int().min(1).max(31).default(7) });

mustReachRouter.get("/stats", requireAuth, requirePermission("clients.assign"), async (req, res) => {
  const parsed = statsQuery.safeParse(req.query);
  if (!parsed.success) return res.status(400).json({ error: "Неверные параметры", details: parsed.error.flatten() });
  res.json({ rows: await mustReachStats(parsed.data.days) });
});
