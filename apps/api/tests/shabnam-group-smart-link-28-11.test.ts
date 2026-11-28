import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЭТАП 3: ШАБНАМ САМА ПОДКЛЮЧАЕТ ЛЮДЕЙ (владелец 28.11.2026, рубильник shabnamGroupSmartLinkEnabled).
 * Настоящая база: личная кнопка «Подключиться», одноразовый код только этого Telegram id, чужое нажатие и чужой
 * переход — отказ, удаление подсказки после привязки и через 10 минут. telegram/assistantGroupLink.ts.
 */
const tg = vi.hoisted(() => ({
  buttons: [] as unknown[][], answers: [] as unknown[][], urls: [] as unknown[][], deleted: [] as unknown[][], texts: [] as unknown[][],
  contact: [] as unknown[][], nextMessageId: 500,
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  getBotUsername: async () => "royal_test_bot",
  sendMessageWithButtons: async (...args: unknown[]) => { tg.buttons.push(args); return { message_id: ++tg.nextMessageId }; },
  answerCallbackQuery: async (...args: unknown[]) => { tg.answers.push(args); return true; },
  answerCallbackQueryWithUrl: async (...args: unknown[]) => { tg.urls.push(args); return true; },
  deleteBotMessage: async (...args: unknown[]) => { tg.deleted.push(args); return true; },
  sendMessage: async (...args: unknown[]) => { tg.texts.push(args); return { message_id: 1 }; },
  requestContact: async (...args: unknown[]) => { tg.contact.push(args); return {}; },
  removeKeyboard: async (...args: unknown[]) => { tg.texts.push(args); return {}; },
}));
vi.mock("../src/ai/assistant.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant.js")>()),
  isAiAssistantEnabled: async () => true,
}));
const switchesOff = vi.hoisted(() => new Set<string>());
vi.mock("../src/lib/automationSwitches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/automationSwitches.js")>();
  return { ...actual, automationSwitchOn: async (...a: Parameters<typeof actual.automationSwitchOn>) =>
    (a[0] === "telegramPhoneLinkEnabled" ? !switchesOff.has(a[0]) : switchesOff.has(a[0]) ? false : actual.automationSwitchOn(...a)) };
});

const { prisma } = await import("../src/db.js");
const { offerTelegramLinkToNewcomer } = await import("../src/telegram/assistantGroupNewcomer.js");
const link = await import("../src/telegram/assistantGroupLink.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const runId = String(Date.now()).slice(-9);
const chatId = `-100${runId}`;
const agentIds: string[] = [];
const telegramIds: string[] = [];
let seq = 0;
const newTelegramId = () => { const id = `78${runId}${++seq}`; telegramIds.push(id); return id; };
const groupMsg = (fromId: string, text: string) => ({
  chat: { id: Number(chatId), type: "supergroup" as const }, from: { id: Number(fromId), is_bot: false, first_name: "Тимур" }, message_id: 10 + seq, text,
}) as never;
const press = (fromId: string, targetId: string) => ({
  id: `cb-${fromId}-${++seq}`, data: link.groupLinkCallbackData(targetId), from: { id: Number(fromId) },
  message: { chat: { id: Number(chatId), type: "supergroup" }, message_id: 501, text: "Тимур, нажмите «Подключиться»" },
});
const startMsg = (fromId: string, payload: string) => ({
  chat: { id: Number(fromId), type: "private" as const }, from: { id: Number(fromId), is_bot: false }, message_id: 1, text: `/start ${payload}`,
}) as never;

beforeAll(async () => {
  const directorId = await createTestAgent(`Директор подключения ${runId}`, "DIRECTOR");
  agentIds.push(directorId);
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: directorId } });
});

beforeEach(async () => {
  for (const list of [tg.buttons, tg.answers, tg.urls, tg.deleted, tg.texts, tg.contact]) list.length = 0;
  switchesOff.clear();
  await prisma.assistantGroupPerson.deleteMany({ where: { chatId } });
});

afterAll(async () => {
  await prisma.assistantTelegramLinkOffer.deleteMany({ where: { telegramUserId: { in: telegramIds } } });
  await prisma.assistantGroupPerson.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await deleteAgentsWithTraces(agentIds);
  await prisma.$disconnect();
});

describe("подсказка в группе", () => {
  it("кнопка «Подключиться» только этому человеку, без ссылки; подсказку запомнили на удаление через 10 минут", async () => {
    const id = newTelegramId();
    expect(await offerTelegramLinkToNewcomer(groupMsg(id, "Шабнам, здравствуйте, помогите найти объект"), "addressed")).toBe(true);
    const [, text, buttons] = tg.buttons[0] as [string, string, { text: string; url?: string; callback_data?: string }[][]];
    expect(text).toContain("Подключиться");
    expect(text).not.toMatch(/t\.me|https?:/u);
    expect(buttons[0][0]).toEqual({ text: "Подключиться", callback_data: `gl:${id}` });
    const row = await prisma.assistantGroupPerson.findUnique({ where: { chatId_telegramUserId: { chatId, telegramUserId: id } } });
    expect(row?.hintMessageId).toBe(tg.nextMessageId);
    expect(row!.hintDeleteAt!.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
  });

  it("рубильник ВЫКЛ — прежняя общая кнопка ?start=staff", async () => {
    switchesOff.add("shabnamGroupSmartLinkEnabled");
    const id = newTelegramId();
    await offerTelegramLinkToNewcomer(groupMsg(id, "Шабнам, салом"), "addressed");
    const [, , buttons] = tg.buttons[0] as [string, string, { url?: string }[][]];
    expect(buttons[0][0].url).toBe("https://t.me/royal_test_bot?start=staff");
  });
});

describe("нажатие и личка", () => {
  it("чужое нажатие — отказ, кода нет", async () => {
    const owner = newTelegramId();
    const stranger = newTelegramId();
    expect(await link.handleGroupLinkCallback(press(stranger, owner) as never)).toBe(true);
    expect(tg.urls).toHaveLength(0);
    expect(String(tg.answers[0]?.[1])).toMatch(/другого коллеги/u);
    expect(await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: owner } })).toBeNull();
  });

  it("своё нажатие — личный код на 15 минут и ссылка в личку только нажавшему", async () => {
    const id = newTelegramId();
    await link.handleGroupLinkCallback(press(id, id) as never);
    const offer = await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } });
    expect(offer?.groupCode).toMatch(/^[A-Za-z0-9_-]{16}$/u);
    expect(tg.urls[0]?.[1]).toBe(`https://t.me/royal_test_bot?start=g_${offer!.groupCode}`);
    expect(offer!.groupCodeExpiresAt!.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
  });

  it("ссылку открыл другой человек — отказ, код остаётся владельцу", async () => {
    const id = newTelegramId();
    const other = newTelegramId();
    await link.handleGroupLinkCallback(press(id, id) as never);
    const code = (await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } }))!.groupCode!;
    expect(await link.startGroupLink(startMsg(other, `g_${code}`), `g_${code}`)).toBe(true);
    expect(JSON.stringify(tg.texts)).toContain("для другого человека");
    expect(tg.contact).toHaveLength(0);
    expect((await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } }))!.groupCode).toBe(code);
  });

  it("свой переход — код гаснет, дальше прежний путь по номеру (просит контакт); второй раз — «устарела»", async () => {
    const id = newTelegramId();
    await link.handleGroupLinkCallback(press(id, id) as never);
    const code = (await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } }))!.groupCode!;
    expect(await link.startGroupLink(startMsg(id, `g_${code}`), `g_${code}`)).toBe(true);
    expect(tg.contact).toHaveLength(1);
    const offer = await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } });
    expect(offer?.groupCode).toBeNull();
    expect(offer?.contactRequestedAt).not.toBeNull();
    tg.texts.length = 0;
    expect(await link.startGroupLink(startMsg(id, `g_${code}`), `g_${code}`)).toBe(true);
    expect(JSON.stringify(tg.texts)).toContain("устарела");
    expect(tg.contact).toHaveLength(1);
  });

  it("истёкший код — «устарела», контакт не просим", async () => {
    const id = newTelegramId();
    await link.handleGroupLinkCallback(press(id, id) as never);
    await prisma.assistantTelegramLinkOffer.update({ where: { telegramUserId: id }, data: { groupCodeExpiresAt: new Date(Date.now() - 1000) } });
    const code = (await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } }))!.groupCode!;
    await link.startGroupLink(startMsg(id, `g_${code}`), `g_${code}`);
    expect(JSON.stringify(tg.texts)).toContain("устарела");
    expect(tg.contact).toHaveLength(0);
  });
});

describe("удаление подсказки", () => {
  it("через 10 минут — удаляется один раз", async () => {
    const id = newTelegramId();
    await prisma.assistantGroupPerson.create({ data: { chatId, telegramUserId: id, hintMessageId: 777, hintDeleteAt: new Date(Date.now() - 1000) } });
    await link.sweepLinkHints();
    expect(tg.deleted).toEqual([[chatId, 777]]);
    await link.sweepLinkHints();
    expect(tg.deleted).toHaveLength(1);
  });

  it("после привязки — удаляется сразу; пока не привязан — висит до срока", async () => {
    const id = newTelegramId();
    await prisma.assistantGroupPerson.create({ data: { chatId, telegramUserId: id, hintMessageId: 778, hintDeleteAt: new Date(Date.now() + 600_000) } });
    await link.deleteLinkHintsIfLinked(id);
    expect(tg.deleted).toHaveLength(0);
    const agentId = await createTestAgent(`Новичок ${runId}`, "AGENT");
    agentIds.push(agentId);
    await prisma.agent.update({ where: { id: agentId }, data: { telegramUserId: id } });
    await link.deleteLinkHintsIfLinked(id);
    expect(tg.deleted).toEqual([[chatId, 778]]);
  });

  it("старше 47 часов — не удаляем (Telegram не даст), только снимаем отметку", async () => {
    const id = newTelegramId();
    await prisma.assistantGroupPerson.create({ data: { chatId, telegramUserId: id, hintMessageId: 779, hintDeleteAt: new Date(Date.now() - 48 * 3_600_000) } });
    await link.sweepLinkHints();
    expect(tg.deleted).toHaveLength(0);
    const row = await prisma.assistantGroupPerson.findUnique({ where: { chatId_telegramUserId: { chatId, telegramUserId: id } } });
    expect(row?.hintMessageId).toBeNull();
  });
});

describe("повтор и устаревшая ссылка (ревью 28.11.2026)", () => {
  it("повторное нажатие отдаёт тот же действующий код", async () => {
    const id = newTelegramId();
    await link.handleGroupLinkCallback(press(id, id) as never);
    await link.handleGroupLinkCallback(press(id, id) as never);
    expect(tg.urls).toHaveLength(2);
    expect(tg.urls[0]?.[1]).toBe(tg.urls[1]?.[1]);
  });

  it("ссылка устарела, кнопки в группе уже нет — «напишите в группе „Шабнам, подключи меня“»", async () => {
    const id = newTelegramId();
    await link.handleGroupLinkCallback(press(id, id) as never);
    await prisma.assistantTelegramLinkOffer.update({ where: { telegramUserId: id }, data: { groupCodeExpiresAt: new Date(Date.now() - 1000) } });
    const code = (await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } }))!.groupCode!;
    await link.startGroupLink(startMsg(id, `g_${code}`), `g_${code}`);
    expect(JSON.stringify(tg.texts)).toContain("Шабнам, подключи меня");
  });

  it("ссылка устарела, кнопка ещё висит — «нажмите ещё раз»", async () => {
    const id = newTelegramId();
    await prisma.assistantGroupPerson.create({ data: { chatId, telegramUserId: id, hintMessageId: 780, hintDeleteAt: new Date(Date.now() + 600_000) } });
    await link.handleGroupLinkCallback(press(id, id) as never);
    await prisma.assistantTelegramLinkOffer.update({ where: { telegramUserId: id }, data: { groupCodeExpiresAt: new Date(Date.now() - 1000) } });
    const code = (await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: id } }))!.groupCode!;
    await link.startGroupLink(startMsg(id, `g_${code}`), `g_${code}`);
    expect(JSON.stringify(tg.texts)).toContain("Нажмите «Подключиться» в группе ещё раз");
  });
});
