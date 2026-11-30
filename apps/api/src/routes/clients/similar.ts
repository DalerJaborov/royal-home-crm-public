import { Router } from "express";
import { formatClientCode, formatClientName } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { can, requireAuth, scopeToOwnAgent } from "../../auth/middleware.js";
import { resolveClientCardAccess } from "../../lib/clientCardAccess.js";
import { clientNamePhoneSafe } from "../../lib/clientPhone.js";
import { similarClients } from "../../lib/semanticIndex.js";

/**
 * ПОХОЖИЕ КЛИЕНТЫ И ВЕРОЯТНЫЕ ДУБЛИ ПО СМЫСЛУ ПОЖЕЛАНИЙ (29.11.2026, журнал 2026-11-29-embeddings-stage2,
 * рубильник similarClientsHintEnabled). Только подсказка: ничего не сливает и не меняет. Права — как у карточки:
 * открыть подсказку можно только по клиенту с полным доступом, в ответе — только клиенты, которых спрашивающий
 * видит полностью (lib/semanticIndex.ts::visibleClientIds). Номер в имени маскируется без права на телефон.
 */
export const similarClientsRouter = Router();

similarClientsRouter.get("/:id/similar", requireAuth, async (req, res) => {
  const id = String(req.params.id);
  const client = await prisma.client.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, assignedAgentId: true, lastAgentId: true, acceptedAt: true },
  });
  if (!client || (await resolveClientCardAccess(req, client)) !== "full") return res.status(404).json({ error: "Клиент не найден" });
  const hints = await similarClients(id, scopeToOwnAgent(req));
  if (hints.length === 0) return res.json({ items: [] });
  const rows = await prisma.client.findMany({
    where: { id: { in: hints.map((h) => h.clientId) } },
    select: { id: true, shortId: true, fullName: true, kind: true, dualIntent: true, source: true, assignedAgent: { select: { fullName: true } } },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const canSeePhone = can(req, "clients.viewPhone");
  res.json({
    items: hints.flatMap((h) => {
      const c = byId.get(h.clientId);
      if (!c) return [];
      return [{
        id: c.id,
        code: formatClientCode(c.shortId),
        name: clientNamePhoneSafe(formatClientName(c), canSeePhone),
        source: c.source,
        agent: c.assignedAgent?.fullName ?? null,
        score: Math.round(h.score * 100) / 100,
        possibleDuplicate: h.possibleDuplicate,
      }];
    }),
  });
});
