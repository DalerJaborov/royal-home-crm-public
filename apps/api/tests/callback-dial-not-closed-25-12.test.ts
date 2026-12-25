import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { REDIAL_MAX_DIALS } from "@royal-home/shared";

/**
 * «ПЕРЕЗВОНИТЕ МНЕ» ЗАКРЫВАЕТ РАЗГОВОР, А НЕ ГУДОК (25.12.2026, аудит часть 5, №8). Станция принимала команду, просьба
 * закрывалась в тот же миг, а дежурный трубку не снял: клиент без звонка, плашка погашена, следа нет.
 */
const station = vi.hoisted(() => ({ ok: true, dials: 0 }));
vi.mock("../src/lib/telephony/ariClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/ariClient.js")>()),
  loadAriCredentials: async () => ({ url: "http://pbx.local", username: "crm", password: "x" }),
  loadAgentDialMode: async () => "desk",
  resolveAgentDialTarget: async () => ({ agentMobile: null }),
  // Без канала: в карту живых звонков набор не встаёт, итог ставит сам тест.
  originateCall: async () => { station.dials += 1; return station.ok ? { ok: true } : { ok: false, error: "station down" }; },
}));
const duty = vi.hoisted(() => ({ operator: null as null | { id: string; sipExtension: string; phone: string | null } }));
vi.mock("../src/lib/telephony/dutyOperator.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/dutyOperator.js")>()),
  loadDutyOperator: async () => duty.operator,
}));
vi.mock("../src/lib/workingHours.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/workingHours.js")>()),
  isWithinWorkingHours: async () => true,
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: async () => 1,
}));

const { prisma } = await import("../src/db.js");
const { autoConnectDueCallback, connectCallbackToOperator } = await import("../src/lib/telephony/callbackConnect.js");
const { closeSettledCallbackRequests } = await import("../src/lib/callbackRequests.js");

const RUN = `${Date.now()}`.slice(-7);
let operatorId = "";
let clientId = "";
let requestId = "";
const req = () => prisma.callbackRequest.findUniqueOrThrow({ where: { id: requestId } });
const settle = (callAttempt: string) => prisma.interaction.updateMany({ where: { clientId, type: "CALL", callAttempt: null }, data: { callAttempt } });
/** Пауза между наборами прошла. */
const rewind = async (minutes = 11) => {
  const at = new Date(Date.now() - minutes * 60_000);
  await prisma.callbackRequest.update({ where: { id: requestId }, data: { lastDialAt: at } });
  await prisma.interaction.updateMany({ where: { clientId }, data: { createdAt: at } });
};

beforeAll(async () => {
  operatorId = (await prisma.agent.create({ data: { fullName: `Дежурный ${RUN}`, phone: `+99290${RUN}`, role: "AGENT", passwordHash: "x", sipExtension: `9${RUN}` } })).id;
  duty.operator = { id: operatorId, sipExtension: `9${RUN}`, phone: null };
});
beforeEach(async () => {
  await prisma.callbackRequest.deleteMany({ where: { channel: "LIVE_VOICE" } });
  if (clientId) await prisma.interaction.deleteMany({ where: { clientId } });
  if (clientId) await prisma.client.deleteMany({ where: { id: clientId } });
  station.ok = true; station.dials = 0;
  clientId = (await prisma.client.create({ data: { fullName: `Просит звонок ${RUN}`, phone: `+99291${RUN}`, source: "PHONE_CALL" } })).id;
  requestId = (await prisma.callbackRequest.create({ data: { clientId, channel: "LIVE_VOICE", topic: `t-${RUN}`, requestedAt: new Date(Date.now() - 3_600_000) } })).id;
});
afterAll(async () => {
  await prisma.callbackRequest.deleteMany({ where: { topic: `t-${RUN}` } });
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.agent.deleteMany({ where: { id: operatorId } });
});

describe("Просьба о звонке закрывается итогом разговора", () => {
  it("дежурный не снял: просьба открыта, повтор не раньше паузы, всего не больше предела наборов", async () => {
    expect(await autoConnectDueCallback()).toBe("connected");
    // Пока станция звонит, закрывать нечего.
    await closeSettledCallbackRequests();
    expect(await req()).toMatchObject({ doneAt: null, dialAttempts: 1 });
    expect((await req()).lastDialAt).not.toBeNull();

    await settle("AGENT_NO_PICKUP");
    await closeSettledCallbackRequests();
    expect((await req()).doneAt).toBeNull();
    expect(await autoConnectDueCallback()).toBe("idle"); // пауза не прошла
    expect(await connectCallbackToOperator(requestId)).toBe("too_soon"); // и мимо тика тоже
    expect(station.dials).toBe(1);

    await rewind();
    expect(await autoConnectDueCallback()).toBe("connected");
    await settle("AGENT_NO_PICKUP");
    await rewind();
    expect(await autoConnectDueCallback()).toBe("idle");
    expect(station.dials).toBe(REDIAL_MAX_DIALS);
    expect((await req()).doneAt).toBeNull(); // ждёт человека в баннере
  });

  it("поговорили: просьбу закрывает тик, автор — звонивший, больше не набираем", async () => {
    await autoConnectDueCallback();
    await settle("TALKED");
    await closeSettledCallbackRequests();
    expect(await req()).toMatchObject({ doneById: operatorId });
    expect((await req()).doneAt).not.toBeNull();
    await rewind();
    expect(await autoConnectDueCallback()).toBe("idle");
    expect(station.dials).toBe(1);
  });

  it("итога нет (нет карточки или процесс перезапустился): вслепую второй раз не звоним, просьба остаётся человеку", async () => {
    await autoConnectDueCallback();
    await rewind(60);
    await closeSettledCallbackRequests();
    expect(await autoConnectDueCallback()).toBe("idle");
    expect((await req()).doneAt).toBeNull();

    await prisma.callbackRequest.update({ where: { id: requestId }, data: { clientId: null, phone: `+99292${RUN}`, lastDialAt: null, dialAttempts: 0 } });
    expect(await autoConnectDueCallback()).toBe("connected");
    await rewind(60);
    expect(await autoConnectDueCallback()).toBe("idle");
    expect(station.dials).toBe(2);
  });

  it("станция не приняла команду: предел не потрачен, повтор после паузы; два параллельных вызова набирают один раз", async () => {
    station.ok = false;
    expect(await autoConnectDueCallback()).toBe("failed");
    expect(await req()).toMatchObject({ doneAt: null, dialAttempts: 0 });
    expect(await autoConnectDueCallback()).toBe("idle");
    await rewind();
    station.ok = true; station.dials = 0;
    const both = await Promise.all([connectCallbackToOperator(requestId), connectCallbackToOperator(requestId)]);
    expect(both.filter((x) => x === "connected")).toHaveLength(1);
    expect(station.dials).toBe(1);
  });

  it("исчерпавшая попытки просьба не держит очередь за собой", async () => {
    await prisma.callbackRequest.update({ where: { id: requestId }, data: { dialAttempts: REDIAL_MAX_DIALS, lastDialAt: new Date(0) } });
    const next = await prisma.callbackRequest.create({ data: { channel: "LIVE_VOICE", phone: `+99293${RUN}`, topic: `t-${RUN}` } });
    expect(await autoConnectDueCallback()).toBe("connected");
    expect((await prisma.callbackRequest.findUniqueOrThrow({ where: { id: next.id } })).dialAttempts).toBe(1);
  });
});
