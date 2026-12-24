import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * «НАЖМИТЕ ОДИН» АГЕНТУ В АВТОДОЗВОНЕ (владелец 24.12.2026). Станция и набор подменены: проверяем решение «с
 * подтверждением или как раньше», итог звонка в карточке и в очереди, текст диалплана. Остальное в модулях настоящее.
 */
const dialMock = vi.fn();
vi.mock("../src/lib/telephony/callbackConnect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/callbackConnect.js")>()),
  dialOperatorThenClient: (...args: unknown[]) => dialMock(...args),
}));
vi.mock("../src/lib/telephony/ariClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/ariClient.js")>()),
  loadAriCredentials: async () => ({ url: "http://station.test", username: "u", password: "p" }),
}));
const ingestMock = vi.fn(async () => ({ ok: false, reason: "тест" }));
vi.mock("../src/lib/telephony/callRecordings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/callRecordings.js")>()),
  ingestCallRecording: (...args: unknown[]) => ingestMock(...(args as [])),
}));
const systemErrorMock = vi.fn(async () => undefined);
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: (...args: unknown[]) => systemErrorMock(...(args as [])),
}));
const stationMock = vi.fn();
vi.mock("../src/lib/telephony/redialConnect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/redialConnect.js")>()),
  stationRedialAgentStatus: () => stationMock(),
}));

const { prisma } = await import("../src/db.js");
const { redialPressOneApplies, normalizeRedialPressOneMode } = await import("@royal-home/shared");
const { runOutboundRedialTick, resetOutboundRedialMemory } = await import("../src/lib/telephony/outboundRedial.js");
const { trackCall, resetCalls, getCall, endOrigination, reconcileOrphanedOutgoingCalls } = await import("../src/lib/telephony/callTracker.js");
const alarm = await import("../src/lib/telephony/redialPressOneAlarm.js");
const { handleAriEvent } = await import("../src/lib/telephony/ariEvents.js");
const rc = await import("../src/lib/telephony/redialConnect.js");
const sp = await import("../src/lib/telephony/stationPrompts.js");
const { pressOneWhisper } = await import("../src/lib/telephony/redialPressOne.js");
const { reserveExtensionBase } = await import("./helpers/extensionBase.js");

const stamp = String(Date.now()).slice(-5);
let seq = 0;
/** Ближайшие 11:00 по Душанбе (06:00Z) в будущем: рабочее время автодозвона. */
const DAY = (() => {
  const d = new Date();
  d.setUTCHours(6, 0, 0, 0);
  while (d.getTime() < Date.now() + 3600_000) d.setUTCDate(d.getUTCDate() + 1);
  return d;
})();
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
/** Итог пишется в фоне (finishCall не ждут); под нагрузкой машины секунды по умолчанию мало. */
const WAIT = { timeout: 8_000 };

const KEYS = ["outboundRedialEnabled", "outboundRedialClientFirst", "outboundRedialDailyMax", "outboundRedialPressOne", "outboundRedialPressOneAgentIds", "workHoursStart", "workHoursEnd", "missedCallRedialEnabled", "companyDaysOff", "companyHolidays"] as const;
const PROMPT_KEYS = ["redial-agent-press:ru", "redial-agent-press:tg"] as const;
let saved: Record<string, unknown> | null = null;
let agentId = "";
let agentExt = "";
const madeAgents: string[] = [];
const madeClients: string[] = [];
const setSettings = (data: Record<string, unknown>) => prisma.settings.update({ where: { id: "singleton" }, data });

async function client() {
  const c = await prisma.client.create({
    data: { fullName: `Кнопка один ${stamp}-${++seq}`, phone: `+99291${stamp}${String(seq).padStart(2, "0")}`, source: "PHONE_CALL", assignedAgentId: agentId },
  });
  madeClients.push(c.id);
  return c;
}
const rowFor = (clientId: string) => prisma.outboundRedial.findFirst({ where: { clientId }, orderBy: { createdAt: "desc" } });
const dueRow = (c: { id: string; phone: string }, data: Record<string, unknown> = {}) =>
  prisma.outboundRedial.create({ data: { clientId: c.id, agentId, phone: c.phone, nextAttemptAt: min(DAY, -1), ...data } });

/** Фраза «нажмите один» лежит на станции (fetched = станция скачала текущую версию). */
async function promptOnStation(key: (typeof PROMPT_KEYS)[number], fetched = true) {
  const digest = sp.stationPromptDigest(key);
  const fileName = sp.stationPromptFileName(key);
  await prisma.stationPrompt.upsert({
    where: { key },
    create: { key, fileName, digest, text: "x", durationMs: 1000, stationDigest: fetched ? digest : null },
    update: { fileName, digest, stationDigest: fetched ? digest : null },
  });
  return fileName;
}

beforeAll(async () => {
  const row = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  saved = Object.fromEntries(KEYS.map((k) => [k, (row as Record<string, unknown>)[k]]));
  const base = await reserveExtensionBase(2);
  const agent = await prisma.agent.create({
    data: { fullName: `Агент кнопка ${stamp}`, phone: `+99298${stamp}02`, role: "AGENT", passwordHash: "x", sipExtension: String(base) },
  });
  agentId = agent.id;
  agentExt = String(base);
  madeAgents.push(agent.id);
});

beforeEach(async () => {
  resetOutboundRedialMemory();
  resetCalls();
  dialMock.mockReset();
  ingestMock.mockClear();
  systemErrorMock.mockClear();
  dialMock.mockResolvedValue({ outcome: "connected", interactionId: null });
  stationMock.mockReset();
  stationMock.mockResolvedValue("present");
  await prisma.outboundRedial.deleteMany({});
  await prisma.stationPrompt.deleteMany({ where: { key: { in: [...PROMPT_KEYS] } } });
  await setSettings({
    outboundRedialEnabled: true,
    outboundRedialClientFirst: false,
    outboundRedialDailyMax: 3,
    outboundRedialPressOne: "off",
    outboundRedialPressOneAgentIds: [],
    workHoursStart: "09:30",
    workHoursEnd: "18:00",
    missedCallRedialEnabled: false,
    companyDaysOff: [],
    companyHolidays: [],
  });
  await prisma.agent.update({ where: { id: agentId }, data: { weeklyDaysOff: [], whisperLanguage: null } });
});

afterEach(() => endOrigination(agentId));

afterAll(async () => {
  await prisma.outboundRedial.deleteMany({});
  await prisma.stationPrompt.deleteMany({ where: { key: { in: [...PROMPT_KEYS] } } });
  if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.interaction.deleteMany({ where: { clientId: { in: madeClients } } });
  await prisma.client.deleteMany({ where: { id: { in: madeClients } } });
  await prisma.agent.deleteMany({ where: { id: { in: madeAgents } } });
  await prisma.$disconnect();
});

describe("рубильник off | pilot | all (общее правило)", () => {
  it("касается агента: выкл — никого, проба — только списка, у всех — всех; мусор в базе — выключено", () => {
    expect(redialPressOneApplies("off", ["a"], "a")).toBe(false);
    expect(redialPressOneApplies("pilot", ["a"], "a")).toBe(true);
    expect(redialPressOneApplies("pilot", ["a"], "b")).toBe(false);
    expect(redialPressOneApplies("pilot", null, "a")).toBe(false);
    expect(redialPressOneApplies("all", [], "b")).toBe(true);
    expect(normalizeRedialPressOneMode("всем")).toBe("off");
    expect(normalizeRedialPressOneMode(undefined)).toBe("off");
  });
});

describe("автодозвон решает: с подтверждением или как раньше", () => {
  const pressArg = () => (dialMock.mock.calls[0][0] as { pressOne?: { promptFile: string } }).pressOne;

  it("по умолчанию (выкл): звоним как раньше, станцию даже не спрашиваем", async () => {
    await promptOnStation("redial-agent-press:ru");
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(pressArg()).toBeUndefined();
    expect(stationMock).not.toHaveBeenCalled();
  });

  it("проба: агент в списке — с фразой; не в списке — как раньше", async () => {
    const file = await promptOnStation("redial-agent-press:ru");
    await setSettings({ outboundRedialPressOne: "pilot", outboundRedialPressOneAgentIds: [agentId] });
    await dueRow(await client());
    await runOutboundRedialTick(DAY);
    expect(pressArg()).toEqual({ promptFile: file, clientHint: null });

    dialMock.mockClear();
    resetOutboundRedialMemory();
    await prisma.outboundRedial.deleteMany({});
    await setSettings({ outboundRedialPressOneAgentIds: ["00000000-0000-4000-8000-000000000000"] });
    await dueRow(await client());
    await runOutboundRedialTick(DAY);
    expect(pressArg()).toBeUndefined();
  });

  it("у всех, но секции на станции нет или станция молчит — как раньше (звонок важнее подсказки)", async () => {
    await promptOnStation("redial-agent-press:ru");
    await setSettings({ outboundRedialPressOne: "all" });
    for (const status of ["missing", "unknown", "no_station"]) {
      dialMock.mockClear();
      resetOutboundRedialMemory();
      await prisma.outboundRedial.deleteMany({});
      stationMock.mockResolvedValue(status);
      await dueRow(await client());
      await runOutboundRedialTick(DAY);
      expect(pressArg()).toBeUndefined();
    }
  });

  it("станция ещё не скачала фразу — как раньше; агент с таджикским — таджикская фраза", async () => {
    await promptOnStation("redial-agent-press:ru", false);
    await setSettings({ outboundRedialPressOne: "all" });
    await dueRow(await client());
    await runOutboundRedialTick(DAY);
    expect(pressArg()).toBeUndefined();

    dialMock.mockClear();
    resetOutboundRedialMemory();
    await prisma.outboundRedial.deleteMany({});
    const tg = await promptOnStation("redial-agent-press:tg");
    await prisma.agent.update({ where: { id: agentId }, data: { whisperLanguage: "tg" } });
    await dueRow(await client());
    await runOutboundRedialTick(DAY);
    expect(pressArg()?.promptFile).toBe(tg);
  });

  it("в originate уходит свой контекст и файл фразы, номер клиента — прежним RH_OUT_TARGET", () => {
    const w = pressOneWhisper({ promptFile: "rhabc", clientHint: null });
    expect(w).toEqual({ context: rc.REDIAL_AGENT_CONTEXT, exten: rc.REDIAL_AGENT_EXTEN, fileName: "", variables: { [rc.PRESS_ONE_PROMPT_VAR]: "rhabc" } });
  });
});

describe("итог звонка: агент не подтвердил / подтвердил", () => {
  async function pressOneCall(channelId: string) {
    const c = await client();
    const row = await dueRow(c, { attempts: 1, lastAttemptAt: min(DAY, -5), mode: "agent_first", dayKey: null, dayCalls: 0 });
    const call = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Автодозвон по недозвону: …" } });
    trackCall({
      channelId,
      agentId,
      clientId: c.id,
      clientShortId: c.shortId,
      clientName: c.fullName,
      dialingTo: agentExt,
      interactionId: call.id,
      agentExtension: agentExt,
      clientPhone: c.phone,
      redial: true,
      outboundRedialId: row.id,
      pressOne: "waiting",
    });
    return { c, row, call };
  }
  const ev = (e: Record<string, unknown>) => handleAriEvent(e as never);

  it("агент снял (или автоответчик), 1 не нажал: не разговор, не «клиент не ответил», попытка клиента цела, повтор через 10 минут", async () => {
    const ch = `p1-no-${stamp}`;
    const { c, call } = await pressOneCall(ch);
    // Ответ плеча агента: канал Up и даже DIALSTATUS=ANSWER на нём — это ещё не звонок клиенту.
    await ev({ type: "ChannelStateChange", channel: { id: ch, state: "Up" } });
    await ev({ type: "ChannelVarset", channel: { id: ch }, variable: rc.PRESS_ONE_RESULT_VAR, value: "none" });
    await ev({ type: "ChannelVarset", channel: { id: ch }, variable: "DIALSTATUS", value: "ANSWER" });
    expect(getCall(ch)!.state).toBe("ringing_agent");
    expect(getCall(ch)!.clientRang).toBeFalsy();
    await ev({ type: "ChannelDestroyed", channel: { id: ch } });
    await vi.waitFor(async () => {
      const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
      expect(rec.callAttempt).toBe("AGENT_NO_PICKUP");
      expect(rec.agentConfirmed).toBe(false);
      expect(rec.outcome).toBeNull();
      expect(rec.notes).toContain("не подтвердил");
      expect((await rowFor(c.id))!.lastOutcome).toBe("agent_unconfirmed");
    }, WAIT);
    expect(getCall(ch)!.outcome).toBe("Агент не подтвердил: клиенту не звонили");
    await runOutboundRedialTick(DAY);
    const after = (await rowFor(c.id))!;
    expect(after).toMatchObject({ status: "pending", attempts: 0, agentNoPickups: 1 });
    expect(after.nextAttemptAt.getTime()).toBe(min(DAY, 10).getTime());
    expect(dialMock).not.toHaveBeenCalled();
  });

  it("второй раз не подтвердил: серия закрыта своим словом, агенту задача позвонить самому", async () => {
    const ch = `p1-twice-${stamp}`;
    const { c, row } = await pressOneCall(ch);
    await prisma.outboundRedial.update({ where: { id: row.id }, data: { agentNoPickups: 1, attempts: 1 } });
    await ev({ type: "ChannelStateChange", channel: { id: ch, state: "Up" } });
    await ev({ type: "ChannelDestroyed", channel: { id: ch } });
    await vi.waitFor(async () => expect((await rowFor(c.id))!.lastOutcome).toBe("agent_unconfirmed"), WAIT);
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "agent_unconfirmed" });
    const task = await prisma.interaction.findFirst({ where: { clientId: c.id, autoTaskKind: "no_answer_retry", completedAt: null, nextAction: { not: null } } });
    expect(task?.nextAction).toContain("1 не нажали");
  });

  it("нажал 1, клиент ответил: обычный разговор, отметка «подтвердил»", async () => {
    const ch = `p1-ok-${stamp}`;
    const { c, call } = await pressOneCall(ch);
    await ev({ type: "ChannelStateChange", channel: { id: ch, state: "Up" } });
    await ev({ type: "ChannelVarset", channel: { id: ch }, variable: rc.PRESS_ONE_RESULT_VAR, value: "pressed" });
    expect(getCall(ch)!.state).toBe("ringing_client");
    await ev({ type: "Dial", caller: { id: ch }, peer: { id: `trunk-${ch}` }, dialstring: `Local/${c.phone.replace(/\D/g, "")}@from-internal/n`, dialstatus: "ANSWER" });
    expect(getCall(ch)!.state).toBe("talking");
    getCall(ch)!.answeredAt = new Date(Date.now() - 30_000);
    await ev({ type: "ChannelDestroyed", channel: { id: ch } });
    await vi.waitFor(async () => {
      const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
      expect(rec.callAttempt).toBe("TALKED");
      expect(rec.agentConfirmed).toBe(true);
      expect((await rowFor(c.id))!.lastOutcome).toBe("answered");
    }, WAIT);
  });

  it("событие о кнопке потерялось, но станция набрала номер клиента: это нажатие; клиент не ответил — обычный недозвон", async () => {
    const ch = `p1-dial-${stamp}`;
    const { c, call } = await pressOneCall(ch);
    await ev({ type: "ChannelStateChange", channel: { id: ch, state: "Up" } });
    // Неопознанное плечо, пока 1 не нажат, — плечо агента: не разговор.
    await ev({ type: "Dial", caller: { id: ch }, peer: { id: `x-${ch}` }, dialstatus: "ANSWER" });
    expect(getCall(ch)!.state).toBe("ringing_agent");
    await ev({ type: "Dial", caller: { id: ch }, peer: { id: `trunk-${ch}` }, dialstring: `SIP/out/${c.phone.replace(/\D/g, "")}`, dialstatus: "NOANSWER" });
    expect(getCall(ch)!.pressOne).toBe("pressed");
    await ev({ type: "ChannelDestroyed", channel: { id: ch } });
    await vi.waitFor(async () => {
      const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
      expect(rec.callAttempt).toBe("NO_ANSWER");
      expect(rec.agentConfirmed).toBe(true);
      expect((await rowFor(c.id))!.lastOutcome).toBe("no_answer");
    }, WAIT);
  });
});

describe("сверка после обрыва связи со станцией и тревога «станция не слышит кнопку»", () => {
  it("звонок ждал 1, а связь с АТС оборвалась: не «не подтвердил», итог не виден, агенту задача, запись ищем, снова не звоним", async () => {
    const c = await client();
    const row = await dueRow(c, { attempts: 1, lastAttemptAt: min(DAY, -5), mode: "agent_first", dayKey: null, dayCalls: 0 });
    const call = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Автодозвон по недозвону: …" } });
    const ch = `p1-sweep-${stamp}`;
    trackCall({
      channelId: ch, agentId, clientId: c.id, clientShortId: c.shortId, clientName: c.fullName, dialingTo: agentExt,
      interactionId: call.id, agentExtension: agentExt, clientPhone: c.phone, redial: true, outboundRedialId: row.id, pressOne: "waiting",
    });
    // Переподписка: станция этого канала больше не знает (событий «нажал 1» и «канал закончен» не было).
    expect(await reconcileOrphanedOutgoingCalls(new Set())).toBe(1);
    await vi.waitFor(async () => {
      const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
      expect(rec.agentConfirmed).toBeNull();
      expect(rec.notes).toContain("итог звонка не виден");
      expect(rec.notes).not.toContain("не подтвердил");
      expect((await rowFor(c.id))!.lastOutcome).toBe("unseen");
    }, WAIT);
    expect(getCall(ch)!.outcome).not.toContain("не подтвердил");
    // Запись ищется как обычно: агент мог нажать 1 и поговорить.
    expect(ingestMock).toHaveBeenCalledTimes(1);
    expect(ingestMock.mock.calls[0]![0]).toMatchObject({ interactionId: call.id, clientAnswered: undefined, search: { agentExtension: agentExt, clientPhone: c.phone } });
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "outcome_unseen" });
    const task = await prisma.interaction.findFirst({ where: { clientId: c.id, autoTaskKind: "no_answer_retry", completedAt: null, nextAction: { not: null } } });
    expect(task?.nextAction).toContain("итог не виден");
    expect(dialMock).not.toHaveBeenCalled();
  });

  describe("тревога: подряд «не подтвердил» и ни одного нажатия за сутки", () => {
    // Окно тревоги — свои сутки в будущем: строки других тестов файла в него не попадают.
    const NOW = new Date(Date.now() + 30 * 24 * 3600_000);
    let other = "";
    let alarmClient = "";
    const made: string[] = [];
    beforeAll(async () => {
      const a = await prisma.agent.create({ data: { fullName: `Агент кнопка два ${stamp}`, phone: `+99298${stamp}03`, role: "AGENT", passwordHash: "x" } });
      other = a.id;
      madeAgents.push(a.id);
      alarmClient = (await client()).id;
    });
    beforeEach(async () => {
      await prisma.interaction.deleteMany({ where: { id: { in: made.splice(0) } } });
    });
    async function calls(list: Array<[string, boolean]>) {
      for (const [i, [who, confirmed]] of list.entries()) {
        const row = await prisma.interaction.create({
          data: { actorKind: "AGENT", agentId: who, clientId: alarmClient, type: "CALL", notes: "Автодозвон", agentConfirmed: confirmed, createdAt: new Date(NOW.getTime() - (i + 1) * 60_000) },
        });
        made.push(row.id);
      }
    }
    const miss = (who: () => string, n: number) => Array.from({ length: n }, () => [who(), false] as [string, boolean]);
    const fired = () => systemErrorMock.mock.calls.filter((c) => (c as unknown[])[2] && ((c as unknown[])[2] as { dedupKey?: string }).dedupKey === alarm.PRESS_ONE_ALARM_DEDUP_KEY);

    it("пять подряд от двух агентов — тревога простыми словами, рубильник не трогаем", async () => {
      await setSettings({ outboundRedialPressOne: "all" });
      await calls([...miss(() => agentId, 3), ...miss(() => other, 2)]);
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(true);
      expect(fired()).toHaveLength(1);
      expect(String((fired()[0] as unknown[])[1])).toContain("станция не слышит кнопку");
      expect((await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" } })).outboundRedialPressOne).toBe("all");
    });

    it("четыре — рано; пять от одного агента — он просто занят; одно нажатие за сутки — станция слышит", async () => {
      await setSettings({ outboundRedialPressOne: "all" });
      await calls([...miss(() => agentId, 2), ...miss(() => other, 2)]);
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(false);
      await prisma.interaction.deleteMany({ where: { id: { in: made.splice(0) } } });
      await calls(miss(() => agentId, 6));
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(false);
      await prisma.interaction.deleteMany({ where: { id: { in: made.splice(0) } } });
      await calls([...miss(() => agentId, 3), [other, true], ...miss(() => other, 3)]);
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(false);
      expect(fired()).toHaveLength(0);
    });

    it("проба с одним сотрудником: хватает трёх подряд", async () => {
      await setSettings({ outboundRedialPressOne: "pilot", outboundRedialPressOneAgentIds: [agentId] });
      await calls(miss(() => agentId, 2));
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(false);
      await calls(miss(() => agentId, 1));
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(true);
      expect(fired()).toHaveLength(1);
    });

    it("в пробе двое, а звонили одному: тревога всё равно есть; у всех и один агент — с восьми", async () => {
      await setSettings({ outboundRedialPressOne: "pilot", outboundRedialPressOneAgentIds: [agentId, other] });
      await calls(miss(() => agentId, 3));
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(true);
      await prisma.interaction.deleteMany({ where: { id: { in: made.splice(0) } } });
      await setSettings({ outboundRedialPressOne: "all" });
      await calls(miss(() => agentId, 7));
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(false);
      await prisma.interaction.deleteMany({ where: { id: { in: made.splice(0) } } });
      await calls(miss(() => agentId, 8));
      expect(await alarm.checkPressOneAlarm(NOW)).toBe(true);
    });

    afterAll(async () => {
      await prisma.interaction.deleteMany({ where: { id: { in: made } } });
    });
  });
});

describe("диалплан станции: секция royalhome-redial-agent", () => {
  const conf = readFileSync(resolve(__dirname, "../../../ops/asterisk/extensions_custom.conf"), "utf8").replace(/\r\n/g, "\n");
  const start = conf.indexOf(`[${rc.REDIAL_AGENT_CONTEXT}]`);
  const section = conf.slice(start, conf.indexOf("\n[", start + 1));
  const lines = section.split("\n").filter((l) => /^\s*(exten|same)\s*=>/.test(l));

  it("секция есть и НЕ входит в пять секций «сначала клиент»: её установка тот путь не включает", () => {
    expect(start).toBeGreaterThan(0);
    expect(rc.REDIAL_STATION_CONTEXTS as readonly string[]).not.toContain(rc.REDIAL_AGENT_CONTEXT);
    expect(rc.REDIAL_AGENT_CONTEXT.startsWith("royalhome-redial-")).toBe(true);
  });

  it("клиента набирает только ветка после нажатия 1; без 1 — отбой до набора", () => {
    const dials = lines.filter((l) => l.includes("Dial("));
    expect(dials).toHaveLength(1);
    const okAt = lines.findIndex((l) => l.includes("n(ok),"));
    const dialAt = lines.findIndex((l) => l.includes("Dial("));
    expect(okAt).toBeGreaterThan(0);
    expect(dialAt).toBeGreaterThan(okAt);
    expect(lines[okAt]).toContain(`Set(${rc.PRESS_ONE_RESULT_VAR}=pressed)`);
    // Строка прямо перед меткой ok — отбой: «не нажал» не проваливается в набор.
    expect(lines[okAt - 1]).toContain("Hangup()");
    expect(lines[dialAt]).toContain("Dial(Local/${RH_OUT_TARGET}@from-internal/n,60,tT)");
  });

  it("фраза в начале, две попытки по шесть секунд, нет файла — не звоним", () => {
    const reads = lines.filter((l) => l.includes("Read(RH_DIGIT,"));
    expect(reads).toHaveLength(2);
    for (const l of reads) expect(l).toMatch(/,1,,1,6\)$/);
    // Первая попытка (ревью 24.12): подсказка о клиенте, если файл есть, ДО «нажмите один»; без файла — одна фраза.
    expect(reads[0]).toContain("Read(RH_DIGIT,${RH_P1_FILES},");
    const setDefault = lines.find((l) => l.includes("Set(RH_P1_FILES=") && !l.includes("ExecIf"));
    expect(setDefault).toContain(`Set(RH_P1_FILES=royalhome/whisper/\${${rc.PRESS_ONE_PROMPT_VAR}})`);
    const withHint = lines.find((l) => l.includes("ExecIf(") && l.includes("RH_P1_FILES="));
    expect(withHint).toContain(`STAT(e,/var/lib/asterisk/sounds/royalhome/whisper/\${RH_WHISPER}.wav)`);
    expect(withHint).toContain(`Set(RH_P1_FILES=royalhome/whisper/\${RH_WHISPER}&royalhome/whisper/\${${rc.PRESS_ONE_PROMPT_VAR}})`);
    expect(lines.findIndex((l) => l === withHint)).toBeLessThan(lines.findIndex((l) => l === reads[0]));
    // Вторая — только «нажмите один».
    expect(reads[1]).toContain(`Read(RH_DIGIT,royalhome/whisper/\${${rc.PRESS_ONE_PROMPT_VAR}},1,,1,6)`);
    expect(section).toMatch(/GotoIf\(\$\["\$\{RH_P1_PRESS\}" = ""\]\?nokey\)/);
    expect(section).toMatch(/STAT\(e,\/var\/lib\/asterisk\/sounds\/royalhome\/whisper\/\$\{RH_P1_PRESS\}\.wav\)\}\]\?nokey/);
    expect(section).toContain("exten => h,1,");
  });

  it("фразы агенту без цифр; таджикская — из готовой фразы «сначала клиент», без новых слов", () => {
    for (const text of [rc.REDIAL_AGENT_PRESS_RU, rc.REDIAL_AGENT_PRESS_TG]) expect(text).not.toMatch(/\d/);
    expect(rc.REDIAL_PRESS_TG).toContain(rc.REDIAL_AGENT_PRESS_TG);
    expect(rc.REDIAL_AGENT_PRESS_RU).not.toContain("на линии");
    expect(sp.STATION_PROMPT_KEYS).toEqual(expect.arrayContaining([...PROMPT_KEYS]));
  });
});
