import type { NextFunction, Request, Response } from "express";
import { prisma } from "../db.js";

/**
 * ВЛАДЕЛЕЦ ПРОДУКТА — ОДНА ДВЕРЬ (29.11.2026, «Мысли Шабнам»). Не роль и не право: директоров может быть несколько,
 * а журнал её порывов и память видит только владелец (Agent.isOwner). Колонка и миграция — общие с веткой
 * feat/director-control-29-11 (защищённая учётка владельца, lib/staffAdmin.ts::forbiddenProtectedTarget — про ЦЕЛЬ
 * чужого действия); здесь — про того, КТО смотрит. Флаг ставит только apps/api/scripts/mark-owner-account.ts (той же
 * ветки). Читается из базы на каждый запрос — как права (auth/middleware.ts), без кэша в токене.
 */
export async function isProductOwner(agentId: string | null | undefined): Promise<boolean> {
  if (!agentId) return false;
  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { isOwner: true, isActive: true } });
  return Boolean(agent?.isOwner && agent.isActive);
}

/** Владельцы с Telegram — кому Шабнам пишет свои мысли в личку. */
export async function productOwnerIds(): Promise<string[]> {
  const rows = await prisma.agent.findMany({ where: { isOwner: true, isActive: true, telegramChatId: { not: null } }, select: { id: true }, take: 5 });
  return rows.map((r) => r.id);
}

/** После requireAuth: не владелец — 403. */
export async function requireProductOwner(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (await isProductOwner(req.agent?.id)) return next();
  res.status(403).json({ error: "Раздел доступен только владельцу" });
}
