import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomInt } from "node:crypto";

/**
 * ЦЕПОЧКА НОВИЧКА И УКОРОТИТЕЛЬ (director-control, этап 2, 29.11.2026): СМС с одной короткой ссылкой, без дублей;
 * код в ссылке — свой; шаги по порядку из Настроек; добивание — одно СМС; укоротитель не открывает чужие адреса;
 * учётка владельца не затрагивается. Telegram подменён на уровне telegramCall/sendHtmlMessage.
 */

const BOT = "RoyalTestBot";
const BOT_ID = 555_000_222;
const calls: { method: string; body: Record<string, unknown> }[] = [];
const dms: { chatId: string; html: string }[] = [];
const members = new Map<string, string>();
let linkNo = 0;

process.env.CRM_PUBLIC_URL = "https://crm.test.tj";
// Короткие ссылки — на официальном сайте, не на CRM (владелец 29.11.2026).
process.env.SMS_SHORT_LINK_BASE = "https://site.test.tj";

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  getBotId: vi.fn(async () => BOT_ID),
  getBotUsername: vi.fn(async () => BOT),
  isTelegramEnabled: vi.fn(() => true),
  removeKeyboard: vi.fn(async () => undefined),
  sendHtmlMessage: vi.fn(async (chatId: string, html: string) => {
    dms.push({ chatId, html });
    return { message_id: randomInt(1, 1e6) };
  }),
  telegramCall: vi.fn(async (method: string, body: Record<string, unknown>) => {
    calls.push({ method, body });
    if (method === "getChatMember") {
      if (Number(body.user_id) === BOT_ID) return { status: "administrator", can_invite_users: true, can_restrict_members: true };
      return { status: members.get(`${body.chat_id}:${body.user_id}`) ?? "left" };
    }
    if (method === "createChatInviteLink") {
      linkNo += 1;
      return { invite_link: `https://t.me/+nc${randomInt(1e6, 9e6)}x${linkNo}` };
    }
    return true;
  }),
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: vi.fn(async () => undefined),
  sendPushToAgent: vi.fn(async () => undefined),
}));

const { prisma } = await import("../src/db.js");
const { encryptSecret } = await import("../src/crypto.js");
const chain = await import("../src/lib/newcomerChain.js");
const short = await import("../src/lib/shortLinks.js");
const { handleGroupMembershipUpdate } = await import("../src/telegram/groupMembershipUpdates.js");
const { linkAgentByCode } = await import("../src/lib/telegramAgentLink.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const phone = () => `+99293${randomInt(1_000_000, 9_999_999)}`;
const tgId = () => String(randomInt(100_000_000, 999_999_999));
const ACADEMY = `-100${randomInt(4_000_000_000, 4_499_999_999)}`;
const ROYAL = `-100${randomInt(4_500_000_000, 4_999_999_999)}`;
const ids: string[] = [];
let prev: Record<string, unknown> | null = null;

async function makeAgent(extra: Record<string, unknown> = {}) {
  const a = await prisma.agent.create({ data: { fullName: `Новичок ${randomInt(1, 1e6)}`, phone: phone(), role: "AGENT", ...extra } });
  ids.push(a.id);
  return a;
}

beforeAll(async () => {
  prev = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { newcomerGroupChatIds: true, smsProvider: true, smsApiToken: true, smsSender: true, welcomeChainEnabled: true, smsShortLinksEnabled: true } });
  const data = { newcomerGroupChatIds: [ACADEMY, ROYAL], smsProvider: "payom", smsApiToken: encryptSecret("synthetic-token"), smsSender: "TEST", welcomeChainEnabled: true, smsShortLinksEnabled: true };
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
});

afterAll(async () => {
  if (prev) await prisma.settings.update({ where: { id: "singleton" }, data: prev as never });
  await prisma.newcomerOnboarding.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.telegramGroupInvite.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.shortLink.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.smsMessage.deleteMany({ where: { agentId: { in: ids } } });
  await deleteAgentsWithTraces(ids);
});

beforeEach(() => {
  calls.length = 0;
  dms.length = 0;
});

const joinEvent = (chatId: string, userId: string, link: string) => ({
  update_id: randomInt(1, 1e9),
  chat_member: {
    chat: { id: Number(chatId), type: "supergroup" },
    old_chat_member: { status: "left", user: { id: Number(userId) } },
    new_chat_member: { status: "member", user: { id: Number(userId) } },
    invite_link: { invite_link: link },
  },
});

describe("укоротитель: только наши цели", () => {
  it("чужие адреса, http, подделка домена и чужой бот — отказ", async () => {
    for (const bad of ["https://evil.com/x", "http://royalhome.tj/a", "https://royalhome.tj.evil.com/a", "https://t.me/OtherBot?start=1", "https://t.me/+notours123", "javascript:alert(1)", "https://user@royalhome.tj/"]) {
      expect(await short.isAllowedShortTarget(bad), bad).toBe(false);
    }
    await expect(short.createShortLink({ target: "https://evil.com/x", purpose: "manual" })).rejects.toThrow();
  });

  it("наш бот и сайт — да; переход считает клики; истёкшая — 410-случай", async () => {
    expect(await short.isAllowedShortTarget(`https://t.me/${BOT}?start=abc`)).toBe(true);
    const link = await short.createShortLink({ target: "https://royalhome.tj/listing/1", purpose: "manual" });
    expect(link!.url).toMatch(/^https:\/\/site\.test\.tj\/s\/[A-Za-z0-9]{7}$/);
    expect(await short.resolveShortLink(link!.code)).toEqual({ kind: "ok", target: "https://royalhome.tj/listing/1" });
    expect((await prisma.shortLink.findUniqueOrThrow({ where: { code: link!.code } })).clicks).toBe(1);
    const old = await short.createShortLink({ target: "https://royalhome.tj/listing/2", purpose: "manual", ttlMs: 1000, now: new Date(Date.now() - 60_000) });
    expect((await short.resolveShortLink(old!.code)).kind).toBe("expired");
    expect((await short.resolveShortLink("../etc")).kind).toBe("not_found");
    await prisma.shortLink.deleteMany({ where: { code: { in: [link!.code, old!.code] } } });
  });

  it("строку с чужой целью в базе переход не отдаёт", async () => {
    await prisma.shortLink.create({ data: { code: "zzzzzzz", target: "https://evil.com", purpose: "manual", expiresAt: new Date(Date.now() + 60_000) } });
    expect((await short.resolveShortLink("zzzzzzz")).kind).toBe("not_found");
    await prisma.shortLink.delete({ where: { code: "zzzzzzz" } });
  });

  it("публичный ответ для сайта: наша цель — {url}, чужая и неизвестная — 404; на CRM-домене ссылок не выдаём", async () => {
    const { default: request } = await import("supertest");
    const { app } = await import("../src/app.js");
    const link = await short.createShortLink({ target: "https://royalhome.tj/listing/7", purpose: "manual" });
    expect(link!.url.startsWith("https://site.test.tj/s/")).toBe(true);
    const ok = await request(app).get(`/api/v1/public/s/${link!.code}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ url: "https://royalhome.tj/listing/7" });
    expect((await request(app).get("/api/v1/public/s/zzzzzzz")).status).toBe(404);
    await prisma.shortLink.delete({ where: { code: link!.code } });
  }, 180_000); // первый импорт всего приложения на слабой машине — дольше 20 с

  it("рубильник коротких ссылок по умолчанию ВЫКЛ; выключен — новичку полная ссылка на бота", async () => {
    const { isAutomationSwitchOn } = await import("@royal-home/shared");
    expect(isAutomationSwitchOn(null, "smsShortLinksEnabled")).toBe(false);
    await prisma.settings.update({ where: { id: "singleton" }, data: { smsShortLinksEnabled: false } });
    const a = await makeAgent();
    await chain.startNewcomerChain(a.id);
    const sms = await prisma.smsMessage.findFirstOrThrow({ where: { agentId: a.id, purpose: "STAFF_WELCOME" } });
    expect(sms.text).toContain(`https://t.me/${BOT}?start=`);
    expect(sms.text).not.toContain("/s/");
    await prisma.settings.update({ where: { id: "singleton" }, data: { smsShortLinksEnabled: true } });
  });

  it("в СМС отчёта владельцу (/o/токен) ссылку не укорачиваем", async () => {
    const text = "Отчёт: https://crm.test.tj/o/secret-token-123";
    expect(await short.shortenLinksInSmsText(text)).toBe(text);
  });
});

describe("цепочка новичка", () => {
  it("СМС одно, ссылка на бота со СВОИМ кодом не укорачивается, в журнале кода нет", async () => {
    const a = await makeAgent();
    expect(await chain.startNewcomerChain(a.id)).toBe("sms_sent");
    expect(await chain.startNewcomerChain(a.id)).toBe("exists");
    const sms = await prisma.smsMessage.findMany({ where: { agentId: a.id, purpose: "STAFF_WELCOME" } });
    expect(sms).toHaveLength(1);
    const agent = await prisma.agent.findUniqueOrThrow({ where: { id: a.id }, select: { telegramLinkCode: true, telegramLinkCodeExpiresAt: true } });
    // Журнал СМС — без живого кода привязки (ревью М8), ссылка не короткая.
    expect(sms[0]!.text).toContain(`https://t.me/${BOT}?start=…`);
    expect(sms[0]!.text).not.toContain(agent.telegramLinkCode!);
    expect(sms[0]!.text).not.toContain("/s/");
    expect(sms[0]!.text).not.toContain("—");
    // Отправленный текст: та же ссылка с кодом; одна часть СМС (24.12.2026).
    const sent = chain.newcomerSmsText(`https://t.me/${BOT}?start=${agent.telegramLinkCode}`);
    expect(sent.length).toBeLessThanOrEqual(chain.SMS_ONE_PART_UCS2);
    expect(sent).toContain(`https://t.me/${BOT}?start=${agent.telegramLinkCode}`);
    expect((await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } })).shortUrl).toBe(`https://t.me/${BOT}?start=${agent.telegramLinkCode}`);
    expect(agent.telegramLinkCodeExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    // Общая дверь СМС тоже не укорачивает ссылку с кодом привязки.
    const withCode = `Ссылка: https://t.me/${BOT}?start=abcdefghijklmnop`;
    expect(await short.shortenLinksInSmsText(withCode)).toBe(withCode);
  });

  it("владельцу и при выключенном рубильнике — ничего", async () => {
    const owner = await makeAgent({ role: "ADMIN", isOwner: true });
    expect(await chain.startNewcomerChain(owner.id)).toBe("not_eligible");
    await prisma.settings.update({ where: { id: "singleton" }, data: { welcomeChainEnabled: false } });
    const b = await makeAgent();
    expect(await chain.startNewcomerChain(b.id)).toBe("disabled");
    await prisma.settings.update({ where: { id: "singleton" }, data: { welcomeChainEnabled: true } });
  });

  it("по порядку: /start → Академия → Royal Home → всё готово", async () => {
    const a = await makeAgent();
    await chain.startNewcomerChain(a.id);
    const code = (await prisma.agent.findUniqueOrThrow({ where: { id: a.id } })).telegramLinkCode!;
    const tg = tgId();
    expect(await linkAgentByCode(tg, code, tg)).toBe("linked");
    // Привязка зовёт цепочку в фоне — ждём ссылку в Академию.
    await vi.waitFor(async () => {
      expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, chatId: ACADEMY, status: "pending" } })).toBe(1);
    });
    const academy = await prisma.telegramGroupInvite.findFirstOrThrow({ where: { agentId: a.id, chatId: ACADEMY, status: "pending" } });
    expect(dms.some((d) => d.chatId === tg && d.html.includes(academy.inviteLink))).toBe(true);
    // В группу Royal Home ссылки ещё нет: шаги строго по очереди.
    expect(await prisma.telegramGroupInvite.count({ where: { agentId: a.id, chatId: ROYAL } })).toBe(0);

    await handleGroupMembershipUpdate(joinEvent(ACADEMY, tg, academy.inviteLink) as never);
    const royal = await prisma.telegramGroupInvite.findFirstOrThrow({ where: { agentId: a.id, chatId: ROYAL, status: "pending" } });
    expect(dms.some((d) => d.html.includes("Готово") && d.html.includes(royal.inviteLink))).toBe(true);

    await handleGroupMembershipUpdate(joinEvent(ROYAL, tg, royal.inviteLink) as never);
    const row = await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } });
    expect(row.status).toBe("done");
    expect(dms.some((d) => d.html.includes("Всё готово"))).toBe(true);
  });

  it("чужой по ссылке новичка убран, своему — новая ссылка в ту же группу", async () => {
    const tg = tgId();
    const a = await makeAgent({ telegramChatId: tg, telegramUserId: tg });
    await chain.startNewcomerChain(a.id);
    const academy = await prisma.telegramGroupInvite.findFirstOrThrow({ where: { agentId: a.id, chatId: ACADEMY, status: "pending" } });
    calls.length = 0;
    await handleGroupMembershipUpdate(joinEvent(ACADEMY, tgId(), academy.inviteLink) as never);
    expect(calls.some((c) => c.method === "banChatMember")).toBe(true);
    expect(calls.some((c) => c.method === "revokeChatInviteLink" && c.body.invite_link === academy.inviteLink)).toBe(true);
    const fresh = await prisma.telegramGroupInvite.findFirstOrThrow({ where: { agentId: a.id, chatId: ACADEMY, status: "pending" } });
    expect(fresh.inviteLink).not.toBe(academy.inviteLink);
    expect((await prisma.newcomerOnboarding.findUniqueOrThrow({ where: { agentId: a.id } })).groupIndex).toBe(0);
  });

  it("добивание: одно повторное СМС через сутки, дальше тишина", async () => {
    const a = await makeAgent();
    await chain.startNewcomerChain(a.id);
    await prisma.newcomerOnboarding.update({ where: { agentId: a.id }, data: { smsSentAt: new Date(Date.now() - 25 * 3600_000) } });
    await chain.nudgeNewcomers();
    await chain.nudgeNewcomers();
    expect(await prisma.smsMessage.count({ where: { agentId: a.id, purpose: "STAFF_WELCOME" } })).toBe(2);
    await prisma.newcomerOnboarding.update({ where: { agentId: a.id }, data: { smsSentAt: new Date(Date.now() - 50 * 3600_000) } });
    await chain.nudgeNewcomers();
    expect(await prisma.smsMessage.count({ where: { agentId: a.id, purpose: "STAFF_WELCOME" } })).toBe(2);
  });

  it("«кто не подключился» видит застрявших", async () => {
    const rows = await chain.listNewcomers({ take: 100 });
    expect(rows.some((r) => r.step === "не открыл ссылку из СМС")).toBe(true);
  });
});
