import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomInt } from "node:crypto";

/**
 * ГРУППЫ TELEGRAM ЧЕРЕЗ ШАБНАМ (director-control, этап 1, 29.11.2026): ссылка на одного, сверка «вошёл свой»
 * по событию chat_member, чужой по ссылке убран и ссылка отозвана, заявка одобряется только своему,
 * учётка владельца не трогается, увольнение отзывает неиспользованные ссылки.
 * Bot API подменён целиком на уровне telegramCall — сеть не нужна.
 */

const BOT_ID = 777_000_111;
const calls: { method: string; body: Record<string, unknown> }[] = [];
const members = new Map<string, string>(); // `${chatId}:${userId}` → status
let linkNo = 0;

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  getBotId: vi.fn(async () => BOT_ID),
  isTelegramEnabled: vi.fn(() => true),
  telegramCall: vi.fn(async (method: string, body: Record<string, unknown>) => {
    calls.push({ method, body });
    switch (method) {
      case "getChatMember": {
        if (Number(body.user_id) === BOT_ID) {
          return { status: "administrator", can_invite_users: true, can_restrict_members: true, can_delete_messages: true, can_pin_messages: true };
        }
        return { status: members.get(`${body.chat_id}:${body.user_id}`) ?? "left" };
      }
      case "createChatInviteLink":
        linkNo += 1;
        return { invite_link: `https://t.me/+test${randomInt(1e6, 9e6)}x${linkNo}`, member_limit: body.member_limit, expire_date: body.expire_date };
      default:
        return true;
    }
  }),
}));

const notices: { agentId: string; html: string }[] = [];
vi.mock("../src/telegram/staffNotice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/staffNotice.js")>()),
  sendStaffNotice: vi.fn(async (input: { agentId: string; html: string }) => {
    notices.push({ agentId: input.agentId, html: String(input.html) });
    return "sent" as const;
  }),
}));

const pushes: unknown[] = [];
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: vi.fn(async (...args: unknown[]) => {
    pushes.push(args);
  }),
}));

const { prisma } = await import("../src/db.js");
const invites = await import("../src/lib/telegramGroupInvites.js");
const { handleGroupMembershipUpdate } = await import("../src/telegram/groupMembershipUpdates.js");
const { isGroupChatId } = await import("../src/telegram/sentMessageLog.js");
const { revokeStaffAccess } = await import("../src/lib/staffAccessRevocation.js");
const tools = await import("../src/ai/assistant/tools/telegramGroupTools.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const phone = () => `+99295${randomInt(1_000_000, 9_999_999)}`;
const tgId = () => String(randomInt(100_000_000, 999_999_999));
const ACADEMY = `-100${randomInt(3_000_000_000, 3_999_999_999)}`;
const ids: string[] = [];
let prevNewcomer: string[] = [];
let directorId = "";

async function makeAgent(extra: Record<string, unknown> = {}) {
  const t = tgId();
  const a = await prisma.agent.create({ data: { fullName: `Сотрудник ${randomInt(1, 1e6)}`, phone: phone(), role: "AGENT", telegramUserId: t, telegramChatId: t, ...extra } });
  ids.push(a.id);
  return a;
}

beforeAll(async () => {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { newcomerGroupChatIds: true } });
  prevNewcomer = s?.newcomerGroupChatIds ?? [];
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", newcomerGroupChatIds: [ACADEMY] }, update: { newcomerGroupChatIds: [ACADEMY] } });
  const dir = await makeAgent({ role: "DIRECTOR" });
  directorId = dir.id;
});

afterAll(async () => {
  await prisma.settings.updateMany({ where: { id: "singleton" }, data: { newcomerGroupChatIds: prevNewcomer } });
  await prisma.telegramGroupInvite.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.staffAccessRevocation.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

beforeEach(() => {
  calls.length = 0;
  notices.length = 0;
  pushes.length = 0;
});

const joinEvent = (userId: string, link: string | null, chatId = ACADEMY) => ({
  update_id: randomInt(1, 1e9),
  chat_member: {
    chat: { id: Number(chatId), type: "supergroup" },
    old_chat_member: { status: "left", user: { id: Number(userId) } },
    new_chat_member: { status: "member", user: { id: Number(userId), first_name: "Гость" } },
    ...(link ? { invite_link: { invite_link: link } } : {}),
  },
});

describe("ссылка на одного", () => {
  it("member_limit=1 и срок; ждём именно его telegramUserId", async () => {
    const a = await makeAgent();
    const out = await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "manual" });
    expect(out.kind).toBe("issued");
    const create = calls.find((c) => c.method === "createChatInviteLink")!;
    expect(create.body.member_limit).toBe(1);
    expect(Number(create.body.expire_date)).toBeGreaterThan(Date.now() / 1000);
    const row = await prisma.telegramGroupInvite.findFirstOrThrow({ where: { agentId: a.id, status: "pending" } });
    expect(row.expectedUserId).toBe(a.telegramUserId);
  });

  it("без Telegram, отключённому и в незнакомую группу — отказ", async () => {
    const noTg = await makeAgent({ telegramUserId: null, telegramChatId: null });
    await expect(invites.issueGroupInvite({ agentId: noTg.id, chatId: ACADEMY, purpose: "manual" })).rejects.toMatchObject({ code: "NO_TELEGRAM" });
    const off = await makeAgent({ isActive: false });
    await expect(invites.issueGroupInvite({ agentId: off.id, chatId: ACADEMY, purpose: "manual" })).rejects.toMatchObject({ code: "INACTIVE" });
    const a = await makeAgent();
    await expect(invites.issueGroupInvite({ agentId: a.id, chatId: "-1009999999999", purpose: "manual" })).rejects.toMatchObject({ code: "UNKNOWN_CHAT" });
  });

  it("новая ссылка гасит прежнюю: живая одна", async () => {
    const a = await makeAgent();
    await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "manual" });
    await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "manual" });
    expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, status: "pending" } })).toBe(1);
    expect(calls.some((c) => c.method === "revokeChatInviteLink")).toBe(true);
  });
});

describe("кто вошёл по ссылке", () => {
  it("свой — приглашение исполнено, слушатель получил сигнал, никого не убираем", async () => {
    const a = await makeAgent();
    const out = await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "newcomer" });
    if (out.kind !== "issued") throw new Error("ожидали ссылку");
    const heard: string[] = [];
    const off = invites.onGroupInviteJoined(async (i) => { heard.push(i.agentId); });
    calls.length = 0;
    await handleGroupMembershipUpdate(joinEvent(a.telegramUserId!, out.invite.link) as never);
    off();
    expect((await prisma.telegramGroupInvite.findUniqueOrThrow({ where: { id: out.invite.id } })).status).toBe("joined");
    expect(heard).toEqual([a.id]);
    expect(calls.some((c) => c.method === "banChatMember")).toBe(false);
  });

  it("чужой — убран (ban+unban), ссылка отозвана, своему новая в личку, руководству сообщение", async () => {
    const a = await makeAgent();
    const out = await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "newcomer" });
    if (out.kind !== "issued") throw new Error("ожидали ссылку");
    const stranger = tgId();
    calls.length = 0;
    await handleGroupMembershipUpdate(joinEvent(stranger, out.invite.link) as never);
    expect((await prisma.telegramGroupInvite.findUniqueOrThrow({ where: { id: out.invite.id } })).status).toBe("intruder");
    const ban = calls.find((c) => c.method === "banChatMember")!;
    expect(String(ban.body.user_id)).toBe(stranger);
    expect(calls.some((c) => c.method === "unbanChatMember" && String(c.body.user_id) === stranger)).toBe(true);
    expect(calls.some((c) => c.method === "revokeChatInviteLink" && c.body.invite_link === out.invite.link)).toBe(true);
    expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, status: "pending" } })).toBe(1);
    expect(notices.some((n) => n.agentId === a.id)).toBe(true);
    // Дубль того же апдейта второй раз не разбирается.
    calls.length = 0;
    await handleGroupMembershipUpdate(joinEvent(stranger, out.invite.link) as never);
    expect(calls.some((c) => c.method === "banChatMember")).toBe(false);
  });

  it("коллегу, которому переслали ссылку, бот не выгоняет", async () => {
    const a = await makeAgent();
    const colleague = await makeAgent();
    const out = await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "manual" });
    if (out.kind !== "issued") throw new Error("ожидали ссылку");
    calls.length = 0;
    await handleGroupMembershipUpdate(joinEvent(colleague.telegramUserId!, out.invite.link) as never);
    expect(calls.some((c) => c.method === "banChatMember")).toBe(false);
  });

  it("заявку одобряет только тому, чьего входа ждёт", async () => {
    const a = await makeAgent();
    await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "manual" });
    const req = (userId: string) => ({ update_id: 1, chat_join_request: { chat: { id: Number(ACADEMY), type: "supergroup" }, from: { id: Number(userId) } } });
    calls.length = 0;
    await handleGroupMembershipUpdate(req(tgId()) as never);
    expect(calls.some((c) => c.method === "approveChatJoinRequest")).toBe(false);
    await handleGroupMembershipUpdate(req(a.telegramUserId!) as never);
    expect(calls.some((c) => c.method === "approveChatJoinRequest")).toBe(true);
  });
});

describe("увольнение и владелец", () => {
  it("увольнение отзывает неиспользованные ссылки", async () => {
    const a = await makeAgent();
    await invites.issueGroupInvite({ agentId: a.id, chatId: ACADEMY, purpose: "manual" });
    // Гашение не трогает включённую учётку (ревью В2): сначала отключение, как во всех дверях.
    await prisma.agent.update({ where: { id: a.id }, data: { isActive: false } });
    await revokeStaffAccess(a.id);
    expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, status: "pending" } })).toBe(0);
    expect(calls.some((c) => c.method === "deleteMyCommands")).toBe(true);
  });

  it("убрать из группы учётку владельца нельзя", async () => {
    const owner = await makeAgent({ role: "ADMIN", isOwner: true });
    const actor = { agentId: directorId, channel: "telegram" as const, telegramPrivate: true, can: () => true };
    await expect(tools.removeFromGroupExecutor.buildPreview({ agentId: owner.id }, {}, actor as never)).rejects.toMatchObject({ code: "PROTECTED_OWNER" });
  });

  it("админ не убирает из групп директора и того, кто раздаёт права (те же запреты, что в «Команде»)", async () => {
    const admin = await makeAgent({ role: "ADMIN" });
    const dir2 = await makeAgent({ role: "DIRECTOR" });
    // Право на «Команду» есть, а раздавать права — нет: как у обычного админа.
    const actor = { agentId: admin.id, channel: "telegram" as const, telegramPrivate: true, can: (p: string) => p === "agents.manage" };
    await expect(tools.removeFromGroupExecutor.buildPreview({ agentId: dir2.id }, {}, actor as never)).rejects.toMatchObject({ code: "FORBIDDEN", message: "Учётку директора может менять только директор" });
    await expect(tools.inviteToGroupExecutor.buildPreview({ agentId: dir2.id, group: "royal home" }, {}, actor as never)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("группа — только из известных; инструменты — только директору и админу в личке", async () => {
    await expect(tools.resolveKnownGroup("какая-то левая")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await tools.resolveKnownGroup("royal home")).chatId).toBe(ACADEMY);
    const base = { permissions: new Set(["agents.manage"]) };
    expect(tools.inviteToGroupTool.allowed({ ...base, role: "DIRECTOR", surface: "telegram-private" } as never)).toBe(true);
    expect(tools.inviteToGroupTool.allowed({ ...base, role: "DIRECTOR", surface: "telegram-group" } as never)).toBe(false);
    expect(tools.inviteToGroupTool.allowed({ ...base, role: "AGENT", surface: "telegram-private" } as never)).toBe(false);
  });

  it("номер группы распознаётся и строкой", () => {
    expect(isGroupChatId("-1001234567890")).toBe(true);
    expect(isGroupChatId(-42)).toBe(true);
    expect(isGroupChatId("12345")).toBe(false);
    expect(isGroupChatId("-abc")).toBe(false);
  });
});
