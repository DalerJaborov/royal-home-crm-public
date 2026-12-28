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
  sendHtmlMessage: vi.fn(async (..._a: unknown[]) => ({ message_id: 4 })),
  sendMessageWithButtons: vi.fn(async (..._a: unknown[]) => ({ message_id: 2 })),
  answerCallbackQuery: vi.fn(async (..._a: unknown[]) => ({})),
  editMessageText: vi.fn(async (..._a: unknown[]) => undefined),
  sendBack: vi.fn(async (_p: string, _b: string, _r: string, _c: unknown, _rep: unknown, options?: { dryRun?: boolean }) =>
    options?.dryRun ? { ok: true as const, queued: false, message: "dry" } : { ok: true as const, queued: true, message: "Поставлено в очередь монтажёру." }),
  route: { current: { kind: "NONE", code: "NO_CLIP" } as { kind: string; code?: string } },
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendMessage: tg.sendMessage, sendHtmlMessage: tg.sendHtmlMessage, sendMessageWithButtons: tg.sendMessageWithButtons, answerCallbackQuery: tg.answerCallbackQuery,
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
const modeBefore = process.env.CRM_NARRATION_EXECUTION_MODE;

async function seedProperty() {
  const p = await prisma.property.create({ data: { title: `Готова-${runId}-${propertyIds.length}`, type: "APARTMENT", rooms: 2, areaSqm: 58, floor: 3, totalFloors: 9, price: 450000, currency: "TJS",
    districtId, address: `Готовая ${runId}-${propertyIds.length}`, condition: "GOOD", status: "AVAILABLE", createdById: agentId, assignedAgentId: agentId, publishedChannels: ["FACEBOOK"] } as never });
  propertyIds.push(p.id);
  return p;
}
/** Версия, одобренная от имени agentId (approveAsId, как при смене цены через Шабнам): он и есть тот, кто просил. */
async function seedVersion(propertyId: string, extra: Record<string, unknown> = {}) {
  const p = await prisma.property.findUniqueOrThrow({ where: { id: propertyId }, include: { district: true } });
  const facts = narrationFacts(p);
  const at = new Date();
  return prisma.propertyNarrationVersion.create({ data: { propertyId, revision: 1, script: "Текст озвучки для проверки.", factsSnapshot: facts, factsHash: narrationHash(facts),
    voiceId: "voiceA", modelId: "eleven_v4", status: "READY", storageKey: `${propertyId}/${randomUUID()}.mp3`, createdById: agentId, requestKey: randomUUID(), source: "AUTO",
    approvedAt: at, approvedById: agentId, approveAsId: agentId, ...extra } as never });
}
const flow = () => runNarrationAutoFlow({ noticeReady: sendNarrationReadyNotice });
const toAgent = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.filter((c) => c[0] === String(agentChat));
/** Сообщения «готова» этому чату (единая дверь шлёт HTML): текст и ряды кнопок. */
const htmlTo = (chat: number) => tg.sendHtmlMessage.mock.calls.filter((c) => c[0] === String(chat)).map((c) => ({ text: String(c[1]), rows: ((c[3] ?? []) as { text: string; callback_data: string }[][]) }));
const remakeButtons = (m: { rows: { callback_data: string }[][] }) => m.rows.flat().filter((b) => b.callback_data.startsWith("nrm:"));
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
  // Озвучка в тесте никуда не отправляется и ElevenLabs не трогает.
  process.env.CRM_NARRATION_EXECUTION_MODE = "PREVIEW";
  const saved = await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {}, select: { propertyNarrationConfig: true, aiAssistantEnabled: true } });
  configBefore = saved.propertyNarrationConfig ?? null;
  assistantBefore = saved.aiAssistantEnabled;
  await prisma.settings.update({ where: { id: "singleton" }, data: { aiAssistantEnabled: true } });
  // Обход читает всю базу (по 20 строк): чужие недавно одобренные версии закрываем, чтобы они не вытесняли наши.
  await prisma.propertyNarrationVersion.updateMany({ where: { readyNoticeAt: null, approvedAt: { not: null } }, data: { readyNoticeAt: new Date() } });
});
beforeEach(async () => {
  vi.clearAllMocks();
  tg.route.current = { kind: "NONE", code: "NO_CLIP" };
  await setConfig({});
  await prisma.agent.updateMany({ where: { id: { in: [agentId, otherId] } }, data: { pushMuted: [] } });
  await prisma.propertyNarrationVersion.updateMany({ where: { propertyId: { in: propertyIds }, readyNoticeAt: null }, data: { readyNoticeAt: new Date() } });
});
afterAll(async () => {
  process.env.CRM_NARRATION_EXECUTION_MODE = modeBefore;
  await prisma.settings.update({ where: { id: "singleton" }, data: { propertyNarrationConfig: (configBefore ?? {}) as object, aiAssistantEnabled: assistantBefore } }).catch(() => {});
  await prisma.staffNotice.deleteMany({ where: { agentId: { in: [agentId, otherId] } } });
  await prisma.assistantAction.deleteMany({ where: { agentId: { in: [agentId, otherId] } } });
  await prisma.telegramCallbackSeen.deleteMany({ where: { id: { startsWith: "cb-" } } });
  await prisma.propertyNarrationVersion.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: [agentId, otherId] } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("A: одно сообщение «готова», повтор крона молчит", () => {
  it("версия, одобренная от имени просившего: короткое сообщение без кнопки «Перемонтаж», второй обход ничего не шлёт, отметка стоит", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    expect((await flow()).readyNoticed).toBeGreaterThanOrEqual(1);
    const sent = htmlTo(agentChat);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/^🎙 Озвучка объекта ОБ-\d+ готова\./);
    expect(remakeButtons(sent[0]!)).toHaveLength(0);
    // Единая дверь: под сообщением «🔕 Не присылать такое».
    expect(JSON.stringify(sent[0]!.rows)).toContain("nm:task");
    expect(await noticeOf(v.id)).not.toBeNull();
    await flow(); await flow();
    expect(htmlTo(agentChat)).toHaveLength(1);
  });

  it("письмо уходит просившему, а не владельцу объекта", async () => {
    const p = await seedProperty();
    await seedVersion(p.id, { approveAsId: otherId, approvedById: otherId });
    await flow();
    expect(htmlTo(otherChat)).toHaveLength(1);
    expect(htmlTo(agentChat)).toHaveLength(0);
  });

  it("самоодобрение без просившего (одобрил прошлый, approvalNotifiedAt = approvedAt) и укороченная версия: сообщения нет, отметка закрывает строку", async () => {
    const p = await seedProperty();
    const at = new Date();
    const auto = await seedVersion(p.id, { approveAsId: null, approvedById: otherId, approvalNotifiedAt: at, approvedAt: at });
    const p2 = await seedProperty();
    const first = await seedVersion(p2.id, { approveAsId: null, approvedById: otherId, approvedAt: null, status: "READY" });
    const short = await seedVersion(p2.id, { revision: 2, shortenedFromId: first.id });
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(0);
    expect(htmlTo(otherChat)).toHaveLength(0);
    expect(await noticeOf(auto.id)).not.toBeNull();
    expect(await noticeOf(short.id)).not.toBeNull();
  });

  it("просил один, но одобрил другой (руководитель): сообщения нет", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, { approveAsId: agentId, approvedById: otherId });
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(0);
    expect(htmlTo(otherChat)).toHaveLength(0);
    expect(await noticeOf(v.id)).not.toBeNull();
  });

  it("отключил такие сообщения («task»): молчит", async () => {
    const p = await seedProperty();
    await prisma.agent.update({ where: { id: agentId }, data: { pushMuted: ["task"] } });
    await seedVersion(p.id);
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(0);
  });
});

describe("B: что с роликом — словами; старая цена на картинке — ещё и одна кнопка", () => {
  it("PICTURE_OLD_PRICE: пояснение из прогноза и ровно одна кнопка «Перемонтаж» с callback nrm:<версия>", async () => {
    tg.route.current = { kind: "NONE", code: "PICTURE_OLD_PRICE" };
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    await flow();
    const sent = htmlTo(agentChat);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain("готова");
    expect(sent[0]!.text).toContain("на картинке ролика набрана цена");
    const buttons = remakeButtons(sent[0]!) as { text: string; callback_data: string }[];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.callback_data).toBe(`nrm:${v.id}`);
    expect(buttons[0]!.text).toContain("Перемонтаж");
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(1);
  });

  it("другая причина (ролик у монтажёра): слова прогноза есть, кнопки нет", async () => {
    tg.route.current = { kind: "NONE", code: "IN_MONTAGE" };
    const p = await seedProperty();
    await seedVersion(p.id);
    await flow();
    const sent = htmlTo(agentChat);
    expect(sent[0]!.text).toContain("монтажёра");
    expect(remakeButtons(sent[0]!)).toHaveLength(0);
  });

  it("ролик без голоса CRM (MUSIC, voiceless): честно, что ролик пока прежний и что нажать", async () => {
    tg.route.current = { kind: "MUSIC", voiceless: true } as never;
    const p = await seedProperty();
    await seedVersion(p.id);
    await flow();
    const sent = htmlTo(agentChat);
    expect(sent[0]!.text).toContain("одобрите озвучку");
    expect(remakeButtons(sent[0]!)).toHaveLength(0);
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

describe("D: рубильник, ручное одобрение, окно, сбой отправки", () => {
  it("readyNotice выключен: молчит и отметку не ставит; включили обратно — сообщение уходит", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id);
    await setConfig({ readyNotice: false });
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(0);
    expect(await noticeOf(v.id)).toBeNull();
    await setConfig({ readyNotice: true });
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(1);
  });

  it("одобрено от имени просившего, но он сам нажал «Одобрить» (releaseAskedAt): второго сообщения нет, отметка закрывает строку", async () => {
    const p = await seedProperty();
    const v = await seedVersion(p.id, { releaseAskedAt: new Date() });
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(0);
    expect(await noticeOf(v.id)).not.toBeNull();
  });

  it("версия старше суток не будит сообщением", async () => {
    const p = await seedProperty();
    await seedVersion(p.id, { approvedAt: new Date(Date.now() - 2 * 86_400_000) });
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(0);
  });

  it("сбой отправки сразу после одобрения: отметка снимается, следующий обход повторяет; сбой спустя минуты (бот заблокирован) — отметка остаётся, часами не долбим", async () => {
    const fresh = await seedVersion((await seedProperty()).id);
    const stale = await seedVersion((await seedProperty()).id, { approvedAt: new Date(Date.now() - 11 * 60_000) });
    tg.sendHtmlMessage.mockRejectedValue(new Error("403 Forbidden: bot was blocked by the user"));
    try { await flow(); } finally { tg.sendHtmlMessage.mockImplementation(async () => ({ message_id: 4 })); }
    expect(await noticeOf(fresh.id)).toBeNull();
    expect(await noticeOf(stale.id)).not.toBeNull();
    tg.sendHtmlMessage.mockClear();
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(1);
    expect(await noticeOf(fresh.id)).not.toBeNull();
    await flow();
    expect(htmlTo(agentChat)).toHaveLength(1);
  });
});
