import { ASSISTANT_STAFF_TOTP_KEY, SECURITY_AUTOMATION_KEY } from "@royal-home/shared";
import { prisma } from "../db.js";

/**
 * ПОЛЯ НАСТРОЕК, КОТОРЫЕ МЕНЯЕТ ТОЛЬКО СВОЯ РОЛЬ — ОДНА ДВЕРЬ (ревью director-control, 29.11.2026).
 *
 * Зовут обе записи строки Settings, которые несут поля со стороны человека: PATCH /settings (отказ 403) и
 * откат к точке возврата (поле выкидывается из плана). Раньше правило жило только в PATCH, и директор обходил
 * общий рубильник «Шабнам управляет сотрудниками» откатом к старой точке.
 *  - `directorShabnamAdminEnabled` — администратор или владелец (Agent.isOwner), не директор;
 *  - `assistantStaffTotpEnabled` — только директор;
 *  - автоматика СБ и `postShowingCallEnabled` — только тот, кто видит дела СБ.
 */
export interface RoleFieldActor {
  id: string;
  role: string;
  /** Видит ли дела СБ (auth/investigations.ts::canReadInvestigations). */
  canReadInvestigations: boolean;
}

export const ROLE_LOCKED_SETTINGS_FIELDS = ["directorShabnamAdminEnabled", ASSISTANT_STAFF_TOTP_KEY, SECURITY_AUTOMATION_KEY, "postShowingCallEnabled"] as const;

/** Какие из полей этот человек менять не вправе — поле → причина. */
export async function forbiddenRoleFields(actor: RoleFieldActor, fields: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = new Set(fields);
  if (wanted.has("directorShabnamAdminEnabled")) {
    const me = await prisma.agent.findUnique({ where: { id: actor.id }, select: { role: true, isOwner: true } });
    if (!me?.isOwner && me?.role !== "ADMIN") out.set("directorShabnamAdminEnabled", "Этот рубильник меняет только администратор или владелец");
  }
  if (wanted.has(ASSISTANT_STAFF_TOTP_KEY) && actor.role !== "DIRECTOR") out.set(ASSISTANT_STAFF_TOTP_KEY, "Этот переключатель меняет только директор");
  for (const key of [SECURITY_AUTOMATION_KEY, "postShowingCallEnabled"]) {
    if (wanted.has(key) && !actor.canReadInvestigations) out.set(key, "Недостаточно прав");
  }
  return out;
}
