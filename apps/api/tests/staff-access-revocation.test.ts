import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomInt, randomUUID } from "node:crypto";

/**
 * УВОЛЬНЕНИЕ = ВСЕ ДОСТУПЫ ГАСНУТ СРАЗУ (владелец 29.11.2026, lib/staffAccessRevocation.ts).
 * Каждое место доступа погашено; группа без прав бота — failed и повтор доделывает только её;
 * «навсегда» — бан без разбана; учётка владельца не затрагивается; offboard — одна дверь.
 */

const removeCalls: { chatId: string; userId: string; forever: boolean }[] = [];
let failChat: string | null = null;
let onRemove: (() => Promise<void>) | null = null;

vi.mock("../src/telegram/groupAdmin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/groupAdmin.js")>()),
  removeMemberFromChat: vi.fn(async (chatId: string, userId: string, forever: boolean) => {
    if (chatId === failChat) throw new Error("Telegram API banChatMember: Bad Request: not enough rights to restrict/unrestrict chat member");
    removeCalls.push({ chatId, userId, forever });
    if (onRemove) await onRemove();
    return "removed" as const;
  }),
}));

const { prisma } = await import("../src/db.js");
const rev = await import("../src/lib/staffAccessRevocation.js");
const { offboardStaffMember } = await import("../src/lib/staffAdmin.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const phone = () => `+99294${randomInt(1_000_000, 9_999_999)}`;
const tg = () => String(randomInt(100_000_000, 999_999_999));
const ids: string[] = [];
const WORK_CHAT = `-100${randomInt(1_000_000_000, 1_999_999_999)}`;
const ACADEMY_CHAT = `-100${randomInt(2_000_000_000, 2_999_999_999)}`;
let directorId = "";
let prevNewcomer: string[] = [];

async function makeAgent(extra: Record<string, unknown> = {}) {
  const a = await prisma.agent.create({ data: { fullName: `Уволенный ${randomInt(1, 1e6)}`, phone: phone(), role: "AGENT", telegramUserId: tg(), telegramChatId: tg(), ...extra } });
  ids.push(a.id);
  await prisma.session.create({ data: { agentId: a.id, deviceKey: randomUUID(), device: "phone" } });
  await prisma.pushSubscription.create({ data: { agentId: a.id, endpoint: `https://push.test/${randomUUID()}`, p256dh: "x", auth: "y" } });
  await prisma.loginSmsCode.create({ data: { agentId: a.id, codeHash: "h", expiresAt: new Date(Date.now() + 60_000) } });
  await prisma.assistantAction.create({
    data: { agentId: a.id, tool: "list_staff", args: {}, argsHash: randomUUID(), preview: {}, snapshotBefore: {}, expiresAt: new Date(Date.now() + 600_000) },
  });
  return a;
}

beforeAll(async () => {
  const dir = await prisma.agent.create({ data: { fullName: "Директор Увольнения", phone: phone(), role: "DIRECTOR" } });
  directorId = dir.id;
  ids.push(dir.id);
  await prisma.assistantTelegramGroup.create({ data: { chatId: WORK_CHAT, registeredByAgentId: dir.id } });
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { newcomerGroupChatIds: true } });
  prevNewcomer = s?.newcomerGroupChatIds ?? [];
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", newcomerGroupChatIds: [ACADEMY_CHAT] }, update: { newcomerGroupChatIds: [ACADEMY_CHAT] } });
});

afterAll(async () => {
  await prisma.settings.updateMany({ where: { id: "singleton" }, data: { newcomerGroupChatIds: prevNewcomer } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId: WORK_CHAT } });
  await prisma.staffAccessRevocation.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.assistantAction.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

beforeEach(() => {
  removeCalls.length = 0;
  failChat = null;
});

const director = () => ({ id: directorId, role: "DIRECTOR" as const, can: () => true });

describe("revokeStaffAccess — все места доступа", () => {
  it("гасит CRM, пуши, коды, карточки Шабнам, группы (включая Академию) и привязку; сбой одной группы — повтор доделывает только её", async () => {
    const a = await makeAgent({ isActive: false, sipExtension: String(randomInt(7000, 7999)) });
    const userId = a.telegramUserId!;
    failChat = WORK_CHAT;
    const first = await rev.revokeStaffAccess(a.id, { actorId: directorId, restart: true, removeFromGroups: true });

    expect(first.status).toBe("partial");
    expect(first.failed).toEqual(["groups"]);
    expect(first.steps.crm?.status).toBe("done");
    expect(first.steps.phone?.status).toBe("manual"); // внутренний номер — руками на станции
    expect(first.steps.outside?.status).toBe("manual");
    expect(removeCalls.map((c) => c.chatId)).toEqual([ACADEMY_CHAT]); // Академия убрана, рабочая группа — нет прав

    expect(await prisma.session.count({ where: { agentId: a.id, revokedAt: null } })).toBe(0);
    expect(await prisma.pushSubscription.count({ where: { agentId: a.id } })).toBe(0);
    expect(await prisma.loginSmsCode.count({ where: { agentId: a.id } })).toBe(0);
    expect(await prisma.assistantAction.count({ where: { agentId: a.id, status: "PENDING" } })).toBe(0);
    const after = await prisma.agent.findUnique({ where: { id: a.id }, select: { telegramChatId: true, telegramUserId: true } });
    expect(after).toEqual({ telegramChatId: null, telegramUserId: null });

    // Повтор: бот получил права. Снимок telegramUserId пережил отвязку; прочие шаги не повторяются.
    failChat = null;
    removeCalls.length = 0;
    await prisma.staffAccessRevocation.update({ where: { agentId: a.id }, data: { nextRetryAt: new Date(Date.now() - 1000) } });
    const crmAtBefore = first.steps.crm?.at;
    const r = await rev.retryStaffAccessRevocations(new Date(Date.now() + 1000));
    expect(r.retried).toBeGreaterThanOrEqual(1);
    const row = await rev.readStaffAccessRevocation(a.id);
    expect(row?.status).toBe("done"); // ручные шаги — за директором; машине доделывать нечего
    expect(row?.steps.find((s) => s.step === "groups")?.status).toBe("done");
    expect(row?.steps.find((s) => s.step === "crm")?.at).toBe(crmAtBefore);
    expect(removeCalls.every((c) => c.userId === userId)).toBe(true);
    expect(removeCalls.map((c) => c.chatId).sort()).toEqual([ACADEMY_CHAT, WORK_CHAT].sort());
  });

  it("ссылки и цепочка новичка: короткие ссылки из СМС гаснут, цепочка остановлена, Академия — отдельным шагом", async () => {
    const a = await makeAgent({ isActive: false });
    await prisma.shortLink.create({ data: { code: `t${randomInt(100000, 999999)}`, target: "https://royalhome.tj/x", purpose: "newcomer", agentId: a.id, expiresAt: new Date(Date.now() + 86_400_000) } });
    await prisma.newcomerOnboarding.create({ data: { agentId: a.id, status: "sms_sent" } });
    const report = await rev.revokeStaffAccess(a.id, { actorId: directorId, restart: true });
    // В Академию CRM его не звала — ручного шага нет (24.12.2026).
    expect(report.steps.academy?.status).toBe("done");
    expect(report.steps.academy?.detail).toContain("Академия");
    // Звала — закрыть в боте Академии руками (CRM этого не умеет).
    const invited = await makeAgent({ isActive: false, academyInvitedAt: new Date() });
    const invitedReport = await rev.revokeStaffAccess(invited.id, { actorId: directorId, restart: true });
    expect(invitedReport.steps.academy?.status).toBe("manual");
    expect(invitedReport.steps.academy?.detail).toContain("заблокируйте");
    expect(await prisma.shortLink.count({ where: { agentId: a.id, expiresAt: { gt: new Date() } } })).toBe(0);
    expect((await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } })).status).toBe("stopped");
    await prisma.shortLink.deleteMany({ where: { agentId: a.id } });
    await prisma.newcomerOnboarding.deleteMany({ where: { agentId: a.id } });
  });

  it("включили обратно — повтор прекращается, доступ работающему не гасится", async () => {
    const a = await makeAgent({ isActive: false });
    failChat = WORK_CHAT;
    await rev.revokeStaffAccess(a.id, { restart: true, removeFromGroups: true });
    await prisma.agent.update({ where: { id: a.id }, data: { isActive: true } });
    await prisma.staffAccessRevocation.update({ where: { agentId: a.id }, data: { nextRetryAt: new Date(Date.now() - 1000) } });
    removeCalls.length = 0;
    await rev.retryStaffAccessRevocations(new Date(Date.now() + 1000));
    expect((await rev.readStaffAccessRevocation(a.id))?.status).toBe("cancelled");
    expect(removeCalls).toHaveLength(0);
  });

  it("учётка владельца не затрагивается никогда", async () => {
    const owner = await makeAgent({ role: "ADMIN", isOwner: true });
    const r = await rev.revokeStaffAccess(owner.id, { restart: true });
    expect(r.status).toBe("skipped_owner");
    expect(await prisma.session.count({ where: { agentId: owner.id, revokedAt: null } })).toBe(1);
    expect(removeCalls).toHaveLength(0);
    const res = await offboardStaffMember(director(), owner.id, { handover: "none" });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
  });
});

describe("ревью 29.11: группы только при увольнении, снимок Telegram, фон", () => {
  it("временное отключение (тумблер) группы не трогает; потом увольнение — группы делаются", async () => {
    const a = await makeAgent();
    const { updateStaffMember } = await import("../src/lib/staffAdmin.js");
    await updateStaffMember(director(), a.id, { isActive: false });
    await vi.waitFor(async () => expect((await rev.readStaffAccessRevocation(a.id))?.status).toBe("done"));
    const row = await rev.readStaffAccessRevocation(a.id);
    expect(row?.steps.find((s) => s.step === "groups")?.status).toBe("skipped");
    expect(removeCalls).toHaveLength(0);
    const off = await offboardStaffMember(director(), a.id, { handover: "none" });
    expect(off.ok).toBe(true);
    await vi.waitFor(() => expect(removeCalls.length).toBeGreaterThan(0));
    expect(removeCalls.every((c) => c.userId === a.telegramUserId)).toBe(true);
  });

  it("снимок Telegram теперь у действующего сотрудника — из групп не убираю, ручной шаг", async () => {
    const gone = await makeAgent({ isActive: false });
    const userId = gone.telegramUserId!;
    await rev.revokeStaffAccess(gone.id, { restart: true, removeFromGroups: true });
    // Повтор позже: тот же Telegram привязали к новой действующей учётке.
    await prisma.staffAccessRevocation.update({ where: { agentId: gone.id }, data: { steps: {}, status: "partial" } });
    const fresh = await makeAgent({ telegramUserId: userId, telegramChatId: tg() });
    removeCalls.length = 0;
    const r = await rev.revokeStaffAccess(gone.id, { removeFromGroups: true });
    expect(r.steps.groups?.status).toBe("manual");
    expect(r.steps.groups?.detail).toContain(fresh.fullName);
    expect(removeCalls).toHaveLength(0);
  });

  it("фон: ответ сразу без групп, группы доделываются после; второй вызов не запускает второй круг", async () => {
    const a = await makeAgent({ isActive: false });
    const r = await rev.revokeStaffAccess(a.id, { restart: true, removeFromGroups: true, background: true });
    expect(r.steps.groups).toBeUndefined();
    expect(r.steps.crm?.status).toBe("done");
    await vi.waitFor(async () => expect((await rev.readStaffAccessRevocation(a.id))?.steps.find((s) => s.step === "groups")?.status).toBe("done"));
    const bans = removeCalls.filter((c) => c.userId === a.telegramUserId).length;
    await rev.revokeStaffAccess(a.id, { background: true });
    await new Promise((res) => setTimeout(res, 50));
    expect(removeCalls.filter((c) => c.userId === a.telegramUserId).length).toBe(bans);
  });
});

describe("ревью В2: включённую учётку не гасим", () => {
  it("гашение по ВКЛЮЧЁННОЙ учётке ничего не делает и отменяет запись", async () => {
    const a = await makeAgent();
    const r = await rev.revokeStaffAccess(a.id, { restart: true, removeFromGroups: true });
    expect(r.status).toBe("skipped_active");
    expect(await prisma.session.count({ where: { agentId: a.id, revokedAt: null } })).toBe(1);
    expect(removeCalls).toHaveLength(0);
  });

  it("включили посреди обхода групп — дальше никого не убираем", async () => {
    const a = await makeAgent({ isActive: false });
    // После первой группы учётку включают обратно (обход идёт фоном после ответа).
    onRemove = async () => { await prisma.agent.update({ where: { id: a.id }, data: { isActive: true } }); };
    const r = await rev.revokeStaffAccess(a.id, { restart: true, removeFromGroups: true });
    onRemove = null;
    expect(removeCalls).toHaveLength(1);
    expect(r.steps.groups?.status).toBe("skipped");
    expect(r.steps.groups?.detail).toContain("включили обратно");
  });
});

describe("offboardStaffMember — одна дверь", () => {
  it("отключает учётку и гасит всё; «навсегда» — бан без разбана; повтор не трогает сделанное", async () => {
    const a = await makeAgent();
    const res = await offboardStaffMember(director(), a.id, { handover: "none", permanentBan: true });
    expect(res.ok).toBe(true);
    expect((await prisma.agent.findUnique({ where: { id: a.id }, select: { isActive: true } }))?.isActive).toBe(false);
    // Группы — фоном, после ответа (ответ CRM не ждёт Telegram).
    await vi.waitFor(async () => expect((await rev.readStaffAccessRevocation(a.id))?.status).toBe("done"));
    expect(removeCalls.length).toBeGreaterThan(0);
    expect(removeCalls.every((c) => c.forever)).toBe(true);
    const row = await rev.readStaffAccessRevocation(a.id);
    expect(row?.permanentBan).toBe(true);
    expect(row?.steps.filter((s) => s.status === "failed")).toHaveLength(0);

    removeCalls.length = 0;
    const again = await offboardStaffMember(director(), a.id, { handover: "none" });
    expect(again.ok).toBe(true);
    expect(removeCalls).toHaveLength(0); // группы уже сделаны — повтор их не трогает
  });

  it("передача дел одному — без получателя отказ схемы; себя — нельзя", async () => {
    const a = await makeAgent();
    expect((await offboardStaffMember(director(), a.id, { handover: "agent" })).status).toBe(400);
    expect((await offboardStaffMember(director(), directorId, { handover: "none" })).status).toBe(400);
  });
});
