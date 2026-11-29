import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomInt } from "node:crypto";

/**
 * Директор через Шабнам, этап 2 (29.11.2026): двери карточки сотрудника, которых не было у Шабнам —
 * снять блок входа по СМС, ссылка подключения Telegram, отвязать Telegram, выйти со всех устройств.
 */

const { prisma } = await import("../src/db.js");
const tools = await import("../src/ai/assistant/tools/staffWriteTools.js");
const { STAFF_TOOL_NAMES } = await import("../src/ai/assistant/tools/staffToolNames.js");
const { ADMIN_TOOL_NAMES, ADMIN_DANGEROUS_TOOL_NAMES } = await import("../src/lib/assistantAdminGuard.js");
const { logoutStaffEverywhere, PROTECTED_OWNER_ERROR } = await import("../src/lib/staffAdmin.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const phone = () => `+99293${randomInt(1_000_000, 9_999_999)}`;
const ids: string[] = [];
let directorId = "";
let agentId = "";
let ownerId = "";
const director = () => ({ id: directorId, role: "DIRECTOR" as const, can: () => true });

beforeAll(async () => {
  const d = await prisma.agent.create({ data: { fullName: "Директор Доступ", phone: phone(), role: "DIRECTOR" } });
  const a = await prisma.agent.create({ data: { fullName: "Агент Доступ", phone: phone(), role: "AGENT" } });
  const o = await prisma.agent.create({ data: { fullName: "Владелец Доступ", phone: phone(), role: "ADMIN", isOwner: true } });
  directorId = d.id;
  agentId = a.id;
  ownerId = o.id;
  ids.push(d.id, a.id, o.id);
});

afterAll(async () => {
  await prisma.session.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

const NEW = ["reset_staff_login_block", "issue_staff_telegram_link", "unlink_staff_telegram", "logout_staff_everywhere"];

describe("инструменты доступа", () => {
  it("объявлены, скрыты в группе (STAFF_TOOL_NAMES) и входят в админ-класс", () => {
    const names = tools.staffWriteTools.map((t) => t.name);
    for (const name of NEW) {
      expect(names).toContain(name);
      expect(STAFF_TOOL_NAMES).toContain(name);
      expect(ADMIN_TOOL_NAMES).toContain(name);
    }
    expect(ADMIN_DANGEROUS_TOOL_NAMES).toContain("logout_staff_everywhere");
  });

  it("в группе Telegram не доступны, блок входа снимает только директор", () => {
    const base = { agentId: directorId, permissions: new Set(["agents.manage"]) } as never;
    const tool = (name: string) => tools.staffWriteTools.find((t) => t.name === name)!;
    expect(tool("logout_staff_everywhere").allowed({ ...(base as object), role: "DIRECTOR", surface: "telegram-group" } as never)).toBe(false);
    expect(tool("reset_staff_login_block").allowed({ ...(base as object), role: "ADMIN", surface: "telegram" } as never)).toBe(false);
    expect(tool("reset_staff_login_block").allowed({ ...(base as object), role: "DIRECTOR", surface: "telegram" } as never)).toBe(true);
  });
});

describe("выйти со всех устройств", () => {
  it("гасит все сессии сотрудника", async () => {
    await prisma.session.create({ data: { agentId, deviceKey: "test-device", device: "Тест" } });
    const out = await logoutStaffEverywhere(director(), agentId);
    expect(out.ok).toBe(true);
    expect(await prisma.session.count({ where: { agentId, revokedAt: null } })).toBe(0);
  });

  it("учётку владельца не трогает", async () => {
    const out = await logoutStaffEverywhere(director(), ownerId);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.body.error).toBe(PROTECTED_OWNER_ERROR);
  });

  it("себя — нельзя", async () => {
    const out = await logoutStaffEverywhere(director(), directorId);
    expect(out.ok).toBe(false);
  });
});
