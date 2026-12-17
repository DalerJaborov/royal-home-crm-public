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
vi.mock("../src/lib/telephony/outboundRedialClientFirst.js", () => ({
  clientFirstRobotReady: () => robotReadyMock(),
  startClientFirstCall: (...args: unknown[]) => clientFirstMock(...args),
}));

const { prisma } = await import("../src/db.js");
const { planNoAnswerStep } = await import("../src/lib/noAnswerStreak.js");
const { enqueueOutboundRedial } = await import("../src/lib/telephony/outboundRedialQueue.js");
const { runOutboundRedialTick, resetOutboundRedialMemory } = await import("../src/lib/telephony/outboundRedial.js");
const { recordOutboundRedialOutcome } = await import("../src/lib/telephony/outboundRedialResult.js");
const { beginOrigination, endOrigination } = await import("../src/lib/telephony/callTracker.js");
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

const KEYS = ["outboundRedialEnabled", "outboundRedialClientFirst", "outboundRedialDailyMax", "workHoursStart", "workHoursEnd"] as const;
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
  endpointsMock.mockReset();
  endpointsMock.mockResolvedValue([{ resource: agentExt, state: "online" }]);
  await prisma.outboundRedial.deleteMany({});
  await setSettings({ outboundRedialEnabled: true, outboundRedialClientFirst: false, outboundRedialDailyMax: 3, workHoursStart: "09:30", workHoursEnd: "18:00" });
});

afterEach(() => endOrigination(agentId));

afterAll(async () => {
  await prisma.outboundRedial.deleteMany({});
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
  it("суточный предел: четвёртый звонок за день переносится на утро", async () => {
    const c = await client();
    await dueRow(c, { dayKey: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dushanbe" }).format(DAY), dayCalls: 3 });
    expect(await runOutboundRedialTick(DAY)).toBe("postponed");
    expect(dialMock).not.toHaveBeenCalled();
    expect((await rowFor(c.id))!.nextAttemptAt.getTime()).toBeGreaterThan(DAY.getTime());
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
  it("агент не в сети: сначала агент", async () => {
    endpointsMock.mockResolvedValue([{ resource: agentExt, state: "offline" }]);
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).not.toHaveBeenCalled();
    expect(dialMock).toHaveBeenCalledTimes(1);
  });
  it("робот отказал до набора: запасной путь, сначала агент, попытка не потеряна", async () => {
    clientFirstMock.mockResolvedValue({ outcome: "refused", reason: "линия занята" });
    const c = await client();
    await dueRow(c);
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(dialMock).toHaveBeenCalledTimes(1);
    expect((await rowFor(c.id))!.mode).toBe("agent_first");
  });
  it("станция не отвечает на список трубок: сначала агент", async () => {
    endpointsMock.mockRejectedValue(new Error("down"));
    await dueRow(await client());
    expect(await runOutboundRedialTick(DAY)).toBe("dialed");
    expect(clientFirstMock).not.toHaveBeenCalled();
  });
});

describe("итоги попыток", () => {
  async function dialedRow(reason: string, extra: Record<string, unknown> = {}) {
    const c = await client();
    const row = await dueRow(c, { reason, attempts: 1, lastAttemptAt: min(DAY, -5), mode: "agent_first", ...extra });
    return { c, row };
  }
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
  it("агент молчит три раза: серию закрываем, звонить некому", async () => {
    const { c, row } = await dialedRow("NOANSWER", { agentNoPickups: 2 });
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
