import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * РЕВЬЮ РОЛЕЙ ШАБНАМ (28.11.2026): группа команды только заданная (не угадываем), одно напоминание директору,
 * поздравление ровно один раз (даже если запись номера сообщения упала), обещания по словам автора.
 */
const sent = vi.hoisted(() => ({ html: [] as string[], fail: false }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: async (_chat: string, html: string) => {
    if (sent.fail) throw new Error("telegram down");
    sent.html.push(html);
    return { message_id: 100 + sent.html.length };
  },
  sendPhotoBuffer: async (_chat: string, _img: Buffer, caption?: string) => {
    if (sent.fail) throw new Error("telegram down");
    sent.html.push(caption ?? "");
    return { message_id: 100 + sent.html.length };
  },
  sendStickerById: async () => ({}),
}));
const notices = vi.hoisted(() => [] as Array<{ agentId: string; dedupKey?: string }>);
vi.mock("../src/telegram/staffNotice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/staffNotice.js")>()),
  sendStaffNotice: async (input: { agentId: string; dedupKey?: string }) => {
    if (notices.some((n) => n.dedupKey && n.dedupKey === input.dedupKey)) return "duplicate";
    notices.push(input);
    return "sent";
  },
}));

const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { postToTeamGroup, resolveTeamGroupChatId } = await import("../src/lib/shabnamRoles/groupDoor.js");
const { runCelebrations } = await import("../src/lib/shabnamRoles/celebrate.js");
const { setTeamGroupTool } = await import("../src/ai/assistant/tools/teamGroupTool.js");
const { promiseDueAt, isDoneMessage } = await import("../src/lib/shabnamRoles/promises.js");

const runId = Date.now();
const chatId = `-100${String(runId).slice(-10)}`;
const otherGroup = `-100${String(runId + 7).slice(-10)}`;
let director = "";
let agent = "";
let savedGroup: string | null = null;
const agentIds: string[] = [];

const groupActor = (id: string, role: string) => ({
  id, role, surface: "telegram-group", groupChat: { chatId, registeredAt: Date.now() }, canViewAllClients: false, canViewPhone: false,
  canViewReports: false, canViewFinance: false, canViewAllDeals: false, canAssignClients: false, canEditForeignProperties: false,
  canModerate: false, canRequestChange: false,
}) as never;

beforeAll(async () => {
  director = await createTestAgent(`Директор ревью ${runId}`, "DIRECTOR");
  agent = await createTestAgent(`Агент ревью ${runId}`);
  agentIds.push(director, agent);
  // Подключённая группа есть, но группой команды не названа: угадывать её нельзя (ревью 28.11.2026).
  await prisma.assistantTelegramGroup.create({ data: { chatId: otherGroup, registeredByAgentId: director, createdAt: new Date("2000-01-01T00:00:00Z") } });
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamTeamGroupChatId: true } });
  savedGroup = s.shabnamTeamGroupChatId;
});

beforeEach(() => {
  sent.html.length = 0;
  sent.fail = false;
  notices.length = 0;
});

afterAll(async () => {
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: savedGroup } });
  await prisma.shabnamGroupPost.deleteMany({ where: { dedupKey: { startsWith: `review-${runId}` } } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId: otherGroup } });
  await deleteAgentsWithTraces(agentIds);
  await prisma.$disconnect();
});

describe("группа команды: только заданная", () => {
  it("не задана — в группу ничего, даже если подключённые группы есть", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: null } });
    expect(await prisma.assistantTelegramGroup.count({ where: { chatId: otherGroup } })).toBe(1);
    expect(await resolveTeamGroupChatId()).toBeNull();
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-none`, html: "Ура" })).toBe("no-group");
    expect(sent.html).toHaveLength(0);
  });

  it("агент задать не может, директор — словами в группе", async () => {
    const denied = (await setTeamGroupTool.run({}, { actor: groupActor(agent, "AGENT") })) as { error?: string };
    expect(denied.error).toBeTruthy();
    await setTeamGroupTool.run({}, { actor: groupActor(director, "DIRECTOR") });
    expect(await resolveTeamGroupChatId()).toBe(chatId);
  });

  it("поздравления без группы: одно напоминание директору, а не каждый тик", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: null } });
    await prisma.agent.update({ where: { id: director }, data: { telegramChatId: `7${String(runId).slice(-9)}` } });
    // Повод — день рождения агента (год 1904 = «год не указан»), 10:00 по Душанбе.
    await prisma.agent.update({ where: { id: agent }, data: { birthDate: new Date("1904-11-29T00:00:00Z") } });
    const tenAm = new Date("2026-11-29T05:00:00Z");
    await runCelebrations(tenAm, () => 0.9);
    await runCelebrations(tenAm, () => 0.9);
    const mine = notices.filter((n) => n.agentId === director);
    expect(mine).toHaveLength(1);
    expect(sent.html).toHaveLength(0);
  });
});

describe("однократность поздравления", () => {
  it("повтор того же повода не шлётся; сбой отправки отдаёт повод обратно", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId } });
    sent.fail = true;
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-a`, html: "Сделка" })).toBe("failed");
    sent.fail = false;
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-a`, html: "Сделка" })).toBe("sent");
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-a`, html: "Сделка" })).toBe("duplicate");
    expect(sent.html).toHaveLength(1);
  });

  it("телефон в тексте группы не проходит", async () => {
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-p`, html: "Звоните 93 123 45 67" })).toBe("blocked");
  });

  it("ревью 5: телефон только в голосе (текст чистый) — тоже не проходит", async () => {
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-v`, html: "Сделка", voiceText: "звоните 93 000 12 34" })).toBe("blocked");
    expect(await postToTeamGroup({ kind: "deal", dedupKey: `review-${runId}-w`, html: "Сделка", voiceText: "девять три пять пять пять один два три четыре" })).toBe("blocked");
  });
});

describe("обещания: слова автора, а не чужие", () => {
  const at = new Date("2026-11-28T05:00:00Z");
  it("третье лицо — не обещание; «через 2 ч скину» — обещание на 2 часа", () => {
    expect(promiseDueAt("скоро покажут", at)).toBeNull();
    expect(promiseDueAt("напишут завтра", at)).toBeNull();
    expect(promiseDueAt("через 2 ч скину", at)?.toISOString()).toBe("2026-11-28T07:00:00.000Z");
  });
  it("вопрос «отправили?» не закрывает; «отправила» и файл без подписи закрывают", () => {
    expect(isDoneMessage({ text: "отправили?" })).toBe(false);
    expect(isDoneMessage({ text: "отправила, смотрите" })).toBe(true);
    expect(isDoneMessage({ document: { file_id: "x" } as never })).toBe(true);
    expect(isDoneMessage({ text: "завтра отправлю" })).toBe(false);
  });
});
