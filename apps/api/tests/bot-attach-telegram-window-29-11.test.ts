import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// ХВОСТ РАЗБОРА 70 ПЕРЕПИСОК БЕЗ ОТВЕТА (29.11.2026, после #531): окно сторожа «клиент ждёт» в Telegram.
// П2: сторож Telegram смотрел назад сутки, остальные каналы — трое суток (рубильник clientWaitingLongWatchEnabled).
// Номеров и текстов клиентов нет.

const sendPushToAgent = vi.fn(async () => 1);
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent,
}));
const switchesOff = vi.hoisted(() => new Set<string>());
vi.mock("../src/lib/automationSwitches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/automationSwitches.js")>();
  return { ...actual, automationSwitchOn: async (...a: Parameters<typeof actual.automationSwitchOn>) => (switchesOff.has(a[0]) ? false : actual.automationSwitchOn(...a)) };
});

const { prisma } = await import("../src/db.js");
const { runClientSilenceSweep } = await import("../src/lib/clientWaitingAlert.js");
const runId = Date.now().toString(36);
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);

describe("П2: сторож «клиент ждёт» в Telegram смотрит назад так же, как остальные каналы", () => {
  let agentId = "";
  let savedHours: { workHoursStart: string | null; workHoursEnd: string | null } | null = null;
  const clientIds: string[] = [];
  const tgIds: string[] = [];
  async function telegramChat(hours: number) {
    const client = await prisma.client.create({ data: { fullName: `Telegram трое суток ${runId}-${tgIds.length}`,
      phone: `+99293${String(Date.now() + tgIds.length).slice(-7)}`, source: "TELEGRAM", assignedAgentId: agentId } });
    clientIds.push(client.id);
    const at = hoursAgo(hours);
    const chat = await prisma.telegramConversation.create({ data: { chatId: `silence-2911-${runId}-${tgIds.length}`, username: `tg_${runId}_${tgIds.length}`,
      messages: [{ role: "user", content: "Бале лозим ду хонагӣ", at: at.toISOString() }] as never, lastMessageAt: at, clientId: client.id } });
    tgIds.push(chat.id);
    return chat.id;
  }
  const pushes = (id: string) => sendPushToAgent.mock.calls.filter(([, p]) => (p as { tag?: string }).tag === `client-waiting-tg_${id}`);

  beforeAll(async () => {
    savedHours = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { workHoursStart: true, workHoursEnd: true } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { workHoursStart: "00:00", workHoursEnd: "24:00" } });
    agentId = (await prisma.agent.create({ data: { fullName: `Агент Telegram трое суток ${runId}`, phone: `+99294${String(Date.now()).slice(-7)}`,
      role: "AGENT", passwordHash: "x" } })).id;
  });
  beforeEach(() => { sendPushToAgent.mockClear(); switchesOff.clear(); });
  afterAll(async () => {
    if (savedHours) await prisma.settings.update({ where: { id: "singleton" }, data: savedHours });
    await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { in: tgIds.map((id) => `client-waiting-tg_${id}`) } } });
    await prisma.processedMessage.deleteMany({ where: { channel: "client-waiting-telegram", OR: tgIds.map((id) => ({ messageId: { startsWith: `telegram:${id}:` } })) } }).catch(() => {});
    await prisma.telegramConversation.deleteMany({ where: { id: { in: tgIds } } });
    await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  it("выходные: последнее слово клиента 40 часов назад — сигнал (раньше окно Telegram было сутки); второй тик ничего не шлёт", async () => {
    const id = await telegramChat(40);
    await runClientSilenceSweep();
    expect(pushes(id)).toHaveLength(1);
    await runClientSilenceSweep();
    expect(pushes(id)).toHaveLength(1);
  });

  it("старше трёх суток — не трогаем", async () => {
    const id = await telegramChat(80);
    await runClientSilenceSweep();
    expect(pushes(id)).toHaveLength(0);
  });

  it("рубильник «следить трое суток» выключен — Telegram, как и остальные, возвращается к суткам", async () => {
    switchesOff.add("clientWaitingLongWatchEnabled");
    const id = await telegramChat(40);
    await runClientSilenceSweep();
    expect(pushes(id)).toHaveLength(0);
  });
});
