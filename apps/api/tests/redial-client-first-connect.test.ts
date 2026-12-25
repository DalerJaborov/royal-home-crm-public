import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Автодозвон «сначала клиент» на станции (19.12.2026, ревью PR #626): предохранитель «путь установлен» (пять секций
 * и фразы на станции), вход робота через диалплан, перевод своим путём royalhome-redial-connect, учёт звонка
 * робот → агент. Станция и голос подменены.
 */
const amiMock = vi.fn();
vi.mock("../src/lib/telephony/amiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/amiClient.js")>()),
  loadAmiCredentials: async () => (amiCreds ? { host: "station.test", port: 5038, username: "u", secret: "s" } : null),
  amiActionRetrying: (...args: unknown[]) => amiMock(...args),
}));
const originateMock = vi.fn();
vi.mock("../src/lib/telephony/liveVoiceBridge.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/liveVoiceBridge.js")>()),
  originateLiveVoiceScenarioCall: (...args: unknown[]) => originateMock(...args),
}));
const promptsMock = vi.fn();
vi.mock("../src/lib/telephony/stationPrompts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/stationPrompts.js")>()),
  redialPromptFiles: (...args: unknown[]) => promptsMock(...args),
}));
const transferMock = vi.fn();
vi.mock("../src/lib/telephony/liveCallTransfer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/liveCallTransfer.js")>()),
  transferLiveCallToAgent: (...args: unknown[]) => transferMock(...args),
}));

let amiCreds = true;
const { prisma } = await import("../src/db.js");
const { resetDialplanContextCache } = await import("../src/lib/telephony/dialplanContext.js");
const rc = await import("../src/lib/telephony/redialConnect.js");
const { startClientFirstCall, CONNECT_TOOL_NAME } = await import("../src/lib/telephony/outboundRedialClientFirst.js");
const { getCall, resetCalls } = await import("../src/lib/telephony/callTracker.js");
const { reserveExtensionBase } = await import("./helpers/extensionBase.js");

const PROMPTS = { press: "rhaaaaaaaaaaaaaaaa", missedTg: "rhbbbbbbbbbbbbbbbb", missedRu: "rhcccccccccccccccc" };
const packet = (...categories: string[]) => Object.fromEntries(categories.map((c, i) => [`category-${String(i).padStart(6, "0")}`, c]));
const stamp = String(Date.now()).slice(-5);
let agent: { id: string; fullName: string; sipExtension: string; phone: string | null };
let client: { id: string; shortId: number; fullName: string; phone: string };
let redialId = "";

beforeAll(async () => {
  const base = await reserveExtensionBase(1);
  const a = await prisma.agent.create({
    data: { fullName: `Агент сначала клиент ${stamp}`, phone: `+99298${stamp}11`, role: "AGENT", passwordHash: "x", sipExtension: String(base) },
  });
  agent = { id: a.id, fullName: a.fullName, sipExtension: a.sipExtension!, phone: a.phone };
  const c = await prisma.client.create({
    data: { fullName: `Клиент сначала клиент ${stamp}`, phone: `+99290${stamp}77`, source: "PHONE_CALL", assignedAgentId: a.id },
  });
  client = { id: c.id, shortId: c.shortId, fullName: c.fullName, phone: c.phone! };
});

beforeEach(async () => {
  amiCreds = true;
  resetDialplanContextCache();
  resetCalls();
  for (const m of [amiMock, originateMock, transferMock, promptsMock]) m.mockReset();
  originateMock.mockResolvedValue({ ok: true, channelId: "robot-1" });
  promptsMock.mockResolvedValue(PROMPTS);
  await prisma.outboundRedial.deleteMany({ where: { clientId: client.id } });
  const row = await prisma.outboundRedial.create({
    data: { clientId: client.id, agentId: agent.id, phone: client.phone, nextAttemptAt: new Date(), attempts: 1, lastAttemptAt: new Date(), mode: "client_first" },
  });
  redialId = row.id;
});

afterAll(async () => {
  await prisma.outboundRedial.deleteMany({ where: { clientId: client.id } });
  await prisma.interaction.deleteMany({ where: { clientId: client.id } });
  await prisma.client.deleteMany({ where: { id: client.id } });
  await prisma.agent.deleteMany({ where: { id: agent.id } });
  await prisma.$disconnect();
});

describe("предохранитель: путь установлен на станции", () => {
  it("все пять секций в файле: present", async () => {
    amiMock.mockResolvedValue({ ok: true, packets: [packet("royalhome-agent-route", ...rc.REDIAL_STATION_CONTEXTS)] });
    expect(await rc.stationRedialConnectStatus()).toBe("present");
  });
  it("не хватает любой одной секции (например, входа робота через диалплан): missing", async () => {
    for (const skip of rc.REDIAL_STATION_CONTEXTS) {
      amiMock.mockResolvedValueOnce({ ok: true, packets: [packet(...rc.REDIAL_STATION_CONTEXTS.filter((c) => c !== skip))] });
      expect(await rc.stationRedialConnectStatus()).toBe("missing");
    }
  });
  it("только старые секции (сегодняшняя станция): missing", async () => {
    amiMock.mockResolvedValue({ ok: true, packets: [packet("royalhome-agent-route", "royalhome-inbound")] });
    expect(await rc.stationRedialConnectStatus()).toBe("missing");
  });
  it("нет секции подтверждения кнопкой: missing", async () => {
    amiMock.mockResolvedValue({ ok: true, packets: [packet(rc.REDIAL_CONNECT_CONTEXT)] });
    expect(await rc.stationRedialConnectStatus()).toBe("missing");
  });
  it("станция не ответила: unknown, а не «да»", async () => {
    amiMock.mockResolvedValue({ ok: false, error: "timeout" });
    expect(await rc.stationRedialConnectStatus()).toBe("unknown");
  });
  it("без кэша: секции убрали со станции (откат) — следующий же вопрос видит «нет»", async () => {
    amiMock.mockResolvedValueOnce({ ok: true, packets: [packet(...rc.REDIAL_STATION_CONTEXTS)] });
    expect(await rc.stationRedialConnectStatus()).toBe("present");
    amiMock.mockResolvedValueOnce({ ok: true, packets: [packet("royalhome-agent-route")] });
    expect(await rc.stationRedialConnectStatus()).toBe("missing");
  });
  it("управление станцией не настроено: no_station", async () => {
    amiCreds = false;
    expect(await rc.stationRedialConnectStatus()).toBe("no_station");
  });
});

/** Набрать клиента роботом и достать обработчики, которые робот получил. */
async function dialRobot() {
  const started = await startClientFirstCall({ redialId, client, agent });
  expect(started.outcome).toBe("started");
  const task = originateMock.mock.calls[0][1] as {
    tools: { name: string }[];
    onToolCall: (call: { name: string }, ctx: { channelId: string; transcript: string[] }) => Promise<{ response: { ok: boolean }; scheduling: string } | null>;
    onFinished: (r: { channelId: string; transcript: string[]; reason: string; clientSpoke: boolean; transferred?: boolean }) => Promise<void>;
  };
  return task;
}

describe("робот набирает клиента через диалплан", () => {
  it("вход — контекст royalhome-redial-robot, а не прямо в приложение (иначе continue кладёт клиента)", async () => {
    await dialRobot();
    expect(originateMock.mock.calls[0][2]).toEqual({ dialplanEntry: { context: rc.REDIAL_ROBOT_CONTEXT, extension: rc.REDIAL_ROBOT_EXTEN } });
  });
});

describe("перевод робота своим путём", () => {
  it("звонит 30 с через royalhome-redial-connect с файлами фраз, звонок встаёт в общий учёт", async () => {
    transferMock.mockImplementation(async (input: { onMoved?: (viaMobile: boolean) => void }) => {
      input.onMoved?.(true);
      return { ok: true };
    });
    const task = await dialRobot();
    expect(task.tools.map((t) => t.name)).toEqual([CONNECT_TOOL_NAME, "end_call"]);
    const res = await task.onToolCall({ name: CONNECT_TOOL_NAME }, { channelId: "robot-1", transcript: [] });
    expect(res).toMatchObject({ response: { ok: true }, scheduling: "SILENT" });
    const input = transferMock.mock.calls[0][0];
    expect(input.ringSeconds).toBe(30);
    expect(input.route).toMatchObject({ context: rc.REDIAL_CONNECT_CONTEXT, extension: rc.REDIAL_CONNECT_EXTEN });
    expect(input.route.extraVariables).toEqual([
      [rc.REDIAL_CLIENT_VAR, client.phone.replace(/\D/g, "")],
      [rc.REDIAL_EXT_VAR, agent.sipExtension],
      [rc.REDIAL_PRESS_VAR, PROMPTS.press],
      [rc.REDIAL_MISSED_TG_VAR, PROMPTS.missedTg],
      [rc.REDIAL_MISSED_RU_VAR, PROMPTS.missedRu],
    ]);
    // Путь проверяется на самом переводе тоже: станция без секций — отказ, не перевод.
    amiMock.mockResolvedValue({ ok: true, packets: [packet("royalhome-agent-route")] });
    expect(await input.route.installed()).toBe(false);
    const tracked = getCall("robot-1")!;
    expect(tracked).toMatchObject({ robotConnect: true, outboundRedialId: redialId, agentId: agent.id, agentExtension: agent.sipExtension });
    await vi.waitFor(() => expect(tracked.interactionId).toBeTruthy());
    expect(await prisma.interaction.findUniqueOrThrow({ where: { id: tracked.interactionId! } }))
      .toMatchObject({ type: "CALL", agentLeg: "mobile" });
  });

  it("фразы пропали со станции между тиком и переводом: не переводим, робот говорит «перезвонит сам»", async () => {
    promptsMock.mockResolvedValue(null);
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    const task = await dialRobot();
    const res = await task.onToolCall({ name: CONNECT_TOOL_NAME }, { channelId: "robot-1", transcript: [] });
    quiet.mockRestore();
    expect(res?.response.ok).toBe(false);
    expect(transferMock).not.toHaveBeenCalled();
    expect(getCall("robot-1")).toBeUndefined();
  });

  it("перевести не вышло, клиент молчал: обещано «перезвонит» — client_waiting, а не повторный набор (п.5)", async () => {
    transferMock.mockResolvedValue({ ok: false, reason: "offline" });
    const quiet = vi.spyOn(console, "log").mockImplementation(() => {});
    const task = await dialRobot();
    const res = await task.onToolCall({ name: CONNECT_TOOL_NAME }, { channelId: "robot-1", transcript: [] });
    quiet.mockRestore();
    expect(res?.response.ok).toBe(false);
    expect(getCall("robot-1")).toBeUndefined();
    await task.onFinished({ channelId: "robot-1", transcript: [], reason: "end_call", clientSpoke: false, transferred: false });
    expect((await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redialId } })).lastOutcome).toBe("client_waiting");
  });

  it("итог робота после перевода не пишется: его запишет звонок робот → агент", async () => {
    const task = await dialRobot();
    await task.onFinished({ channelId: "robot-1", transcript: ["Клиент: алло"], reason: "transferred", clientSpoke: true, transferred: true });
    expect((await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redialId } })).lastOutcome).toBeNull();
    await task.onFinished({ channelId: "robot-1", transcript: ["Клиент: алло"], reason: "channel_ended", clientSpoke: true, transferred: false });
    expect((await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redialId } })).lastOutcome).toBe("client_waiting");
  });
});

describe("фразы клиенту и агенту", () => {
  it("на «вы»/«шумо», без «агент» и «лутфан», числа словами", () => {
    for (const text of [rc.REDIAL_MISSED_RU, rc.REDIAL_MISSED_TG, rc.REDIAL_PRESS_RU, rc.REDIAL_PRESS_TG]) {
      expect(text.toLowerCase()).not.toMatch(/агент|лутфан|(^|[\s,.!?])(ты|ту)([\s,.!?]|$)|\d/u);
    }
  });
});
