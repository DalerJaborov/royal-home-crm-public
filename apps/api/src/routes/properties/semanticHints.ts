import { Router } from "express";
import { formatClientCode, formatClientName } from "@royal-home/shared";
import { prisma } from "../../db.js";
import { can, requireAuth, scopeToOwnAgent } from "../../auth/middleware.js";
import { clientNamePhoneSafe } from "../../lib/clientPhone.js";
import { maskPropertyTextForViewer } from "../../lib/ownerContact.js";
import { buyerMatchesForProperty, similarPropertiesByPhoto } from "../../lib/semanticIndex.js";

/**
 * ПОДСКАЗКИ ПО СМЫСЛУ У ОБЪЕКТА (29.11.2026, журнал 2026-11-29-embeddings-stage2):
 *  - GET /:id/buyer-matches — покупатели, чьи пожелания ближе всего к описанию объекта (рубильник
 *    propertyBuyerMatchHintEnabled). Агенту — только свои принятые клиенты, руководству — все. Клиентам не уходит ничего.
 *  - GET /:id/similar-by-photo — похожие объекты и вероятные дубли по фото (рубильник propertyPhotoEmbeddingsEnabled).
 * `pending: true` — векторов объекта ещё нет (фон посчитает за минуты), это не «никого нет».
 */
export const propertySemanticHintsRouter = Router();

async function liveProperty(id: string) {
  return prisma.property.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
}

propertySemanticHintsRouter.get("/:id/buyer-matches", requireAuth, async (req, res) => {
  const id = String(req.params.id);
  if (!(await liveProperty(id))) return res.status(404).json({ error: "Объект не найден" });
  const hints = await buyerMatchesForProperty(id, scopeToOwnAgent(req));
  if (hints === null) return res.json({ items: [], pending: true });
  const rows = hints.length
    ? await prisma.client.findMany({
        where: { id: { in: hints.map((h) => h.clientId) } },
        select: { id: true, shortId: true, fullName: true, kind: true, dualIntent: true, assignedAgent: { select: { fullName: true } } },
      })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const canSeePhone = can(req, "clients.viewPhone");
  res.json({
    pending: false,
    items: hints.flatMap((h) => {
      const c = byId.get(h.clientId);
      return c ? [{ id: c.id, code: formatClientCode(c.shortId), name: clientNamePhoneSafe(formatClientName(c), canSeePhone),
        agent: c.assignedAgent?.fullName ?? null, score: Math.round(h.score * 100) / 100 }] : [];
    }),
  });
});

propertySemanticHintsRouter.get("/:id/similar-by-photo", requireAuth, async (req, res) => {
  const id = String(req.params.id);
  if (!(await liveProperty(id))) return res.status(404).json({ error: "Объект не найден" });
  const hints = await similarPropertiesByPhoto(id);
  if (hints === null) return res.json({ items: [], pending: true });
  const rows = hints.length
    ? await prisma.property.findMany({ where: { id: { in: hints.map((h) => h.propertyId) } }, select: { id: true, shortId: true, title: true, status: true } })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Название похожего объекта — свободный текст агента: номер по праву properties.viewOwners (ревью 3).
  const canViewOwners = can(req, "properties.viewOwners");
  res.json({
    pending: false,
    items: hints.flatMap((h) => {
      const p = byId.get(h.propertyId);
      return p ? [{ id: p.id, shortId: p.shortId, title: maskPropertyTextForViewer(p.title, canViewOwners), status: p.status, score: Math.round(h.score * 100) / 100, probableDuplicate: h.probableDuplicate }] : [];
    }),
  });
});
