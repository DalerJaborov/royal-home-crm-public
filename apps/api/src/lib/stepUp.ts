import type { Request, Response, NextFunction } from "express";
import { prisma } from "../db.js";
import { isSettingsMaintenancePath, settingsMaintenanceUntil, settingsMaintenanceWindowUntil } from "./settingsMaintenance.js";
import { currentSessionIdFor } from "./requestActor.js";

/**
 * Step-up авторизация («sudo-режим») для критичных разделов — Настройки CRM и
 * управление сотрудниками. Даже с валидным JWT изменения требуют свежего
 * подтверждения личности: код Google Authenticator (если 2FA включена) или
 * пароль. Защищает от украденного/забытого открытым токена директора.
 *
 * Хранится в памяти процесса: API работает одним инстансом, при рестарте
 * элевации просто протухают — это безопасное поведение, а не потеря данных.
 *
 * СРОК НАСТРАИВАЕТСЯ (решение владельца 01.08.2026). Десять минут придумывались
 * под сценарий «зашёл, поменял ключ, вышел», а на разборе настроек и здоровья
 * системы окно истекало прямо посреди работы, и раздел закрывался на полуслове.
 *
 * Но убирать его нельзя, и потолок здесь не формальность. Это единственное, что
 * стоит между открытым ноутбуком администратора и ключами от WhatsApp, Instagram
 * и Anthropic: с валидным токеном, но без подтверждения, их не прочитать и не
 * подменить. Поэтому срок можно растянуть на рабочую сессию, но не на сутки.
 */
const DEFAULT_ELEVATION_MINUTES = 10;
const MAX_ELEVATION_MINUTES = 240;

/** Читается лениво и с потолком: значение приходит из Настроек, то есть снаружи. */
function elevationTtlMs(minutes?: number | null): number {
  const safe = Math.min(Math.max(minutes ?? DEFAULT_ELEVATION_MINUTES, 1), MAX_ELEVATION_MINUTES);
  return safe * 60 * 1000;
}

/**
 * ОКНО — У СЕАНСА УСТРОЙСТВА, А НЕ У СОТРУДНИКА (23.12.2026). Ключ «agentId|sid»: подтверждение
 * или вход на одном устройстве не открывает защищённое на другом. sid — из токена доступа
 * (req.agent.sid); у старого токена без sid — своё окно «-», общее только для таких токенов.
 * Ключ «agentId|*» (на все сеансы) ставит только grantElevation — для тестов; рабочий код
 * открывает окно через grantSessionElevation (сторож tests/step-up-per-session.test.ts).
 */
const elevations = new Map<string, number>();
const ALL_SESSIONS = "*";
const NO_SESSION = "-";

function elevationKey(agentId: string, sid: string | null | undefined): string {
  return `${agentId}|${sid || NO_SESSION}`;
}

/** Окно на все сеансы сотрудника — только тесты (рабочий код: grantSessionElevation). */
export function grantElevation(agentId: string, minutes?: number | null): void {
  elevations.set(`${agentId}|${ALL_SESSIONS}`, Date.now() + elevationTtlMs(minutes));
}

/** Открыть окно подтверждения одному сеансу устройства (вход, /auth/step-up). */
export function grantSessionElevation(agentId: string, sid: string | null | undefined, minutes?: number | null): void {
  elevations.set(elevationKey(agentId, sid), Date.now() + elevationTtlMs(minutes));
}

export { DEFAULT_ELEVATION_MINUTES, MAX_ELEVATION_MINUTES };

function liveUntil(key: string): number | null {
  const until = elevations.get(key);
  if (!until) return null;
  if (until < Date.now()) {
    elevations.delete(key);
    return null;
  }
  return until;
}

/**
 * Открыто ли окно для этого сеанса. sid не передан — берётся сеанс текущего запроса этого же
 * сотрудника (lib/requestActor.ts); вне запроса окна сеанса нет — отказ по умолчанию.
 */
export function isElevated(agentId: string, sid: string | null | undefined = currentSessionIdFor(agentId)): boolean {
  return elevatedUntil(agentId, sid) !== null;
}

/** До какого момента подтверждение действует; null — не подтверждено или истекло. */
export function elevatedUntil(agentId: string, sid: string | null | undefined = currentSessionIdFor(agentId)): Date | null {
  const until = Math.max(liveUntil(elevationKey(agentId, sid)) ?? 0, liveUntil(`${agentId}|${ALL_SESSIONS}`) ?? 0);
  return until > 0 ? new Date(until) : null;
}

/** Закрыть все окна сотрудника (увольнение, сброс второго фактора, «выйти везде»); exceptSid — кроме этого сеанса. */
export function revokeElevation(agentId: string, exceptSid?: string): void {
  const prefix = `${agentId}|`;
  for (const key of [...elevations.keys()]) {
    if (key.startsWith(prefix) && (!exceptSid || key !== elevationKey(agentId, exceptSid))) elevations.delete(key);
  }
}

/** Закрыть окно одного сеанса (выход на устройстве, отзыв устройства). */
export function revokeSessionElevation(agentId: string, sid: string | null | undefined): void {
  elevations.delete(elevationKey(agentId, sid));
}

/**
 * Директор и администратор подтверждения не проходят (решение владельца 23.11.2026:
 * «выключить Google Authenticator для директора и администратора полностью, для любых
 * действий из Телеграма и для настроек: такая защита не нужна»). Касается ТОЛЬКО окна
 * подтверждения действий (Настройки, сотрудники, карточки Шабнам); вход в CRM и код при
 * входе остаются как были. Вернуть защиту без правки кода: STEP_UP_OWNERS_EXEMPT=0 в
 * окружении сервера (тесты ставят именно так, чтобы старые проверки 428 остались в силе).
 */
export function stepUpExemptRole(role: string | null | undefined): boolean {
  if (process.env.STEP_UP_OWNERS_EXEMPT === "0") return false;
  return role === "DIRECTOR" || role === "ADMIN";
}

/** 428 Precondition Required — фронт по нему показывает окно подтверждения. */
export async function requireElevation<P>(req: Request<P>, res: Response, next: NextFunction) {
  if (!req.agent) return res.status(401).json({ error: "Не авторизован" });
  if (stepUpExemptRole(req.agent.role)) return next();
  const sid = req.agent.sid;
  if (!isElevated(req.agent.id, sid) && isSettingsMaintenancePath(req.originalUrl) && settingsMaintenanceWindowUntil()) {
    try {
      const actor = await prisma.agent.findUnique({ where: { id: req.agent.id },
        select: { role: true, permissions: true, isActive: true, totpEnabled: true, fullName: true } });
      const until = actor && settingsMaintenanceUntil(actor);
      if (until) {
        // Record authorization under the temporary policy, not a successful
        // business action or a fictitious SMS verification.
        await prisma.auditLog.create({ data: { action: "SETTINGS_MAINTENANCE_ACCESS", entityType: "Settings",
          entityId: "singleton", agentId: req.agent.id, agentName: actor.fullName,
          meta: { authority: "settings_maintenance", expiresAt: until, method: req.method, path: req.originalUrl.split("?")[0] } } });
        return next();
      }
    } catch (error) { return next(error); }
  }
  if (!isElevated(req.agent.id, sid)) {
    return res.status(428).json({ error: "Требуется подтверждение личности", stepUpRequired: true });
  }
  next();
}
