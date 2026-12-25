import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Станция и робот подменены: проверяем решения очереди, а не звонки. Остальное в модулях настоящее. */
const dialMock = vi.fn();
vi.mock("../src/lib/telephony/callbackConnect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/callbackConnect.js")>()),
  dialOperatorThenClient: (...args: unknown[]) => dialMock(...args),
}));
const endpointsMock = vi.fn();
vi.mock("../src/lib/telephony/ariClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/ariClient.js")>()),
  loadAriCredentials: async () => ({ url: "http://station.test", username: "u", password: "p" }),
  listEndpoints: (...args: unknown[]) => endpointsMock(...args),
}));
const clientFirstMock = vi.fn();
const robotReadyMock = vi.fn();
const readinessMock = vi.fn();
vi.mock("../src/lib/telephony/outboundRedialClientFirst.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/outboundRedialClientFirst.js")>()),
  clientFirstRobotReady: () => robotReadyMock(),
  clientFirstReadiness: (...args: unknown[]) => readinessMock(...args),
  startClientFirstCall: (...args: unknown[]) => clientFirstMock(...args),
}));

const { prisma } = await import("../src/db.js");
const { planNoAnswerStep } = await import("../src/lib/noAnswerStreak.js");
const { enqueueOutboundRedial, closeOutboundRedialByAgent, REDIAL_FALLBACK_TASK_TEXT } = await import("../src/lib/telephony/outboundRedialQueue.js");
const { closeStaleNextActions } = await import("../src/lib/nextActionAutoClose.js");
const { applyAiCallOutcome } = await import("../src/lib/aiCallOutcome.js");
const { dushanbeWeekday } = await import("@royal-home/shared");
const { runOutboundRedialTick, resetOutboundRedialMemory } = await import("../src/lib/telephony/outboundRedial.js");
const { recordOutboundRedialOutcome } = await import("../src/lib/telephony/outboundRedialResult.js");
const { beginOrigination, endOrigination, trackCall, applyStationDialResult, finishCall, resetCalls, getCall } = await import("../src/lib/telephony/callTracker.js");
const { handleAriEvent } = await import("../src/lib/telephony/ariEvents.js");
const { REDIAL_ACK_VAR, REDIAL_STAGE_VAR } = await import("../src/lib/telephony/redialConnect.js");
const { outcomeFromRobotResult } = await import("../src/lib/telephony/outboundRedialClientFirst.js");
const { runMissedCallRedialTick } = await import("../src/lib/telephony/missedCallRedial.js");
const { mergeClients } = await import("../src/lib/clientMerge.js");
const { reserveExtensionBase } = await import("./helpers/extensionBase.js");

/**
 * Автодозвон агента (17.12.2026): рубильник, текст задачи, одна очередь на клиента, звонок АГЕНТУ клиента (не дежурному),
 * порядок «сначала клиент/агент», суточный предел, ночь, итоги попыток. Душанбе = UTC+5: 06:00Z это 11:00.
 */
const stamp = String(Date.now()).slice(-5);
let seq = 0;
const DAY = (() => {
  const d = new Date();
  d.setUTCHours(6, 0, 0, 0);
  while (d.getTime() < Date.now() + 3600_000) d.setUTCDate(d.getUTCDate() + 1);
  return d;
})();
const NIGHT = new Date(DAY.getTime() + 12 * 3600_000);
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

const KEYS = ["outboundRedialEnabled", "outboundRedialClientFirst", "outboundRedialDailyMax", "workHoursStart", "workHoursEnd", "missedCallRedialEnabled", "companyDaysOff", "companyHolidays"] as const;
let saved: Record<string, unknown> | null = null;
let agentId = "";
let agentExt = "";
const madeAgents: string[] = [];
const madeClients: string[] = [];
const setSettings = (data: Record<string, unknown>) => prisma.settings.update({ where: { id: "singleton" }, data });

async function client(assignedAgentId: string | null = agentId) {
  const c = await prisma.client.create({
    data: { fullName: `Автодозвон ${stamp}-${++seq}`, phone: `+99290${stamp}${String(seq).padStart(2, "0")}`, source: "PHONE_CALL", assignedAgentId },
  });
  madeClients.push(c.id);
  return c;
}
const rowFor = (clientId: string) => prisma.outboundRedial.findFirst({ where: { clientId }, orderBy: { createdAt: "desc" } });
async function dueRow(c: { id: string; phone: string }, data: Record<string, unknown> = {}) {
  return prisma.outboundRedial.create({ data: { clientId: c.id, agentId, phone: c.phone, nextAttemptAt: min(DAY, -1), ...data } });
}
const taskOf = (clientId: string) =>
  prisma.interaction.findFirst({ where: { clientId, autoTaskKind: "no_answer_retry", completedAt: null, nextAction: { not: null } } });

beforeAll(async () => {
  const row = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  saved = Object.fromEntries(KEYS.map((k) => [k, (row as Record<string, unknown>)[k]]));
  const base = await reserveExtensionBase(2);
  const agent = await prisma.agent.create({
    data: { fullName: `Агент автодозвон ${stamp}`, phone: `+99298${stamp}01`, role: "AGENT", passwordHash: "x", sipExtension: String(base) },
  });
  agentId = agent.id;
  agentExt = String(base);
  madeAgents.push(agent.id);
});

beforeEach(async () => {
  resetOutboundRedialMemory();
  dialMock.mockReset();
  dialMock.mockResolvedValue({ outcome: "connected", interactionId: null });
  clientFirstMock.mockReset();
  clientFirstMock.mockResolvedValue({ outcome: "started", interactionId: null });
  robotReadyMock.mockReset();
  robotReadyMock.mockResolvedValue(true);
  readinessMock.mockReset();
  readinessMock.mockResolvedValue({ robotReady: true, connectRoute: "present", promptsReady: true, agentReachable: true });
  endpointsMock.mockReset();
  endpointsMock.mockResolvedValue([{ resource: agentExt, state: "online" }]);
  await prisma.outboundRedial.deleteMany({});
  await prisma.missedCallRedial.deleteMany({ where: { phone: { startsWith: "+99290" } } });
  resetCalls();
  await setSettings({
    outboundRedialEnabled: true,
    outboundRedialClientFirst: false,
    outboundRedialDailyMax: 3,
    workHoursStart: "09:30",
    workHoursEnd: "18:00",
    missedCallRedialEnabled: false,
    companyDaysOff: [],
    companyHolidays: [],
  });
  await prisma.agent.update({ where: { id: agentId }, data: { weeklyDaysOff: [] } });
});

afterEach(() => endOrigination(agentId));

afterAll(async () => {
  await prisma.outboundRedial.deleteMany({});
  await prisma.missedCallRedial.deleteMany({ where: { phone: { startsWith: "+99290" } } });
  if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.incomingCall.deleteMany({ where: { phone: { startsWith: "+99290" } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: madeClients } } });
  await prisma.client.deleteMany({ where: { id: { in: madeClients } } });
  await prisma.agent.deleteMany({ where: { id: { in: madeAgents } } });
  await prisma.$disconnect();
});

describe("задача агенту и рубильник", () => {
  it("выключено: прежняя задача «попытка N из 3», очереди нет", async () => {
    await setSettings({ outboundRedialEnabled: false });
    const c = await client();
    const step = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "NOANSWER" });
    expect(step.redial).toBeNull();
    expect(step.nextAction).toMatch(/попытка 1 из/);
  });
  it("включено: «CRM перезвонит сама в ЧЧ:ММ», без «попытка N из 3»", async () => {
    const c = await client();
    const step = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "NOANSWER" });
    expect(step.redial?.step.kind).toBe("call");
    expect(step.nextAction).toBe("CRM перезвонит сама в 11:30");
    expect(step.nextAction).not.toMatch(/попытка/);
  });
  it("иностранный номер: подсказка про WhatsApp, очередь не растёт", async () => {
    const c = await client();
    await prisma.client.update({ where: { id: c.id }, data: { phone: "+79161234567" } });
    const step = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "NOANSWER" });
    expect(step.nextAction).toContain("WhatsApp");
    await enqueueOutboundRedial(c.id, step.redial!);
    expect(await rowFor(c.id)).toBeNull();
  });
  it("у клиента нет агента с внутренним номером: прежняя задача", async () => {
    const c = await client(null);
    const step = await planNoAnswerStep(c.id, DAY, { dialStatus: "BUSY" });
    expect(step.redial).toBeNull();
  });
  it("одна очередь на клиента: второй недозвон обновляет, не плодит", async () => {
    const c = await client();
    const a = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "BUSY" });
    await enqueueOutboundRedial(c.id, a.redial!);
    const b = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "CHANUNAVAIL" });
    await enqueueOutboundRedial(c.id, b.redial!);
    const rows = await prisma.outboundRedial.findMany({ where: { clientId: c.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe("CHANUNAVAIL");
    expect(rows[0].agentId).toBe(agentId);
  });
});

describe("звонок: сначала агент", () => {
  it.each([false, true])("после PATCH старый номер не набирается, сначала клиент = %s", async (clientFirst) => {
    const { app } = await import("../src/app.js");
    const { signAccessToken } = await import("../src/auth/jwt.js");
    const { default: request } = await import("supertest");
    const director = await prisma.agent.create({ data: {
      fullName: "Тест правки", role: "DIRECTOR", passwordHash: "x", phone: `+99297${stamp}0${Number(clientFirst)}`,
    } });
    madeAgents.push(director.id);
    await setSettings({ outboundRedialClientFirst: clientFirst });
    const c = await client();
    await dueRow(c);
    const token = signAccessToken({ sub: director.id, role: "DIRECTOR" });
    await request(app).patch(`/api/v1/clients/${c.id}`).set("Authorization", `Bearer ${token}`)
      .send({ phone: c.phone.replace("+99290", "+99292") }).expect(200);
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect(clientFirstMock).not.toHaveBeenCalled();
    expect(await rowFor(c.id)).toMatchObject({ closedReason: "phone_changed", attempts: 0 });
    expect((await taskOf(c.id))?.nextAction).toContain("Номер изменился");
  });

  it.each(["extraPhones", "whatsappPhone"])("номер остался в %s", async field => {
    const c = await client();
    await dueRow(c);
    const other = c.phone.replace("+99290", "+99292");
    await prisma.client.update({ where: { id: c.id }, data: {
      phone: other, ...(field === "extraPhones" ? { extraPhones: [c.phone] } : { whatsappPhone: c.phone }),
    } });
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(dialMock.mock.calls[0][0].phone).toBe(c.phone);
  });

  it("звонит агенту этого клиента (не дежурному), с пометкой автодозвона", async () => {
    const c = await client();
    const row = await dueRow(c);
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(dialMock).toHaveBeenCalledTimes(1);
    const arg = dialMock.mock.calls[0][0];
    expect(arg.operator.id).toBe(agentId);
    expect(arg.phone).toBe(c.phone);
    expect(arg.redial).toBe(true);
    expect(arg.outboundRedialId).toBe(row.id);
    const after = await rowFor(c.id);
    expect(after).toMatchObject({ attempts: 1, mode: "agent_first", lastOutcome: null, dayCalls: 1 });
  });
  it("рубильник выключен: не звонит", async () => {
    await setSettings({ outboundRedialEnabled: false });
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("disabled");
    expect(dialMock).not.toHaveBeenCalled();
  });
  it("ночью не звонит: переносит на утро", async () => {
    const c = await client();
    await dueRow(c, { nextAttemptAt: min(NIGHT, -1) });
    expect(await runOutboundRedialTick(NIGHT)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.nextAttemptAt.getTime()).toBeGreaterThan(NIGHT.getTime());
  });
  it("агент в разговоре (бронь): не звонит и не тратит попытку", async () => {
    const c = await client();
    await dueRow(c);
    expect(beginOrigination(agentId)).toBe(true);
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.attempts).toBe(0);
  });
  it("суточный предел: после двух звонков за день серия закрыта, на завтра не переносим", async () => {
    const c = await client();
    await dueRow(c, { dayKey: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dushanbe" }).format(DAY), dayCalls: 2 });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "daily_limit" });
  });
  it("звонки по пропущенным входят в суточный предел клиента", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.missedCallRedial.create({
      data: { phone: c.phone, clientId: c.id, attempts: 2, status: "gave_up", lastAttemptAt: min(DAY, -60), nextAttemptAt: min(DAY, -60) },
    });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "daily_limit" });
  });
  it("два набора по серии уже были: третьего нет, агенту задача", async () => {
    const c = await client();
    await dueRow(c, { attempts: 1, agentNoPickups: 1, lastAttemptAt: min(DAY, -40), settledAt: min(DAY, -35), lastOutcome: "no_answer" });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "whatsapp_exhausted" });
    expect((await taskOf(c.id))?.nextAction).toContain("позвоните сами");
  });
  it("клиент уже поговорил с кем-то: закрываем без звонка и снимаем задачу", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", callAttempt: "TALKED", notes: "x" } });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.closedReason).toBe("talked_meanwhile");
  });
  it("клиент сам написал: серия закрыта, не звоним", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.client.update({ where: { id: c.id }, data: { lastClientMessageAt: new Date(Date.now() + 1000) } });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.closedReason).toBe("client_wrote");
  });
  it("клиент сам позвонил (ответили или нет): серия закрыта, не звоним поверх", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.incomingCall.create({ data: { channelId: `outbound-${stamp}-${seq}`, phone: c.phone, startedAt: new Date(Date.now() + 1000), answered: false } });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.closedReason).toBe("client_called_missed");
  });
  it("агент сам закрыл задачу «перезвонить»: серия закрыта", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({
      data: { actorKind: "AGENT", agentId, clientId: c.id, type: "SYSTEM", notes: "x", autoTaskKind: "no_answer_retry", completedAt: new Date(Date.now() + 1000) },
    });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await rowFor(c.id))!.closedReason).toBe("agent_handled");
  });
  it("нет агента с внутренним номером: серия закрыта, агенту задача", async () => {
    const c = await client(null);
    await dueRow(c, { agentId: "00000000-0000-0000-0000-000000000000" });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await rowFor(c.id))!.closedReason).toBe("no_agent");
  });
});

describe("порядок: сначала клиент", () => {
  beforeEach(() => setSettings({ outboundRedialClientFirst: true }));
  it("агент в сети и свободен, робот готов: набирает робот, агенту не звонят", async () => {
    const c = await client();
    await dueRow(c);
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).toHaveBeenCalledTimes(1);
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.mode).toBe("client_first");
  });
  it("на станции нет пути royalhome-redial-connect: сначала агент, как сегодня, причина в журнале", async () => {
    readinessMock.mockResolvedValue({ robotReady: true, connectRoute: "missing", promptsReady: false, agentReachable: false });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const c = await client();
    await dueRow(c);
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).not.toHaveBeenCalled();
    expect(dialMock).toHaveBeenCalledTimes(1);
    expect((await rowFor(c.id))!.mode).toBe("agent_first");
    const lines = log.mock.calls.map((a) => String(a[0])).filter((l) => l.startsWith("[автодозвон]"));
    log.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("royalhome-redial-connect");
  });
  it("станция не ответила, установлен ли путь: сначала агент", async () => {
    readinessMock.mockResolvedValue({ robotReady: true, connectRoute: "unknown", promptsReady: false, agentReachable: false });
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).not.toHaveBeenCalled();
  });
  it("путь есть, но станция ещё не скачала фразы («нажмите один», «перезвонит»): сначала агент, причина в журнале", async () => {
    readinessMock.mockResolvedValue({ robotReady: true, connectRoute: "present", promptsReady: false, agentReachable: false });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    const lines = log.mock.calls.map((a) => String(a[0])).filter((l) => l.startsWith("[автодозвон]"));
    log.mockRestore();
    expect(clientFirstMock).not.toHaveBeenCalled();
    expect(lines).toEqual([expect.stringContaining("не скачала фразы")]);
  });
  it("агенту некуда звонить: сначала агент", async () => {
    readinessMock.mockResolvedValue({ robotReady: true, connectRoute: "present", promptsReady: true, agentReachable: false });
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).not.toHaveBeenCalled();
  });
  it("проверка готовности упала: сначала агент", async () => {
    readinessMock.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "warn").mockImplementationOnce(() => {});
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).not.toHaveBeenCalled();
  });
  it("рубильник выключен: готовность станции даже не спрашиваем", async () => {
    await setSettings({ outboundRedialClientFirst: false });
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(readinessMock).not.toHaveBeenCalled();
  });
  it("робот отказал до набора: запасной путь, сначала агент, попытка не потеряна", async () => {
    clientFirstMock.mockResolvedValue({ outcome: "refused", reason: "линия занята" });
    const c = await client();
    await dueRow(c);
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(dialMock).toHaveBeenCalledTimes(1);
    expect((await rowFor(c.id))!.mode).toBe("agent_first");
  });
});

describe("итоги попыток", () => {
  async function dialedRow(reason: string, extra: Record<string, unknown> = {}) {
    const c = await client();
    const row = await dueRow(c, { reason, attempts: 1, lastAttemptAt: min(DAY, -5), mode: "agent_first", ...extra });
    return { c, row };
  }
  it("повтор переносит задачу и сохраняет заметку агента", async () => {
    const { c, row } = await dialedRow("NOANSWER");
    const notes = `Уточнить цену ${row.id}`;
    const original = await prisma.interaction.create({ data: {
      clientId: c.id, agentId, actorKind: "AGENT", type: "CALL", outcome: "NO_ANSWER", notes,
      nextAction: "Перезвонить", nextActionDate: DAY, autoTaskKind: "no_answer_retry",
    } });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "no_answer", dialStatus: "NOANSWER" });
    await runOutboundRedialTick(DAY);
    expect(await taskOf(c.id)).toMatchObject({ id: original.id, notes, nextActionDate: min(row.lastAttemptAt!, 120) });
  });

  it("клиент не ответил: следующий звонок по паузам причины (не ответил: 2 часа), задача обновлена", async () => {
    const { c, row } = await dialedRow("NOANSWER");
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "no_answer", dialStatus: "NOANSWER" });
    await runOutboundRedialTick(DAY);
    const after = (await rowFor(c.id))!;
    expect(after.status).toBe("pending");
    expect(after.nextAttemptAt.getTime()).toBe(min(row.lastAttemptAt!, 120).getTime());
    expect((await taskOf(c.id))?.nextAction).toMatch(/^CRM перезвонит сама/);
  });
  it("серия исчерпана: закрываем и просим агента написать в WhatsApp", async () => {
    const { c, row } = await dialedRow("NOANSWER", { attempts: 2 });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "no_answer", dialStatus: "NOANSWER" });
    await runOutboundRedialTick(DAY);
    expect((await rowFor(c.id))).toMatchObject({ status: "gave_up", closedReason: "whatsapp_exhausted" });
    expect((await taskOf(c.id))?.nextAction).toContain("WhatsApp");
  });
  it("причина стала CONGESTION: звонить бесполезно, подсказка про WhatsApp", async () => {
    const { c, row } = await dialedRow("NOANSWER");
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "no_answer", dialStatus: "CONGESTION" });
    await runOutboundRedialTick(DAY);
    expect((await rowFor(c.id))!.closedReason).toBe("whatsapp_network");
  });
  it("дозвонились: серия закрыта, висящая задача снята", async () => {
    const { c, row } = await dialedRow("NOANSWER");
    await prisma.interaction.create({
      data: { actorKind: "AGENT", agentId, clientId: c.id, type: "SYSTEM", notes: "старая", nextAction: "CRM перезвонит сама в 11:00", nextActionDate: DAY, autoTaskKind: "no_answer_retry" },
    });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "answered" });
    await runOutboundRedialTick(DAY);
    expect((await rowFor(c.id))).toMatchObject({ status: "done", closedReason: "answered" });
    expect(await taskOf(c.id)).toBeNull();
  });
  it("агент не снял трубку: попытка клиента не потрачена, повтор через 10 минут", async () => {
    const { c, row } = await dialedRow("NOANSWER");
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "agent_no_pickup" });
    await runOutboundRedialTick(DAY);
    const after = (await rowFor(c.id))!;
    expect(after).toMatchObject({ status: "pending", attempts: 0, agentNoPickups: 1 });
    expect(after.nextAttemptAt.getTime()).toBe(min(DAY, 10).getTime());
  });
  it("агент молчит два раза: серию закрываем, звонить некому", async () => {
    const { c, row } = await dialedRow("NOANSWER", { agentNoPickups: 1 });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "agent_no_pickup" });
    await runOutboundRedialTick(DAY);
    expect((await rowFor(c.id))!.closedReason).toBe("agent_unreachable");
  });
  it("итог так и не пришёл за 15 минут: закрываем, вслепую не повторяем", async () => {
    const c = await client();
    await dueRow(c, { attempts: 1, lastAttemptAt: min(DAY, -20), nextAttemptAt: min(DAY, 5) });
    await runOutboundRedialTick(DAY);
    expect((await rowFor(c.id))!.closedReason).toBe("outcome_unseen");
    expect(dialMock).not.toHaveBeenCalled();
  });
});

/** Звонок через карту живых звонков, как его видит станция: недозвон клиенту. */
async function callNoAnswer(c: { id: string; shortId: number; fullName: string; phone: string }, channelId: string, extra: { interactionId: string; redial?: boolean; outboundRedialId?: string }) {
  trackCall({
    channelId,
    agentId,
    clientId: c.id,
    clientShortId: c.shortId,
    clientName: c.fullName,
    dialingTo: agentExt,
    agentExtension: agentExt,
    clientPhone: c.phone,
    ...extra,
  });
  applyStationDialResult(channelId, { status: "NOANSWER", answeredSeconds: null });
  await finishCall(channelId);
}

describe("серия целиком через finishCall (находка 1, 17.12)", () => {
  it("недозвон звонка автодозвона не гасит «CRM перезвонит сама»: серия идёт дальше, а не «агент сам занялся»", async () => {
    const c = await client();
    const first = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Звонок через CRM" } });
    await callNoAnswer(c, `or-a-${c.id}`, { interactionId: first.id });
    const row = await vi.waitFor(async () => {
      const r = await rowFor(c.id);
      expect(r).not.toBeNull();
      return r!;
    });
    expect((await taskOf(c.id))?.nextAction).toMatch(/^CRM перезвонит сама/);
    await new Promise((r) => setTimeout(r, 300)); // хуки первого звонка (closeStaleNextActions) отработали
    // Посторонняя задача клиента: её недозвон станции закрывает, по ней видно, что хук отработал.
    const other = await prisma.interaction.create({
      data: { actorKind: "AGENT", agentId, clientId: c.id, type: "SYSTEM", notes: "x", nextAction: "Отправить подборку", nextActionDate: new Date() },
    });

    const t1 = new Date(row.nextAttemptAt.getTime() + 1000);
    expect(await runOutboundRedialTick(t1)).toBe("dialed");
    const redialCall = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Автодозвон по недозвону: x" } });
    await callNoAnswer(c, `or-b-${c.id}`, { interactionId: redialCall.id, redial: true, outboundRedialId: row.id });
    await vi.waitFor(async () => {
      expect((await prisma.interaction.findUniqueOrThrow({ where: { id: other.id } })).completedAt).not.toBeNull();
      expect((await rowFor(c.id))!.lastOutcome).toBe("no_answer");
    });
    expect((await taskOf(c.id))?.nextAction).toMatch(/^CRM перезвонит сама/);

    await runOutboundRedialTick(new Date(t1.getTime() + 60_000));
    const settled = (await rowFor(c.id))!;
    expect(settled.status).toBe("pending");
    expect(await runOutboundRedialTick(new Date(settled.nextAttemptAt.getTime() + 1000))).toBe("dialed");
    expect(dialMock).toHaveBeenCalledTimes(2);
    expect((await rowFor(c.id))!.status).toBe("pending");
  });

  it("второй недозвон агента продлевает старую задачу, и её не гасит тот же звонок (класс 18.11 у исходящих)", async () => {
    await setSettings({ outboundRedialEnabled: false });
    const c = await client();
    const a = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Звонок через CRM" } });
    await callNoAnswer(c, `or-c-${c.id}`, { interactionId: a.id });
    await vi.waitFor(async () => expect(await taskOf(c.id)).not.toBeNull());
    await new Promise((r) => setTimeout(r, 300));
    const b = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Звонок через CRM" } });
    await callNoAnswer(c, `or-d-${c.id}`, { interactionId: b.id });
    await vi.waitFor(async () => expect((await prisma.interaction.findUniqueOrThrow({ where: { id: b.id } })).callAttempt).toBe("NO_ANSWER"));
    await new Promise((r) => setTimeout(r, 300));
    expect((await taskOf(c.id))?.nextAction).toMatch(/попытка 2 из/);
  });
});

describe("сначала клиент: итог робота (находка 2)", () => {
  it("дозвонились только при переводе; клиент ответил без перевода: ждёт звонка агента", () => {
    expect(outcomeFromRobotResult({ clientSpoke: true, transferred: true })).toBe("transferred");
    expect(outcomeFromRobotResult({ clientSpoke: true, transferred: false })).toBe("client_waiting");
    expect(outcomeFromRobotResult({ clientSpoke: false })).toBe("no_answer");
  });
  it("робот уже пытался соединить, перевод не вышел, клиент молчал: ему обещали «перезвонит» — не набираем снова (ревью 19.12, п.5)", () => {
    expect(outcomeFromRobotResult({ clientSpoke: false, transferred: false }, true)).toBe("client_waiting");
  });
  it("client_waiting: серия закрыта, агенту задача перезвонить сейчас", async () => {
    const c = await client();
    const row = await dueRow(c, { attempts: 1, lastAttemptAt: min(DAY, -5), mode: "client_first" });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "client_waiting" });
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "robot_not_transferred" });
    expect((await taskOf(c.id))?.nextAction).toContain("ждёт вашего звонка");
  });
  it("передан агенту, разговора не видно: задача «если не поговорили, перезвоните»", async () => {
    const c = await client();
    const row = await dueRow(c, { attempts: 1, lastAttemptAt: min(DAY, -5), mode: "client_first" });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "transferred" });
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "done", closedReason: "transferred_unconfirmed" });
    expect((await taskOf(c.id))?.nextAction).toContain("если не поговорили");
  });
  it("пока робот ведёт клиента к агенту, тик не набирает этому агенту другого клиента", async () => {
    await setSettings({ outboundRedialClientFirst: true });
    const a = await client();
    const b = await client();
    await dueRow(a, { nextAttemptAt: min(DAY, -2) });
    await dueRow(b, { nextAttemptAt: min(DAY, -1) });
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(await runOutboundRedialTick(min(DAY, 1))).toBe("postponed");
    expect(clientFirstMock).toHaveBeenCalledTimes(1);
    expect(dialMock).not.toHaveBeenCalled();
  });
});

describe("серия останавливается (находка 4)", () => {
  it("агент записал разговор руками (звонил со своего телефона): не звоним", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", outcome: "WAITING_CALL", notes: "поговорили по WhatsApp" } });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await rowFor(c.id))!.closedReason).toBe("talked_meanwhile");
    expect(dialMock).not.toHaveBeenCalled();
  });
  it("ручная запись «не ответил» серию не останавливает", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", outcome: "NO_ANSWER", notes: "не взял" } });
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
  });
  it("клиент позвонил с другого своего номера (та же карточка): не звоним поверх", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.incomingCall.create({
      data: { channelId: `outbound-other-${stamp}-${seq}`, phone: `+99290${stamp}99`, clientId: c.id, startedAt: new Date(Date.now() + 1000), answered: true },
    });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await rowFor(c.id))!.closedReason).toBe("client_called_back");
  });
});

describe("две очереди не звонят одному клиенту (находка 5)", () => {
  it("у клиента живая очередь пропущенных: автодозвон ждёт, попытку не тратит", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.missedCallRedial.create({ data: { phone: c.phone, clientId: c.id, nextAttemptAt: min(DAY, 60) } });
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    const after = (await rowFor(c.id))!;
    expect(after.attempts).toBe(0);
    expect(after.nextAttemptAt.getTime()).toBeGreaterThan(DAY.getTime());
  });
  it("автодозвон только что звонил: очередь пропущенных не набирает поверх", async () => {
    await setSettings({ missedCallRedialEnabled: true });
    const c = await client();
    await prisma.outboundRedial.create({ data: { clientId: c.id, agentId, phone: c.phone, nextAttemptAt: min(DAY, 30), lastAttemptAt: min(DAY, -2), attempts: 1 } });
    const missed = await prisma.missedCallRedial.create({ data: { phone: c.phone, clientId: c.id, nextAttemptAt: min(DAY, -1) } });
    expect(await runMissedCallRedialTick(DAY)).toBe("cross_queue");
    const after = await prisma.missedCallRedial.findUniqueOrThrow({ where: { id: missed.id } });
    expect(after.attempts).toBe(0);
    expect(after.nextAttemptAt.getTime()).toBeGreaterThan(DAY.getTime());
  });
});

describe("задача и очередь в связке (находка 6)", () => {
  it("рубильник выключили посреди серии: задача больше не обещает звонок станции", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({
      data: { actorKind: "AGENT", agentId, clientId: c.id, type: "SYSTEM", notes: "x", nextAction: "CRM перезвонит сама в 11:30", nextActionDate: DAY, autoTaskKind: "no_answer_retry" },
    });
    await setSettings({ outboundRedialEnabled: false });
    expect(await runOutboundRedialTick(DAY)).toBe("disabled");
    expect(await rowFor(c.id)).toMatchObject({ status: "skipped", closedReason: "switched_off" });
    expect((await taskOf(c.id))?.nextAction).toBe(REDIAL_FALLBACK_TASK_TEXT);
  });
  it("очередь не встала: обещание в задаче заменено на «перезвоните сами»", async () => {
    const c = await client();
    const step = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "NOANSWER" });
    await prisma.interaction.create({
      data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "x", nextAction: step.nextAction, nextActionDate: step.nextActionDate, autoTaskKind: "no_answer_retry" },
    });
    const spy = vi.spyOn(prisma.outboundRedial, "findFirst").mockRejectedValueOnce(new Error("база недоступна"));
    try {
      expect(await enqueueOutboundRedial(c.id, step.redial!)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(await rowFor(c.id)).toBeNull();
    expect((await taskOf(c.id))?.nextAction).toBe(REDIAL_FALLBACK_TASK_TEXT);
  });
});

describe("автоответчик после разговора не заводит новую серию (находка 7)", () => {
  it("серия сегодня кончилась разговором: недозвон из разбора записи даёт прежнюю задачу, без автодозвона", async () => {
    const c = await client();
    await prisma.outboundRedial.create({
      data: { clientId: c.id, agentId, phone: c.phone, nextAttemptAt: DAY, status: "done", closedReason: "answered", settledAt: new Date() },
    });
    const fromAi = await planNoAnswerStep(c.id, new Date(), { agentId, source: "ai_outcome" });
    expect(fromAi.redial).toBeNull();
    const fromCall = await planNoAnswerStep(c.id, DAY, { agentId, dialStatus: "NOANSWER", source: "call" });
    expect(fromCall.redial).not.toBeNull();
  });
});

describe("слияние карточек (находка 8)", () => {
  it("живые строки обеих карточек: строка дубля закрыта, все строки у основной, индекс не ломается", async () => {
    const primary = await client();
    const duplicate = await client();
    const pRow = await dueRow(primary);
    const dRow = await dueRow(duplicate);
    await mergeClients(primary.id, duplicate.id, agentId, "тест: автодозвон при слиянии");
    expect(await prisma.outboundRedial.findUniqueOrThrow({ where: { id: pRow.id } })).toMatchObject({ clientId: primary.id, status: "pending" });
    expect(await prisma.outboundRedial.findUniqueOrThrow({ where: { id: dRow.id } })).toMatchObject({ clientId: primary.id, status: "skipped", closedReason: "merged" });
  });
});

describe("гонка итога и записи попытки (находка 9)", () => {
  it("итог пришёл раньше, чем вернулся набор: не стирается", async () => {
    const c = await client();
    const row = await dueRow(c);
    dialMock.mockImplementationOnce(async () => {
      await recordOutboundRedialOutcome({ redialId: row.id, outcome: "agent_no_pickup" });
      return { outcome: "connected", interactionId: null };
    });
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect((await rowFor(c.id))!.lastOutcome).toBe("agent_no_pickup");
  });
  it("агент ещё говорит дольше 15 минут: серию «итог не виден» не закрываем", async () => {
    const c = await client();
    await dueRow(c, { attempts: 1, lastAttemptAt: min(DAY, -20), nextAttemptAt: min(DAY, 5) });
    trackCall({ channelId: `or-live-${c.id}`, agentId, clientId: c.id, clientShortId: c.shortId, clientName: c.fullName, dialingTo: agentExt });
    await runOutboundRedialTick(DAY);
    expect((await rowFor(c.id))!.status).toBe("pending");
  });
});

/** Открытая задача-обещание агенту, как её ставит план. */
const promiseTask = (c: { id: string }, at: Date = DAY, text = "CRM перезвонит сама в 11:00") =>
  prisma.interaction.create({
    data: { actorKind: "SYSTEM", clientId: c.id, type: "SYSTEM", notes: text, nextAction: text, nextActionDate: at, autoTaskKind: "no_answer_retry" },
  });
const dayKeyOf = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dushanbe" }).format(d);
/** 09:30 по Душанбе (04:30Z) через `days` суток после дня DAY. */
const morningAfter = (days: number) => new Date(DAY.getTime() + days * 24 * 3600_000 - 90 * 60_000);

describe("выходные и праздники (второе ревью 17.12, п.1)", () => {
  it("личный выходной агента: не звонит, переносит на его рабочий день, задача говорит когда", async () => {
    await prisma.agent.update({ where: { id: agentId }, data: { weeklyDaysOff: [dushanbeWeekday(DAY)] } });
    const c = await client();
    await dueRow(c);
    await promiseTask(c);
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.nextAttemptAt).toEqual(morningAfter(1));
    expect((await taskOf(c.id))?.nextAction).toBe("CRM перезвонит сама завтра в 09:30");
  });
  it("праздник компании: не звонит, переносит на следующий рабочий день", async () => {
    await setSettings({ companyHolidays: [dayKeyOf(DAY)] });
    const c = await client();
    await dueRow(c);
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.nextAttemptAt).toEqual(morningAfter(1));
  });
  it("общий выходной: план недозвона сразу ставит звонок на следующий рабочий день", async () => {
    await setSettings({ companyDaysOff: [dushanbeWeekday(DAY)] });
    const c = await client();
    const step = await planNoAnswerStep(c.id, min(DAY, -120), { agentId, dialStatus: "NOANSWER" });
    expect(step.redial?.step).toEqual({ kind: "call", at: morningAfter(1) });
  });
  it("выходной агента завтра: вечерний недозвон переносится на послезавтра", async () => {
    await prisma.agent.update({ where: { id: agentId }, data: { weeklyDaysOff: [dushanbeWeekday(morningAfter(1))] } });
    const c = await client();
    // 17:50 по Душанбе + 30 минут: окно закрыто, завтра выходной агента
    const step = await planNoAnswerStep(c.id, min(DAY, 410), { agentId, dialStatus: "NOANSWER" });
    expect(step.redial?.step).toEqual({ kind: "call", at: morningAfter(2) });
  });
});

describe("чужие события не бросают серию (второе ревью 17.12, п.2)", () => {
  it("недозвон другой очереди посреди серии не гасит обещание: серия звонит дальше", async () => {
    const c = await client();
    await dueRow(c);
    const promise = await promiseTask(c);
    const other = await prisma.interaction.create({
      data: { actorKind: "AGENT", agentId, clientId: c.id, type: "SYSTEM", notes: "x", nextAction: "Отправить подборку", nextActionDate: new Date() },
    });
    // Звонок дежурного из очереди пропущенных: redial, но не автодозвон агента.
    const dutyCall = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Автоперезвон: x" } });
    await callNoAnswer(c, `or-duty-${c.id}`, { interactionId: dutyCall.id, redial: true });
    await vi.waitFor(async () => expect((await prisma.interaction.findUniqueOrThrow({ where: { id: other.id } })).completedAt).not.toBeNull());
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: promise.id } })).completedAt).toBeNull();
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
  });
  it("сообщение автоматики обещание не гасит, сообщение агента гасит, и серия встаёт как «агент сам занялся»", async () => {
    const c = await client();
    await dueRow(c);
    const promise = await promiseTask(c);
    await closeStaleNextActions(c.id);
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: promise.id } })).completedAt).toBeNull();
    await closeStaleNextActions(c.id, undefined, new Date(Date.now() + 1000), { includeRedialPromise: true });
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: promise.id } })).completedAt).not.toBeNull();
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await rowFor(c.id))!.closedReason).toBe("agent_handled");
  });
});

describe("«поговорили» по станции и по разбору (второе ревью 17.12, п.3)", () => {
  it("станция сказала «поговорили», разбор поставил «не ответил» (автоответчик): серия идёт", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", callAttempt: "TALKED", outcome: "NO_ANSWER", notes: "x" } });
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
  });
  it("робот передал, а «разговор» агента оказался автоответчиком: не «дозвонились»", async () => {
    const c = await client();
    // Попытка в реальном прошлом: запись звонка ниже создаётся «сейчас», после неё.
    const row = await dueRow(c, { attempts: 1, lastAttemptAt: new Date(Date.now() - 60_000), mode: "client_first" });
    await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", callAttempt: "TALKED", outcome: "NO_ANSWER", notes: "x" } });
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "transferred" });
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "done", closedReason: "transferred_unconfirmed" });
  });
});

describe("итог от разбора записи: одна задача (второе ревью 17.12, п.4)", () => {
  const candidate = (interactionId: string, clientId: string) => ({
    interactionId, agentId, clientId, transcriptLength: 5000, outcome: "NO_ANSWER", nextAction: null, showingAt: null, callbackAt: null, summary: "Автоответчик",
  });
  it("обещание уже висит: продлевается оно, запись звонка задачу не несёт", async () => {
    const c = await client();
    await promiseTask(c);
    const call = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", callAttempt: "TALKED", notes: "x" } });
    expect(await applyAiCallOutcome(candidate(call.id, c.id))).toBe(true);
    const open = await prisma.interaction.findMany({ where: { clientId: c.id, nextAction: { not: null }, completedAt: null } });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ autoTaskKind: "no_answer_retry" });
    expect(open[0].nextAction).toMatch(/^CRM перезвонит сама/);
    expect((await rowFor(c.id))?.status).toBe("pending");
  });
  it("задачи нет: её несёт сама запись звонка, с видом no_answer_retry", async () => {
    const c = await client();
    const call = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", callAttempt: "TALKED", notes: "x" } });
    expect(await applyAiCallOutcome(candidate(call.id, c.id))).toBe(true);
    const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
    expect(rec).toMatchObject({ autoTaskKind: "no_answer_retry", outcome: "NO_ANSWER" });
    expect(rec.nextAction).toMatch(/^CRM перезвонит сама/);
  });
});

describe("ручные записи агента (второе ревью 17.12, п.5)", () => {
  it("переписка или встреча с исходом останавливают серию, не только звонок", async () => {
    const c = await client();
    await dueRow(c);
    await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "MESSAGE", outcome: "WAITING_OPTIONS", notes: "договорились в WhatsApp" } });
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await rowFor(c.id))!.closedReason).toBe("talked_meanwhile");
  });
  it("агент назвал свой срок: серия закрыта сразу, обещание снято; без серии ничего не трогает", async () => {
    const c = await client();
    await dueRow(c);
    await promiseTask(c);
    expect(await closeOutboundRedialByAgent(c.id, "agent_scheduled")).toBe(true);
    expect(await rowFor(c.id)).toMatchObject({ status: "done", closedReason: "agent_scheduled" });
    expect(await taskOf(c.id)).toBeNull();
    const other = await client();
    const legacy = await promiseTask(other, DAY, "Перезвонить — клиент не ответил (попытка 1 из 3)");
    expect(await closeOutboundRedialByAgent(other.id, "agent_scheduled")).toBe(false);
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: legacy.id } })).completedAt).toBeNull();
  });
});

describe("переносы двигают время в задаче (второе ревью 17.12, п.6)", () => {
  it("суточный предел: обещание звонка в задаче заменяется на «позвоните сами»", async () => {
    const c = await client();
    await dueRow(c, { dayKey: dayKeyOf(DAY), dayCalls: 2 });
    await promiseTask(c);
    expect(await runOutboundRedialTick(DAY)).toBe("closed");
    expect((await taskOf(c.id))?.nextAction).toContain("позвоните сами");
  });
  it("агент не снял трубку: время в задаче +10 минут", async () => {
    const c = await client();
    const row = await dueRow(c, { reason: "NOANSWER", attempts: 1, lastAttemptAt: min(DAY, -5), mode: "agent_first" });
    await promiseTask(c);
    await recordOutboundRedialOutcome({ redialId: row.id, outcome: "agent_no_pickup" });
    await runOutboundRedialTick(DAY);
    expect((await taskOf(c.id))?.nextAction).toBe("CRM перезвонит сама в 11:10");
  });
  it("агент занят (+2 минуты): задачу не дёргаем", async () => {
    const c = await client();
    await dueRow(c);
    const promise = await promiseTask(c);
    expect(beginOrigination(agentId)).toBe(true);
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: promise.id } })).nextActionDate).toEqual(DAY);
  });
});

describe("захват строки перед набором (второе ревью 17.12, п.7)", () => {
  it("строку успели набрать между чтением и захватом: второй раз не набираем", async () => {
    const c = await client();
    const row = await dueRow(c);
    const original = prisma.outboundRedial.findMany.bind(prisma.outboundRedial);
    const spy = vi.spyOn(prisma.outboundRedial, "findMany").mockImplementation((async (args: { orderBy?: { nextAttemptAt?: string } }) => {
      const res = await original(args as never);
      if (args?.orderBy?.nextAttemptAt === "asc" && (res as Array<{ id: string }>).some((r) => r.id === row.id)) {
        await prisma.outboundRedial.update({ where: { id: row.id }, data: { attempts: 1, lastAttemptAt: new Date() } });
      }
      return res;
    }) as never);
    try {
      expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    } finally {
      spy.mockRestore();
    }
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.attempts).toBe(1);
  });
});
/**
 * Звонок «робот соединяет клиента с агентом» в общем учёте звонков (19.12.2026, robotConnect): разговор только по
 * кнопке 1 агента, ответ его трубки или автоответчика (DIALSTATUS=ANSWER плеча агента) разговором не считается.
 */
describe("сначала клиент: звонок робот → агент в карточке", () => {
  async function robotCall(c: { id: string; shortId: number; fullName: string; phone: string }, channelId: string) {
    const row = await dueRow(c, { attempts: 1, lastAttemptAt: new Date(Date.now() - 60_000), mode: "client_first" });
    const call = await prisma.interaction.create({ data: { actorKind: "AGENT", agentId, clientId: c.id, type: "CALL", notes: "Автодозвон: робот соединил клиента с агентом: звоним" } });
    trackCall({
      channelId,
      agentId,
      clientId: c.id,
      clientShortId: c.shortId,
      clientName: c.fullName,
      dialingTo: "900000000",
      interactionId: call.id,
      agentExtension: agentExt,
      clientPhone: c.phone,
      redial: true,
      outboundRedialId: row.id,
      robotConnect: true,
    });
    return { row, call };
  }
  const varset = (channelId: string, variable: string, value: string) =>
    handleAriEvent({ type: "ChannelVarset", channel: { id: channelId }, variable, value } as never);
  const destroyed = (channelId: string) => handleAriEvent({ type: "ChannelDestroyed", channel: { id: channelId } } as never);

  const stasisEnd = (channelId: string) => handleAriEvent({ type: "StasisEnd", channel: { id: channelId } } as never);

  it("клиента соединили с агентом после его 1: CALL «разговор» от соединения, серия закрыта", async () => {
    const c = await client();
    const ch = `rc-ok-${c.id}`;
    const { call } = await robotCall(c, ch);
    await varset(`local-${c.id};1`, REDIAL_ACK_VAR, ch);
    expect(getCall(ch)!.state).toBe("talking");
    getCall(ch)!.answeredAt = new Date(Date.now() - 42_000);
    await destroyed(ch);
    await vi.waitFor(async () => {
      const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
      expect(rec.callAttempt).toBe("TALKED");
      expect(rec.recordingDurationSec).toBeGreaterThanOrEqual(42);
      expect(rec.notes).toContain("разговор с агентом");
      expect((await rowFor(c.id))!.lastOutcome).toBe("answered");
    });
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "done", closedReason: "answered" });
  });

  it("StasisEnd канала клиента после trackCall (робот отдал его диалплану) звонок НЕ закрывает (ревью 19.12, п.1)", async () => {
    const c = await client();
    const ch = `rc-se-${c.id}`;
    const { call } = await robotCall(c, ch);
    await stasisEnd(ch);
    expect(getCall(ch)!.state).not.toBe("ended");
    await varset(`local-${c.id};1`, REDIAL_ACK_VAR, ch);
    expect(getCall(ch)!.answeredAt).toBeInstanceOf(Date);
    await destroyed(ch);
    await vi.waitFor(async () => {
      expect((await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } })).callAttempt).toBe("TALKED");
    });
  });

  it("автоответчик агента (ANSWER его плеча), 1 нет, клиенту сказали фразу: не разговор, задача, роботом не звоним", async () => {
    const c = await client();
    const ch = `rc-vm-${c.id}`;
    const { call } = await robotCall(c, ch);
    await handleAriEvent({ type: "Dial", caller: { id: ch }, peer: { id: `agent-leg-${c.id}` }, dialstring: "Local/agent@royalhome-redial-confirm/n", dialstatus: "ANSWER" } as never);
    await varset(ch, "DIALSTATUS", "NOANSWER");
    await varset(ch, REDIAL_STAGE_VAR, "missed");
    await varset(ch, REDIAL_STAGE_VAR, "said");
    expect(getCall(ch)!.answeredAt).toBeUndefined();
    await destroyed(ch);
    await vi.waitFor(async () => {
      const rec = await prisma.interaction.findUniqueOrThrow({ where: { id: call.id } });
      expect(rec.callAttempt).toBe("AGENT_NO_PICKUP");
      expect(rec.notes).toContain("клиенту сказали, что вы перезвоните");
      expect((await rowFor(c.id))!.lastOutcome).toBe("client_waiting");
    });
    await runOutboundRedialTick(DAY);
    expect(await rowFor(c.id)).toMatchObject({ status: "gave_up", closedReason: "robot_not_transferred" });
    expect((await taskOf(c.id))?.nextAction).toContain("ждёт вашего звонка");
    expect(clientFirstMock).not.toHaveBeenCalled();
    expect(dialMock).not.toHaveBeenCalled();
  });

  it("итог честный: клиент не дослушал фразу / положил трубку, пока ждал — не «клиенту сказали» (ревью 19.12, п.7)", async () => {
    const a = await client();
    const chA = `rc-half-${a.id}`;
    const { call: callA } = await robotCall(a, chA);
    await varset(chA, REDIAL_STAGE_VAR, "missed");
    await destroyed(chA);
    const b = await client();
    const chB = `rc-wait-${b.id}`;
    const { call: callB } = await robotCall(b, chB);
    await destroyed(chB);
    await vi.waitFor(async () => {
      const recA = await prisma.interaction.findUniqueOrThrow({ where: { id: callA.id } });
      const recB = await prisma.interaction.findUniqueOrThrow({ where: { id: callB.id } });
      expect(recA.notes).toContain("не дослушав");
      expect(recB.notes).toContain("пока ждал соединения");
      for (const rec of [recA, recB]) expect(rec.notes).not.toContain("клиенту сказали");
      expect((await rowFor(a.id))!.lastOutcome).toBe("client_waiting");
      expect((await rowFor(b.id))!.lastOutcome).toBe("client_waiting");
    });
  });

  it("разговор считается с соединения, а не с ответа агента: без соединения «поговорили» не бывает (ревью 19.12, п.8)", async () => {
    const c = await client();
    const ch = `rc-early-${c.id}`;
    await robotCall(c, ch);
    // Агент снял и слушает подсказку: ни Dial/ANSWER его плеча, ни стадия не начинают разговор.
    await handleAriEvent({ type: "Dial", caller: { id: `local-${c.id};2` }, peer: { id: `agent-leg-${c.id}` }, dialstatus: "ANSWER" } as never);
    await varset(ch, REDIAL_STAGE_VAR, "missed");
    expect(getCall(ch)!.answeredAt).toBeUndefined();
    // Станция уже выбрала «не соединили»: запоздалое событие соединения разговором не становится.
    await varset(`local-${c.id};1`, REDIAL_ACK_VAR, ch);
    expect(getCall(ch)!.answeredAt).toBeUndefined();
  });

  it("пока идёт звонок робот → агент, агент занят: тик не набирает ему другого клиента", async () => {
    const c = await client();
    await robotCall(c, `rc-busy-${c.id}`);
    const other = await client();
    await dueRow(other);
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    expect(clientFirstMock).not.toHaveBeenCalled();
  });

  it("подтверждение чужого канала ничего не трогает", async () => {
    const c = await client();
    const ch = `rc-x-${c.id}`;
    await robotCall(c, ch);
    await varset(`agent-leg-${c.id}`, REDIAL_ACK_VAR, "no-such-channel");
    expect(getCall(ch)!.answeredAt).toBeUndefined();
  });
});
