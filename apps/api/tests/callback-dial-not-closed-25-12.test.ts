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
  resolveAgentDialTarget: async () => ({ agentMobile: null, effectiveMode: "extension" }),
  originateCall: async () => {
    station.dials += 1;
    return station.ok ? { ok: true, channelId: `dial-${station.dials}` } : { ok: false, error: "station down" };
  },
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
const { autoConnectDueCallback, callbackDialAllowed, connectCallbackToOperator, handOverExhaustedCallbacks } = await import("../src/lib/telephony/callbackConnect.js");
const { closeReasonBeforeDial, resetMissedCallRedialMemory, runMissedCallRedialTick } = await import("../src/lib/telephony/missedCallRedial.js");
const { closeSettledCallbackRequests } = await import("../src/lib/callbackRequests.js");
const { finishCall, applyStationDialResult, resetCalls, activeCallFor, hasLiveCall, markCallCancelled } =
  await import("../src/lib/telephony/callTracker.js");
const { originateCallToClient } = await import("../src/routes/clients/communications.js");

const RUN = `${Date.now()}`.slice(-7);
let operatorId = "";
let clientId = "";
let requestId = "";
const req = () => prisma.callbackRequest.findUniqueOrThrow({ where: { id: requestId } });
async function settle(attempt: "AGENT_NO_PICKUP" | "TALKED") {
  const channel = `dial-${station.dials}`;
  if (attempt === "TALKED") applyStationDialResult(channel, { status: "ANSWER", answeredSeconds: 30 });
  const finished = await finishCall(channel);
  expect(finished?.interactionId).toBe((await req()).lastInteractionId);
  expect(await prisma.interaction.findUniqueOrThrow({ where: { id: finished!.interactionId! } })).toMatchObject({ callAttempt: attempt });
}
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
  resetCalls();
  await prisma.callbackRequest.deleteMany({ where: { channel: "LIVE_VOICE" } });
  if (clientId) await prisma.interaction.deleteMany({ where: { clientId } });
  if (clientId) await prisma.client.deleteMany({ where: { id: clientId } });
  station.ok = true; station.dials = 0;
  clientId = (await prisma.client.create({ data: { fullName: `Просит звонок ${RUN}`, phone: `+99291${RUN}`, source: "PHONE_CALL" } })).id;
  requestId = (await prisma.callbackRequest.create({ data: { clientId, channel: "LIVE_VOICE", topic: `t-${RUN}`, requestedAt: new Date(Date.now() - 3_600_000) } })).id;
});
afterAll(async () => {
  resetCalls();
  await prisma.missedCallRedial.deleteMany({ where: { phone: { endsWith: RUN } } });
  await prisma.callbackRequest.deleteMany({ where: { topic: `t-${RUN}` } });
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.agent.deleteMany({ where: { id: operatorId } });
});

describe("Просьба о звонке закрывается итогом разговора", () => {
  it("обычный набор до ответа агента не закрывает просьбу", async () => {
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect((await originateCallToClient(operatorId, client)).ok).toBe(true);
    await closeSettledCallbackRequests();
    expect((await req()).doneAt).toBeNull();
    const call = await finishCall("dial-1");
    expect(await prisma.interaction.findUniqueOrThrow({ where: { id: call!.interactionId! } })).toMatchObject({ callAttempt: "AGENT_NO_PICKUP" });
    await closeSettledCallbackRequests();
    expect((await req()).doneAt).toBeNull();
  });

  it("живой канал виден сразу после отбоя, третий набор запрещён", async () => {
    const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId } });
    expect((await originateCallToClient(operatorId, client)).ok).toBe(true);
    await finishCall("dial-1");
    expect((await originateCallToClient(operatorId, client)).ok).toBe(true);
    expect(hasLiveCall(operatorId)).toBe(true);
    expect(await originateCallToClient(operatorId, client)).toMatchObject({ ok: false, status: 409 });
    expect(station.dials).toBe(2);
    const live = activeCallFor(operatorId)!;
    expect(markCallCancelled(live.channelId)?.channelId).toBe("dial-2");
    await finishCall(live.channelId);
    expect(hasLiveCall(operatorId)).toBe(false);
  });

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
    resetCalls();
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

/**
 * ПРОСЬБА, ПО КОТОРОЙ СТАНЦИЯ БОЛЬШЕ НЕ ЗВОНИТ, НЕ ГЛУШИТ АВТОПЕРЕЗВОН (25.12.2026, ревью). Она оставалась открытой, и
 * клиенту, который звонил снова и не дозвонился, автоперезвон отказывал: «открыта просьба».
 */
describe("Исчерпанная просьба и автоперезвон пропущенным", () => {
  const missed = (data: Record<string, unknown> = {}) =>
    prisma.missedCallRedial.create({ data: { phone: `+99291${RUN}`, clientId, nextAttemptAt: new Date(Date.now() - 1000), ...data } });
  const tasks = () => prisma.interaction.count({ where: { clientId, autoTaskKind: "no_answer_retry", completedAt: null } });
  const attempt = (data: Record<string, unknown>) => prisma.callbackRequest.update({ where: { id: requestId }, data });
  const dialNote = async (callAttempt: string | null, minutesAgo: number) => {
    const row = await prisma.interaction.create({ data: {
      clientId, agentId: operatorId, type: "CALL", notes: "Итог станции", callAttempt,
      agentLeg: "extension", createdAt: new Date(Date.now() - minutesAgo * 60_000),
    } });
    await attempt({ lastInteractionId: row.id });
    return row;
  };
  beforeEach(async () => { await prisma.missedCallRedial.deleteMany({ where: { phone: { endsWith: RUN } } }); });

  it("пока наборы остались, просьба держит клиента; исчерпаны: автоперезвон свободен", async () => {
    const row = await missed();
    expect(await closeReasonBeforeDial(row)).toMatchObject({ reason: "open_callback_request" });
    await attempt({ dialAttempts: 1, lastDialAt: new Date(Date.now() - 30 * 60_000) });
    await dialNote("AGENT_NO_PICKUP", 30);
    expect(await closeReasonBeforeDial(row)).toMatchObject({ reason: "open_callback_request" });
    await attempt({ dialAttempts: REDIAL_MAX_DIALS });
    expect(await closeReasonBeforeDial(row)).toBeNull();
    expect((await req()).doneAt).toBeNull(); // людям она всё ещё видна
  });

  it("то же без карточки и после обрыва выкладкой: итога нет дольше срока ожидания", async () => {
    await attempt({ dialAttempts: 1, lastDialAt: new Date(Date.now() - 20 * 60_000) });
    await dialNote(null, 20); // процесс перезапустился посреди звонка
    expect(await closeReasonBeforeDial(await missed())).toBeNull();
    await prisma.missedCallRedial.deleteMany({ where: { phone: { endsWith: RUN } } });
    await attempt({ clientId: null, phone: `+99291${RUN}` });
    expect(await closeReasonBeforeDial(await missed({ clientId: null }))).toBeNull();
  });

  it("исчерпана: агенту одна задача «свяжитесь сами», второй проход её не повторяет", async () => {
    await attempt({ dialAttempts: 1, lastDialAt: new Date(Date.now() - 30 * 60_000) });
    await dialNote("AGENT_NO_PICKUP", 30);
    expect(await handOverExhaustedCallbacks()).toBe(0); // набор ещё остался
    await attempt({ dialAttempts: REDIAL_MAX_DIALS });
    expect(await handOverExhaustedCallbacks()).toBe(1);
    expect(await tasks()).toBe(1);
    await prisma.interaction.updateMany({ where: { clientId, autoTaskKind: "no_answer_retry" }, data: { completedAt: new Date() } });
    expect(await handOverExhaustedCallbacks()).toBe(0); // агент задачу закрыл, новой не будет
    expect(await tasks()).toBe(0);
    // Отданную человеку просьбу станция не набирает, что бы ни стало с её счётчиком.
    await attempt({ dialAttempts: 1 });
    expect(await autoConnectDueCallback()).toBe("idle");
    expect(await connectCallbackToOperator(requestId)).toBe("too_soon");
  });

  it("оба пути вместе: наборов не больше предела, второй очередью во время набора не звоним", async () => {
    const KEYS = ["missedCallRedialEnabled", "missedCallRedialDelays", "workHoursStart", "workHoursEnd"] as const;
    const before = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
    const others = await prisma.missedCallRedial.findMany({ where: { status: "pending" }, select: { id: true } });
    await prisma.missedCallRedial.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { status: "skipped" } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { missedCallRedialEnabled: true, missedCallRedialDelays: "5,30", workHoursStart: "00:00", workHoursEnd: "24:00" } });
    resetMissedCallRedialMemory();
    try {
      expect(await autoConnectDueCallback()).toBe("connected");
      const row = await missed();
      // Итога набора ещё нет: ни закрыть строку, ни набрать вторым звонком.
      expect(await runMissedCallRedialTick(new Date())).toBe("cross_queue");
      expect(await prisma.missedCallRedial.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "pending", attempts: 0 });
      await settle("AGENT_NO_PICKUP"); await rewind();
      expect(await autoConnectDueCallback()).toBe("connected");
      await settle("AGENT_NO_PICKUP"); await rewind();
      expect(station.dials).toBe(REDIAL_MAX_DIALS);
      expect(await autoConnectDueCallback()).toBe("idle");
      // Просьба своё отзвонила: дальше звонит только очередь пропущенных, и ровно один раз за проход.
      await prisma.missedCallRedial.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      expect(await runMissedCallRedialTick(new Date())).toBe("dialed");
      expect(await autoConnectDueCallback()).toBe("idle");
      expect(await runMissedCallRedialTick(new Date())).not.toBe("dialed");
      expect(station.dials).toBe(REDIAL_MAX_DIALS + 1);
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: Object.fromEntries(KEYS.map((k) => [k, before[k]])) });
      await prisma.missedCallRedial.updateMany({ where: { id: { in: others.map((r) => r.id) } }, data: { status: "pending" } });
    }
  });

  it("пауза десять минут не превращается в двадцать: проход чуть раньше срока набирает", async () => {
    const { id: lastInteractionId } = await dialNote("AGENT_NO_PICKUP", 10);
    const at = (seconds: number) => callbackDialAllowed({ clientId, lastInteractionId, dialAttempts: 1, lastDialAt: new Date(Date.now() - seconds * 1000) });
    expect(await at(9 * 60 + 58)).toBe(true);
    expect(await at(8 * 60)).toBe(false);
  });
});
