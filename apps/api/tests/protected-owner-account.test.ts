import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import request from "supertest";
import type { PermissionId } from "@royal-home/shared";

/**
 * ЗАЩИЩЁННАЯ УЧЁТКА ВЛАДЕЛЬЦА (29.11.2026, владелец: «учётку владельца никто, включая директора и через
 * Шабнам, не может отключить, удалить, снять права, сменить телефон-логин или сбросить 2FA»).
 *
 * Держим: каждая дверь lib/staffAdmin.ts отказывает директору над Agent.isOwner; сам владелец свою учётку
 * правит; REST и карточка Шабнам отказывают тем же текстом; сторож — новая экспортная функция staffAdmin,
 * которая пишет в чужую учётку, обязана звать forbiddenProtectedTarget (или стоять в явном списке исключений).
 */

const { prisma } = await import("../src/db.js");
const { app } = await import("../src/app.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { grantElevation, revokeElevation } = await import("../src/lib/stepUp.js");
const staffAdmin = await import("../src/lib/staffAdmin.js");
await import("../src/ai/assistant/tools/index.js");
const broker = await import("../src/lib/assistantActions.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const phone = () => `+99293${randomInt(1_000_000, 9_999_999)}`;
const ids: string[] = [];
let ownerId = "";
let directorId = "";
let agentId = "";

const allCan = () => true;
const director = () => ({ id: directorId, role: "DIRECTOR", can: allCan });

beforeAll(async () => {
  const owner = await prisma.agent.create({ data: { fullName: "Владелец Тест", phone: phone(), role: "ADMIN", isOwner: true, totpEnabled: true, totpSecret: "x" } });
  const dir = await prisma.agent.create({ data: { fullName: "Директор Тест", phone: phone(), role: "DIRECTOR" } });
  const ag = await prisma.agent.create({ data: { fullName: "Агент Тест", phone: phone(), role: "AGENT" } });
  ownerId = owner.id;
  directorId = dir.id;
  agentId = ag.id;
  ids.push(owner.id, dir.id, ag.id);
});

afterAll(async () => {
  revokeElevation(directorId);
  await prisma.assistantAction.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

describe("lib/staffAdmin: директор не трогает учётку владельца", () => {
  const denied = (outcome: { ok: boolean; status: number; body: { error?: string } }) => {
    expect(outcome.ok).toBe(false);
    expect(outcome.status).toBe(403);
    expect(outcome.body.error).toBe(staffAdmin.PROTECTED_OWNER_ERROR);
  };

  it("отключить, сменить телефон, роль — отказ", async () => {
    denied(await staffAdmin.updateStaffMember(director(), ownerId, { isActive: false }) as never);
    denied(await staffAdmin.updateStaffMember(director(), ownerId, { phone: "+992900000001" }) as never);
    denied(await staffAdmin.updateStaffMember(director(), ownerId, { role: "AGENT" }) as never);
  });

  it("удалить, права, 2FA, заморозка, передача дел, Telegram, откат роли — отказ", async () => {
    denied(await staffAdmin.deleteStaffMember(director(), ownerId) as never);
    denied(await staffAdmin.setStaffPermissions(director(), ownerId, { granted: [], revoked: ["settings.manage" as PermissionId] }) as never);
    denied(await staffAdmin.resetStaffTwoFactor(director(), ownerId) as never);
    denied(await staffAdmin.freezeStaffMember(director(), ownerId, { reason: "проверка" }) as never);
    denied(await staffAdmin.handoverStaffWork(director(), ownerId, { deactivate: true }) as never);
    denied(await staffAdmin.issueStaffTelegramLink(director(), ownerId) as never);
    denied(await staffAdmin.unlinkStaffTelegram(director(), ownerId) as never);
    denied(await staffAdmin.restoreStaffRole(director(), ownerId, { expectedRole: "ADMIN", role: "AGENT", permissions: null }) as never);
    const row = await prisma.agent.findUniqueOrThrow({ where: { id: ownerId } });
    expect(row.isActive).toBe(true);
    expect(row.totpEnabled).toBe(true);
    expect(row.role).toBe("ADMIN");
  });

  it("сам владелец свою учётку правит, обычного сотрудника директор правит как раньше", async () => {
    const self = await staffAdmin.updateStaffMember({ id: ownerId, role: "ADMIN", can: allCan }, ownerId, { fullName: "Владелец Тест 2" });
    expect(self.ok).toBe(true);
    const other = await staffAdmin.updateStaffMember(director(), agentId, { fullName: "Агент Тест 2" });
    expect(other.ok).toBe(true);
  });
});

describe("REST и Шабнам — тот же отказ", () => {
  it("PATCH /agents/:id и DELETE от директора — 403 с текстом защиты", async () => {
    const token = signAccessToken({ sub: directorId, role: "DIRECTOR" });
    grantElevation(directorId, 1);
    const patch = await request(app).patch(`/api/v1/agents/${ownerId}`).set("Authorization", `Bearer ${token}`).send({ isActive: false });
    expect(patch.status).toBe(403);
    expect(patch.body.error).toBe(staffAdmin.PROTECTED_OWNER_ERROR);
    const del = await request(app).delete(`/api/v1/agents/${ownerId}`).set("Authorization", `Bearer ${token}`);
    expect(del.status).toBe(403);
    expect((await prisma.agent.findUnique({ where: { id: ownerId } }))?.isActive).toBe(true);
  });

  it("карточка Шабнам (update_staff, set_staff_permissions, delete_staff) не создаётся", async () => {
    const actor = { agentId: directorId, channel: "telegram" as const, telegramPrivate: true, stepUpExempt: true, can: allCan };
    for (const [tool, args] of [
      ["update_staff", { agentId: ownerId, changes: { isActive: false } }],
      ["set_staff_permissions", { agentId: ownerId, revoke: ["settings.manage"] }],
      ["delete_staff", { agentId: ownerId }],
      ["reset_staff_2fa", { agentId: ownerId }],
    ] as const) {
      await expect(broker.createPendingAssistantAction(actor, tool, args)).rejects.toMatchObject({ code: "PROTECTED_OWNER" });
    }
  });
});

describe("сторож: каждая запись в чужую учётку проходит защиту владельца", () => {
  it("экспортные функции staffAdmin с targetId/fromId зовут forbiddenProtectedTarget", () => {
    const source = readFileSync(new URL("../src/lib/staffAdmin.ts", import.meta.url), "utf8");
    // Чтение и то, что владельцу не вредит (снять блок СМС, пауза/снятие паузы заявок, возврат передачи).
    const exempt = new Set(["readStaffPermissions", "listStaffHandovers", "resetStaffLoginCodeBlock", "pauseStaffLeads", "resumeStaffLeads", "revertStaffHandover"]);
    const fns = [...source.matchAll(/export async function (\w+)\(([^)]*)\)[^{]*\{([\s\S]*?)\n\}/g)];
    const missing = fns
      .filter(([, name, params]) => /\b(targetId|fromId)\b/.test(params) && !exempt.has(name) && !/^(forbidden|would)/.test(name))
      .filter(([, , , body]) => !body.includes("forbiddenProtectedTarget"))
      .map(([, name]) => name);
    expect(missing).toEqual([]);
  });
});
