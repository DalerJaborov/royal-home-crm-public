import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

/**
 * «ОЗВУЧКА ГОТОВА» ТОМУ, КТО ПРОСИЛ (28.12.2026, агент Умед: «цена, озвучка, пост» — голос самоодобрился, а ему ни слова).
 *  A — самоодобренная версия: одно короткое сообщение, повтор крона второго не шлёт, отметка readyNoticeAt стоит;
 *  B — на картинке ролика старая цена (narrationClipRoute NONE / PICTURE_OLD_PRICE): строка про это и ОДНА кнопка «Перемонтаж»;
 *      при любой другой причине кнопки и строки нет;
 *  C — нажатие «Перемонтаж»: только автор, заводит карточку подтверждения send_to_remake (ничего не исполняется),
 *      второе нажатие второй карточки не даёт;
 *  D — рубильник readyNotice выключен — молчит; человек сам нажал «Одобрить» (releaseAskedAt) — не дублируем.
 * Telegram и пуши подменены, настоящих сообщений нет; маршрут ролика подменён (сам он проверяется в price-voice-26-12.test.ts).
 */
const tg = vi.hoisted(() => ({
  sendMessage: vi.fn(async (..._a: unknown[]) => ({ message_id: 1 })),
  sendMessageWithButtons: vi.fn(async (..._a: unknown[]) => ({ message_id: 2 })),
  answerCallbackQuery: vi.fn(async (..._a: unknown[]) => ({})),
  editMessageText: vi.fn(async (..._a: unknown[]) => undefined),
  sendBack: vi.fn(async (_p: string, _b: string, _r: string, _c: unknown, _rep: unknown, options?: { dryRun?: boolean }) =>
    options?.dryRun ? { ok: true as const, queued: false, message: "dry" } : { ok: true as const, queued: true, message: "Поставлено в очередь монтажёру." }),
  route: { current: { kind: "NONE", code: "NO_CLIP" } as { kind: string; code?: string } },
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendMessage: tg.sendMessage, sendMessageWithButtons: tg.sendMessageWithButtons, answerCallbackQuery: tg.answerCallbackQuery,
  editMessageText: tg.editMessageText, isTelegramEnabled: () => true,
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => 0), sendPushToAgents: vi.fn(async () => 0),
}));
vi.mock("../src/lib/narrationClipRoute.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/narrationClipRoute.js")>()),
  narrationClipRoute: vi.fn(async () => tg.route.current),
}));
// Настоящая отправка монтажёру не зовётся: сухая проверка проходит, запись не выполняется.
vi.mock("../src/lib/publishedVideoFix.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/publishedVideoFix.js")>()),
  sendBackToMontajer: tg.sendBack,
}));

const { prisma } = await import("../src/db.js");
await import("../src/ai/assistant/tools/index.js");
const { narrationFacts, narrationHash } = await import("../src/lib/propertyNarration.js");
const { runNarrationAutoFlow } = await import("../src/lib/narrationAutoFlow.js");
const { sendNarrationReadyNotice } = await import("../src/telegram/assistantNarration.js");
const { handleAssistantCallback } = await import("../src/telegram/assistantBot.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");

const runId = Date.now();
const tail = Number(String(runId).slice(-7));
let districtId = "", agentId = "", otherId = "";
const agentChat = 7_000_000_000 + tail;
const otherChat = 7_100_000_000 + tail;
const propertyIds: string[] = [];
let configBefore: unknown = null;
let assistantBefore = false;

async function seedProperty() {
  const p = await prisma.property.create({ data: { title: `Готова-${runId}-${propertyIds.length}`, type: "APARTMENT", rooms: 2, areaSqm: 58, floor: 3, totalFloors: 9, price: 450000, currency: "TJS",
    districtId, address: `Готовая ${runId}-${propertyIds.length}`, condition: "GOOD", status: "AVAILABLE", createdById: agentId, assignedAgentId: agentId, publishedChannels: ["FACEBOOK"] } as never });
  propertyIds.push(p.id);
  return p;
}
/** Версия, одобренная сама (approvedAt = approvalNotifiedAt) на имя agentId — как пишет autoApproveSameChoice. */
async function seedVersion(propertyId: string, extra: Record<string, unknown> = {}) {
  const p = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, include: { district: true } });
  const facts = narrationFacts(p);
  const at = new Date();
  return prisma.propertyNarrationVersion.create({ data: { propertyId, revision: 1, script: "Текст озвучки для проверки.", factsSnapshot: facts, factsHash: narrationHash(facts),
    voiceId: "voiceA", modelId: "eleven_v4", status: "READY", storageKey: `${propertyId}/${randomUUID()}.mp3`, createdById: agentId, requestKey: randomUUID(), source: "AUTO",
    approvedAt: at, approvedById: agentId, approvalNotifiedAt: at, ...extra } as never });
}
const flow = () => runNarrationAutoFlow({ noticeReady: sendNarrationReadyNotice });
const toAgent = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.filter((c) => c[0] === String(agentChat));
const noticeOf = async (id: string) => (await prisma.propertyNarrationVersion.findUniqueOrThrow({ where: { id }, select: { readyNoticeAt: true } })).readyNoticeAt;
async function setConfig(extra: Record<string, unknown>) {
  const value = { modelId: "eleven_v4", voices: [{ id: "voiceA", name: "А" }], autoGenerate: true, ...extra };
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", propertyNarrationConfig: value }, update: { propertyNarrationConfig: value } });
}
const click = (versionId: string, from: number) => handleAssistantCallback({ id: `cb-${randomUUID()}`, from: { id: from }, data: `nrm:${versionId}`,
  message: { message_id: 55, chat: { id: from, type: "private" }, text: "🎙 Озвучка объекта ОБ-1 готова." } } as never);

beforeAll(async () => {
  districtId = (await prisma.district.create({ data: { name: `Готова-${runId}` } })).id;
  agentId = await createTestAgent(`Умед-тест ${runId}`);
  otherId = await createTestAgent(`Другой-тест ${runId}`);
  await prisma.agent.update({ where: { id: agentId }, data: { telegramChatId: String(agentChat) } });
  await prisma.agent.update({ where: { id: otherId }, data: { telegramChatId: String(otherChat) } });
  const saved = await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {}, select: { propertyNarrationConfig: true, aiAssistantEnabled: true } });
  configBefore = saved.propertyNarrationConfig ?? null;
  assistantBefore = saved.aiAssistantEnabled;
  await prisma.settings.update({ where: { id: "singleton" }, data: { aiAssistantEnabled: true } });
});
beforeEach(async () => {
  vi.clearAllMocks();
  tg.route.current = { kind: "NONE", code: "NO_CLIP" };
  await setConfig({});
  await prisma.propertyNarrationVersion.updateMany({ where: { propertyId: { in: propertyIds }, readyNoticeAt: null }, data: { readyNoticeAt: new Date() } });
});
afterAll(async () => {
  await prisma.settings.update({ where: { id: "singleton" }, data: { propertyNarrationConfig: (configBefore ?? {}) as object, aiAssistantEnabled: assistantBefore } }).catch(() => {});
  await prisma.assistantAction.deleteMany({ where: { agentId: { in: [agentId, otherId] } } });
  await prisma.telegramCallbackSeen.deleteMany({ where: { id: { startsWith: "cb-" } } });
  await prisma.propertyNarrationVersion.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: [agentId, otherId] } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("A: одно сообщение «готова», повтор крона молчит", () => {
  it("самоодобренная версия: короткое сообщение без кнопок, второй обход ничего не шлёт, отметка стоит", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    expect((await flow()).readyNoticed).toBeGreaterThanOrEqual(1);
    const sent = toAgent(tg.sendMessage);
    expect(sent).toHaveLength(1);
    expect(String(sent[0]![1])).toMatch(/Озвучка объекта ОБ-\d+ готова\.$/);
    expect(toAgent(tg.sendMessageWithButtons)).toHaveLength(0);
    expect(await noticeOf(v.id)).not.toBeNull();
    await flow(); await flow();
    expect(toAgent(tg.sendMessage)).toHaveLength(1);
  });

  it("одобрено от имени просившего (approveAsId): сообщение уходит ему, а не владельцу объекта", async () => {
    const p = await seedProperty();
    const at = new Date();
    await seedVersion(p.id, { approveAsId: otherId, approvedById: otherId, approvalNotifiedAt: null, approvedAt: at });
    await flow();
    expect(tg.sendMessage.mock.calls.filter((c) => c[0] === String(otherChat))).toHaveLength(1);
    expect(toAgent(tg.sendMessage)).toHaveLength(0);
  });
});

describe("B: старая цена на картинке — строка и одна кнопка", () => {
  it("PICTURE_OLD_PRICE: пояснение и кнопка «Перемонтаж» с callback nrm:<версия>; обычного сообщения нет", async () => {
    tg.route.current = { kind: "NONE", code: "PICTURE_OLD_PRICE" };
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    await flow();
    const sent = toAgent(tg.sendMessageWithButtons);
    expect(sent).toHaveLength(1);
    expect(String(sent[0]![1])).toContain("готова");
    expect(String(sent[0]![1])).toContain("На картинке ролика старая цена");
    const buttons = sent[0]![2] as { text: string; callback_data: string }[][];
    expect(buttons.flat()).toHaveLength(1);
    expect(buttons[0]![0]!.callback_data).toBe(`nrm:${v.id}`);
    expect(buttons[0]![0]!.text).toContain("Перемонтаж");
    expect(toAgent(tg.sendMessage)).toHaveLength(0);
    await flow();
    expect(toAgent(tg.sendMessageWithButtons)).toHaveLength(1);
  });

  it("другая причина (ролик в монтаже, музыка выключена): ни строки, ни кнопки", async () => {
    tg.route.current = { kind: "NONE", code: "IN_MONTAGE" };
    const p = await seedProperty();
    await seedVersion(p.id);
    await flow();
    expect(toAgent(tg.sendMessageWithButtons)).toHaveLength(0);
    expect(String(toAgent(tg.sendMessage)[0]![1])).not.toContain("старая цена");
  });
});

describe("C: кнопка «Перемонтаж» заводит карточку подтверждения", () => {
  it("автор: карточка send_to_remake ждёт подтверждения (PENDING), монтажёру не ушло; второе нажатие карточку не дублирует", async () => {
    tg.route.current = { kind: "NONE", code: "PICTURE_OLD_PRICE" };
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    expect(await click(v.id, agentChat)).toBe(true);
    const rows = await prisma.assistantAction.findMany({ where: { agentId, tool: "send_to_remake" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("PENDING");
    expect(tg.sendBack.mock.calls.some((c) => !(c[5] as { dryRun?: boolean })?.dryRun)).toBe(false);
    // Под карточкой подтверждения — обычные кнопки «Подтвердить / Отмена» брокера.
    const card = tg.sendMessageWithButtons.mock.calls.find((c) => c[0] === String(agentChat) && JSON.stringify(c[2]).includes("as:ok:"));
    expect(card).toBeTruthy();
    await click(v.id, agentChat);
    expect(await prisma.assistantAction.count({ where: { agentId, tool: "send_to_remake" } })).toBe(1);
  });

  it("чужой агент: ничего не заводится; картинка уже с верной ценой: «уже не нужно»", async () => {
    tg.route.current = { kind: "NONE", code: "PICTURE_OLD_PRICE" };
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    await click(v.id, otherChat);
    expect(tg.answerCallbackQuery.mock.calls.some((c) => c[1] === "Это сообщение не вам")).toBe(true);
    expect(await prisma.assistantAction.count({ where: { agentId: { in: [agentId, otherId] }, tool: "send_to_remake", createdAt: { gte: new Date(Date.now() - 60_000) }, args: { path: ["ref"], equals: String(p.shortId) } } })).toBe(0);
    tg.route.current = { kind: "MUSIC", voiceless: true } as never;
    await click(v.id, agentChat);
    expect(await prisma.assistantAction.count({ where: { agentId, tool: "send_to_remake", args: { path: ["ref"], equals: String(p.shortId) } } })).toBe(0);
  });
});

describe("D: рубильник и человек, нажавший «Одобрить» сам", () => {
  it("readyNotice выключен: молчит и отметку не ставит; включили обратно — сообщение уходит", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    await setConfig({ readyNotice: false });
    await flow();
    expect(toAgent(tg.sendMessage)).toHaveLength(0);
    expect(await noticeOf(v.id)).toBeNull();
    await setConfig({ readyNotice: true });
    await flow();
    expect(toAgent(tg.sendMessage)).toHaveLength(1);
  });

  it("человек одобрил сам (releaseAskedAt, одобрение не самоодобрение): сообщения нет, отметка снимает строку с обхода", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, { approvalNotifiedAt: new Date(Date.now() - 3_600_000), releaseAskedAt: new Date() });
    await flow();
    expect(toAgent(tg.sendMessage)).toHaveLength(0);
    expect(toAgent(tg.sendMessageWithButtons)).toHaveLength(0);
    expect(await noticeOf(v.id)).not.toBeNull();
  });

  it("одобрено от имени просившего, но он сам нажал «Одобрить» (releaseAskedAt): второго сообщения нет", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, { approveAsId: agentId, approvedById: agentId, approvalNotifiedAt: null, releaseAskedAt: new Date() });
    await flow();
    expect(toAgent(tg.sendMessage)).toHaveLength(0);
    expect(await noticeOf(v.id)).not.toBeNull();
  });

  it("версия старше суток не будит сообщением", async () => {
    const p = await seedProperty();
    const old = new Date(Date.now() - 2 * 86_400_000);
    await seedVersion(p.id, { approvedAt: old, approvalNotifiedAt: old });
    await flow();
    expect(toAgent(tg.sendMessage)).toHaveLength(0);
  });
});
