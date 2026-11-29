import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomInt } from "node:crypto";

/**
 * Директор через Шабнам — общие стены (29.11.2026): рубильник directorShabnamAdminEnabled, предел 10 опасных
 * действий в час, админ-класс скрыт на ходах с файлом, Шабнам не переключает свой рубильник, исходная фраза в журнале.
 */

const { prisma } = await import("../src/db.js");
await import("../src/ai/assistant/tools/index.js");
const guard = await import("../src/lib/assistantAdminGuard.js");
const broker = await import("../src/lib/assistantActions.js");
const { attachedFileHiddenTools } = await import("../src/telegram/assistantAttachedRequest.js");
const { isForbiddenSwitchKey } = await import("../src/lib/settingsSwitches.js");
const { STAFF_TOOL_NAMES } = await import("../src/ai/assistant/tools/staffToolNames.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { default: request } = await import("supertest");
const { app } = await import("../src/app.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { grantElevation } = await import("../src/lib/stepUp.js");

const phone = () => `+99293${randomInt(1_000_000, 9_999_999)}`;
const ids: string[] = [];
let directorId = "";
let targetId = "";
const allCan = () => true;

beforeAll(async () => {
  const dir = await prisma.agent.create({ data: { fullName: "Директор Стены", phone: phone(), role: "DIRECTOR" } });
  const ag = await prisma.agent.create({ data: { fullName: "Агент Стены", phone: phone(), role: "AGENT" } });
  directorId = dir.id;
  targetId = ag.id;
  ids.push(dir.id, ag.id);
});

afterAll(async () => {
  await prisma.settings.updateMany({ where: { id: "singleton" }, data: { directorShabnamAdminEnabled: true } });
  await prisma.assistantAction.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

const actor = () => ({ agentId: directorId, channel: "telegram" as const, telegramPrivate: true, stepUpExempt: true, can: allCan });

describe("чистые правила", () => {
  it("админ-класс скрыт на ходе с файлом целиком, чтение сотрудников — нет", () => {
    const hidden = attachedFileHiddenTools();
    for (const name of ["delete_staff", "update_staff", "set_staff_permissions", "set_switch", "offboard_staff"]) expect(hidden).toContain(name);
    expect(hidden).not.toContain("list_staff");
  });

  it("каждая запись раздела «Команда» — в админ-классе", () => {
    const writes = STAFF_TOOL_NAMES.filter((n) => !["list_staff", "get_staff_card", "staff_now"].includes(n));
    for (const name of writes) expect(guard.isAdminTool(name)).toBe(true);
  });

  it("каждый админ-инструмент помечен: опасный или явно безопасный, ровно одно", async () => {
    const { staffWriteTools } = await import("../src/ai/assistant/tools/staffWriteTools.js");
    const { telegramGroupTools } = await import("../src/ai/assistant/tools/telegramGroupTools.js");
    const { switchRegistryTools } = await import("../src/ai/assistant/tools/switchRegistryTools.js");
    const { newcomerTools } = await import("../src/ai/assistant/tools/newcomerTools.js");
    const writes = [...staffWriteTools, ...telegramGroupTools, ...switchRegistryTools, ...newcomerTools]
      .filter((p) => "executor" in p && p.executor)
      .map((p) => p.name);
    expect(writes.length).toBeGreaterThan(20);
    for (const name of [...writes, ...guard.ADMIN_TOOL_NAMES]) {
      expect(guard.isAdminTool(name), name).toBe(true);
      const marks = Number(guard.ADMIN_DANGEROUS_TOOL_NAMES.includes(name)) + Number(guard.ADMIN_SAFE_TOOL_NAMES.includes(name));
      expect(marks, `${name}: опасный или безопасный — ровно одно`).toBe(1);
    }
    for (const name of ["create_staff", "issue_staff_telegram_link", "resend_newcomer_links", "offboard_staff", "remove_from_group"]) {
      expect(guard.isDangerousAdminTool(name), name).toBe(true);
    }
  });

  it("Шабнам не переключает собственный рубильник", () => {
    expect(isForbiddenSwitchKey("directorShabnamAdminEnabled")).toBe(true);
  });

  it("исходная фраза — до 300 знаков, без лишних пробелов", () => {
    expect(guard.sourceTextForAudit("  отключи   Карима ")).toBe("отключи Карима");
    expect(guard.sourceTextForAudit("х".repeat(500))?.length).toBe(300);
    expect(guard.sourceTextForAudit("  ")).toBeUndefined();
  });
});

describe("общий рубильник на экране CRM", () => {
  it("меняет администратор; директору — 403; поле есть в схеме PATCH /settings", async () => {
    const admin = await prisma.agent.create({ data: { fullName: "Админ Стены", phone: phone(), role: "ADMIN" } });
    ids.push(admin.id);
    const dirToken = signAccessToken({ sub: directorId, role: "DIRECTOR" });
    grantElevation(directorId, 1);
    const denied = await request(app).patch("/api/v1/settings").set("Authorization", `Bearer ${dirToken}`).send({ directorShabnamAdminEnabled: false });
    expect(denied.status).toBe(403);
    expect(await guard.directorShabnamAdminEnabled()).toBe(true);
    const adminToken = signAccessToken({ sub: admin.id, role: "ADMIN" });
    grantElevation(admin.id, 1);
    const ok = await request(app).patch("/api/v1/settings").set("Authorization", `Bearer ${adminToken}`).send({ directorShabnamAdminEnabled: false });
    expect(ok.status).toBe(200);
    expect(await guard.directorShabnamAdminEnabled()).toBe(false);
    // Обход откатом (ревью В1): директор возвращает точку «до выключения» — рубильник остаётся выключенным.
    const point = await prisma.settingsSnapshot.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect((point.payload as { fields?: Record<string, unknown> }).fields?.directorShabnamAdminEnabled ?? (point.payload as Record<string, unknown>).directorShabnamAdminEnabled).not.toBe(false);
    grantElevation(directorId, 1);
    const restored = await request(app).post(`/api/v1/settings/restore-points/${point.id}/restore`).set("Authorization", `Bearer ${dirToken}`);
    expect([200, 409]).toContain(restored.status);
    expect(await guard.directorShabnamAdminEnabled()).toBe(false);
    await prisma.settings.update({ where: { id: "singleton" }, data: { directorShabnamAdminEnabled: true } });
  });

  it("одна дверь «поля только своей роли»: директор — не общий рубильник, админ — не код Authenticator", async () => {
    const { forbiddenRoleFields } = await import("../src/lib/settingsRoleFields.js");
    const dir = await forbiddenRoleFields({ id: directorId, role: "DIRECTOR", canReadInvestigations: true }, ["directorShabnamAdminEnabled", "assistantStaffTotpEnabled", "companyName"]);
    expect([...dir.keys()]).toEqual(["directorShabnamAdminEnabled"]);
    const admin = await prisma.agent.create({ data: { fullName: "Админ Двери", phone: phone(), role: "ADMIN" } });
    ids.push(admin.id);
    const adm = await forbiddenRoleFields({ id: admin.id, role: "ADMIN", canReadInvestigations: false }, ["directorShabnamAdminEnabled", "assistantStaffTotpEnabled", "postShowingCallEnabled"]);
    expect([...adm.keys()].sort()).toEqual(["assistantStaffTotpEnabled", "postShowingCallEnabled"]);
  });
});

describe("брокер", () => {
  it("рубильник выключен — карточка админ-действия не создаётся; CRM не затронута", async () => {
    await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", directorShabnamAdminEnabled: false }, update: { directorShabnamAdminEnabled: false } });
    await expect(broker.createPendingAssistantAction(actor(), "pause_staff_leads", { agentId: targetId, hours: 2 })).rejects.toMatchObject({ code: "ADMIN_DISABLED" });
    await prisma.settings.update({ where: { id: "singleton" }, data: { directorShabnamAdminEnabled: true } });
  });

  it("одиннадцатое опасное действие за час — отказ ADMIN_RATE_LIMIT", async () => {
    const now = new Date();
    await prisma.assistantAction.createMany({
      data: Array.from({ length: guard.ADMIN_DANGEROUS_PER_HOUR }, (_, i) => ({
        agentId: directorId, channel: "telegram", tool: "update_staff", args: {}, argsHash: `h${i}`, preview: {}, snapshotBefore: {},
        status: "EXECUTED" as const, confirmedAt: new Date(now.getTime() - 60_000), executedAt: new Date(now.getTime() - 60_000), expiresAt: now,
      })),
    });
    await expect(guard.assertAdminActionAllowed("delete_staff", actor(), now)).rejects.toMatchObject({ code: "ADMIN_RATE_LIMIT" });
    // Обратимое, не опасное — не упирается в предел.
    await expect(guard.assertAdminActionAllowed("pause_staff_leads", actor(), now)).resolves.toBeUndefined();
    // Чат CRM — та же стена, что Telegram (ревью 29.11.2026: раньше CRM-канал шёл мимо предела).
    await expect(guard.assertAdminActionAllowed("delete_staff", { agentId: directorId, channel: "crm" }, now)).rejects.toMatchObject({ code: "ADMIN_RATE_LIMIT" });
    await prisma.assistantAction.deleteMany({ where: { agentId: directorId } });
  });

  it("рубильник выключен — и в чате CRM карточки нет", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { directorShabnamAdminEnabled: false } });
    await expect(guard.assertAdminActionAllowed("pause_staff_leads", { agentId: directorId, channel: "crm" })).rejects.toMatchObject({ code: "ADMIN_DISABLED" });
    await prisma.settings.update({ where: { id: "singleton" }, data: { directorShabnamAdminEnabled: true } });
  });

  it("гонка: 9 исполнено, три одновременных захвата — проходит ровно один", async () => {
    const now = new Date();
    await prisma.assistantAction.createMany({
      data: Array.from({ length: guard.ADMIN_DANGEROUS_PER_HOUR - 1 }, (_, i) => ({
        agentId: directorId, channel: "telegram", tool: "update_staff", args: {}, argsHash: `r${i}`, preview: {}, snapshotBefore: {},
        status: "EXECUTED" as const, confirmedAt: new Date(now.getTime() - 60_000), executedAt: new Date(now.getTime() - 60_000), expiresAt: now,
      })),
    });
    const pending = await Promise.all([0, 1, 2].map((i) => prisma.assistantAction.create({
      data: { agentId: directorId, channel: "telegram", tool: "delete_staff", args: {}, argsHash: `p${i}`, preview: {}, snapshotBefore: {}, expiresAt: new Date(now.getTime() + 600_000) },
    })));
    const outcomes = await Promise.allSettled(pending.map((row) => guard.claimUnderAdminLimit("delete_staff", directorId, now, (db) =>
      db.assistantAction.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: "CONFIRMED", confirmedAt: now } }))));
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected").every((o) => (o as PromiseRejectedResult).reason.code === "ADMIN_RATE_LIMIT")).toBe(true);
    await prisma.assistantAction.deleteMany({ where: { agentId: directorId } });
  });

  it("исходная фраза сохраняется в карточке", async () => {
    const view = await broker.createPendingAssistantAction({ ...actor(), sourceText: "поставь паузу заявок агенту" }, "pause_staff_leads", { agentId: targetId, hours: 2 });
    const row = await prisma.assistantAction.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.sourceText).toBe("поставь паузу заявок агенту");
  });
});
