import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА — ПРАВКИ ПО НЕЗАВИСИМОМУ РЕВЬЮ (24.12.2026), на настоящем Postgres. Каждый тест — сценарий
 * поломки из ревью: на прежнем коде он красный.
 */
const feed = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/notifications.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/notifications.js")>()),
  notifyFeedOnly: (...args: unknown[]) => feed(...args),
}));

const { prisma } = await import("../src/db.js");
const mr = await import("../src/lib/mustReach.js");
const { MUST_REACH_TASK_KIND } = await import("../src/lib/mustReachTask.js");
const { upsertAutoTask } = await import("../src/lib/autoTasks.js");
const { closeStaleNextActions } = await import("../src/lib/nextActionAutoClose.js");
const { dushanbeInputToDate, dushanbeDateString } = await import("../src/lib/dushanbeTime.js");

const stamp = String(Date.now()).slice(-6);
let seq = 0;
let agentId = "";
let otherAgentId = "";
const createdClients: string[] = [];
const HOURS = { start: "09:00", end: "18:00" };
const DAY = 86_400_000;

async function client(extra: Record<string, unknown> = {}) {
  const c = await prisma.client.create({
    data: { fullName: `Клиент ревью ${stamp}-${++seq}`, phone: `+99294${stamp.slice(-4)}${String(seq).padStart(3, "0")}`, source: "WHATSAPP",
      assignedAgentId: agentId, ...extra },
  });
  createdClients.push(c.id);
  return c;
}
/** Карточка с открытой задачей «Дозвониться». */
async function withDuty(extra: Record<string, unknown> = {}) {
  const c = await client(extra);
  await mr.runMustReachTick();
  const d = await duty(c.id);
  expect(d).toMatchObject({ status: "open" });
  return { c, d: d! };
}
const auto = (subject = agentId) => ({ notes: "автозадача теста", actor: { kind: "system" as const, source: "test", subjectAgentId: subject } });
const duty = (clientId: string) => prisma.mustReachDuty.findFirst({ where: { clientId }, orderBy: { createdAt: "desc" } });
const task = async (clientId: string) => (await prisma.interaction.findFirst({ where: { clientId, autoTaskKind: MUST_REACH_TASK_KIND } }))!;
const setSwitch = (on: boolean) => prisma.settings.update({ where: { id: "singleton" },
  data: { mustReachEnabled: on, ...(on ? { mustReachSince: new Date() } : {}) } });

let savedSettings: Record<string, unknown> | null = null;
beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: `Агент ревью ${stamp}`, phone: `+99297${stamp.slice(-5)}01`, role: "AGENT", passwordHash: "x" } })).id;
  otherAgentId = (await prisma.agent.create({ data: { fullName: `Агент ревью-2 ${stamp}`, phone: `+99297${stamp.slice(-5)}02`, role: "AGENT", passwordHash: "x" } })).id;
  savedSettings = await prisma.settings.findUnique({ where: { id: "singleton" },
    select: { workHoursStart: true, workHoursEnd: true, companyDaysOff: true, mustReachEnabled: true, mustReachSince: true, outboundRedialEnabled: true } });
  const data = { workHoursStart: HOURS.start, workHoursEnd: HOURS.end, companyDaysOff: [0], mustReachEnabled: true,
    mustReachSince: new Date(), outboundRedialEnabled: false };
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
});
beforeEach(() => feed.mockClear());
afterAll(async () => {
  if (savedSettings) await prisma.settings.update({ where: { id: "singleton" }, data: savedSettings });
  await prisma.mustReachDuty.updateMany({ where: { clientId: { in: createdClients }, status: { not: "closed" } },
    data: { status: "closed", closedAt: new Date(), closeReason: "client_gone" } });
  await prisma.mustReachDuty.deleteMany({ where: { clientId: { in: createdClients } } });
}, 120_000);

describe("п.1: перенос после простоя считается от «сейчас», сводка — одна в день отправки", () => {
  it("сводка руководителю — одна за день отправки, даже если сроки у клиентов были в разные дни", async () => {
    await prisma.processedMessage.deleteMany({ where: { channel: "must-reach-eod" } });
    const today = dushanbeDateString(new Date());
    const end = dushanbeInputToDate(today, "18:00");
    const evening = new Date(Math.max(Date.now(), end.getTime() + 30 * 60_000));
    const a = await withDuty();
    const b = await withDuty();
    // Файлы идут по одному (vitest.config: fileParallelism false): чужие открытые сроки можно отодвинуть.
    // Первый тик видит только вчерашний срок, второй — сегодняшний (прежний ключ «день срока» дал бы две сводки).
    await prisma.mustReachDuty.updateMany({ where: { clientId: { not: a.c.id }, status: "open" },
      data: { deadlineAt: new Date(end.getTime() + 5 * DAY) } });
    await prisma.mustReachDuty.updateMany({ where: { clientId: a.c.id }, data: { deadlineAt: new Date(end.getTime() - DAY) } });
    await mr.runMustReachTick(evening);
    await prisma.mustReachDuty.updateMany({ where: { clientId: b.c.id }, data: { deadlineAt: end } });
    await mr.runMustReachTick(new Date(evening.getTime() + 10 * 60_000));
    await mr.runMustReachTick(new Date(evening.getTime() + 20 * 60_000));
    const summaries = feed.mock.calls.filter((call) => String((call[1] as { tag?: string }).tag).startsWith("must-reach-eod-"));
    expect(summaries).toHaveLength(1);
    expect((summaries[0]![1] as { tag: string }).tag).toBe(`must-reach-eod-${today}`);
  });
  it("срок прошёл 4 дня назад (воркер стоял) — три тика подряд не делают из задачи «предложение закрыть»", async () => {
    const { c } = await withDuty();
    await prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { deadlineAt: new Date(Date.now() - 4 * DAY), missedDays: 0 } });
    for (let i = 0; i < 3; i++) await mr.runMustReachTick();
    const d = await duty(c.id);
    expect(d).toMatchObject({ status: "open", missedDays: 0 });
    expect(d!.deadlineAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("вовремя (вечером того же дня) пропущенный день засчитывается один раз", async () => {
    const { c } = await withDuty();
    const today = dushanbeDateString(new Date());
    const deadline = dushanbeInputToDate(today, "18:00");
    await prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { deadlineAt: deadline, missedDays: 0 } });
    const evening = new Date(deadline.getTime() + 10 * 60_000);
    await mr.runMustReachTick(evening);
    await mr.runMustReachTick(new Date(evening.getTime() + 5 * 60_000));
    expect(await duty(c.id)).toMatchObject({ status: "open", missedDays: 1 });
  });

});

describe("п.2: предложение «закрыть» не глотает новое обращение клиента", () => {
  async function proposed() {
    const { c, d } = await withDuty();
    await prisma.mustReachDuty.update({ where: { id: d.id },
      data: { status: "proposed", missedDays: 3, proposedAt: new Date(Date.now() - 60 * 60_000), lastCheckedAt: null } });
    return c;
  }

  it("новый пропущенный звонок клиента: задача снова открыта, ноль пропущенных дней, свежий текст и срок", async () => {
    const c = await proposed();
    await upsertAutoTask({ clientId: c.id, kind: "inbound_missed_callback", nextAction: "Перезвонить — клиент звонил сам и не дозвонился",
      nextActionDate: new Date(), ...auto() });
    const d = await duty(c.id);
    expect(d).toMatchObject({ status: "open", missedDays: 0, proposedAt: null });
    expect(d!.deadlineAt.getTime()).toBeGreaterThan(Date.now());
    expect((await task(c.id)).nextAction).toBe("Дозвониться: перезвонить — клиент звонил сам и не дозвонился");
  });

  it("клиент сам написал: следующий тик возвращает задачу в работу", async () => {
    const c = await proposed();
    await prisma.client.update({ where: { id: c.id }, data: { lastClientMessageAt: new Date() } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "open", missedDays: 0 });
    expect((await task(c.id)).nextAction).toMatch(/снова обратился сам/u);
  });

  it("очередь пропущенных: предложение «закрыть» не держит перезвон станции, открытая задача держит", async () => {
    const { closeReasonBeforeDial } = await import("../src/lib/telephony/missedCallRedial.js");
    const c = await proposed();
    const row = await prisma.missedCallRedial.create({ data: { phone: c.phone!, clientId: c.id, source: "phone", nextAttemptAt: new Date() } });
    try {
      expect((await closeReasonBeforeDial(row))?.reason).not.toBe("agent_task");
      await prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { status: "open", proposedAt: null } });
      expect((await closeReasonBeforeDial(row))?.reason).toBe("agent_task");
    } finally {
      await prisma.missedCallRedial.delete({ where: { id: row.id } });
    }
  });
});

describe("п.3: отказ до обращения — та же дверь, что у станции, без нижней границы по времени", () => {
  it("«не пишите мне» сказано вчера, заявка сегодня — задача закрыта «отказался»", async () => {
    const c = await client();
    await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `mrr-opt-${stamp}-${seq}`, clientId: c.id,
      messages: [], optedOutAt: new Date(Date.now() - DAY) } });
    await mr.runMustReachTick();
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "refused" });
  });

  it("«не звоните» вчера, а «не пишите» снято новым обращением (PR 641) — задача остаётся: «напишите клиенту»", async () => {
    const c = await client();
    await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `mrr-nocall-${stamp}-${seq}`, clientId: c.id,
      messages: [], optedOutAt: null, noCallAt: new Date(Date.now() - DAY) } });
    await mr.runMustReachTick();
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "open" });
    expect((await task(c.id)).nextAction).toBe(mr.MUST_REACH_NO_CALL_TEXT);
  });
});

describe("п.4: сигнал по напоминанию — один на обязанность, снова только после ещё одного рабочего дня", () => {
  it("claimMustReachSignal: первый раз — сигнал, второй — нет; после переноса срока — снова можно", async () => {
    const { c, d } = await withDuty();
    expect(await mr.claimMustReachSignal(c.id)).toBe("none"); // срок не прошёл — обещание ещё не нарушено
    await prisma.mustReachDuty.update({ where: { id: d.id }, data: { deadlineAt: new Date(Date.now() - 60_000) } });
    expect(await mr.claimMustReachSignal(c.id)).toBe("claimed");
    expect(await mr.claimMustReachSignal(c.id)).toBe("already");
    await prisma.mustReachDuty.update({ where: { id: d.id }, data: { lastRolledAt: new Date(Date.now() + 1000), missedDays: 1 } });
    expect(await mr.claimMustReachSignal(c.id, new Date(Date.now() + 2000))).toBe("claimed");
  });
});

describe("п.5: чужие задачи не поглощаются", () => {
  it("«перезвонить» консультанта (адресат — названный агент) и проверка руководства остаются своими задачами", async () => {
    const { c } = await withDuty();
    const before = await task(c.id);
    const consultant = await upsertAutoTask({ clientId: c.id, kind: "consultant_callback", nextAction: "Перезвонить: клиент говорил с консультантом",
      nextActionDate: new Date(), ...auto(otherAgentId) });
    const supervisor = await upsertAutoTask({ clientId: c.id, kind: "no_answer_supervisor_check", nextAction: "Проверьте недозвоны",
      nextActionDate: new Date(), notes: "т", actor: { kind: "system", source: "test", sharedTask: true } });
    expect(consultant.created).toBe(true);
    expect(supervisor.created).toBe(true);
    const after = await task(c.id);
    expect(after).toMatchObject({ nextAction: before.nextAction, subjectAgentId: agentId });
  });

  it("агент карточки заморожен: пропущенный звонок — общая задача, как раньше, а не в задачу «Дозвониться»", async () => {
    const frozen = await prisma.agent.create({ data: { fullName: `Агент ревью-3 ${stamp}`, phone: `+99297${stamp.slice(-5)}03`, role: "AGENT", passwordHash: "x" } });
    const c = await client({ assignedAgentId: frozen.id });
    await mr.runMustReachTick();
    await prisma.agent.update({ where: { id: frozen.id }, data: { frozenAt: new Date() } });
    const r = await upsertAutoTask({ clientId: c.id, kind: "inbound_missed_callback", nextAction: "Перезвонить — клиент звонил сам",
      nextActionDate: new Date(), notes: "т", actor: { kind: "system", source: "test", sharedTask: true } });
    expect(r.created).toBe(true);
  });
});

describe("п.6: рубильник выключен — задачи ведут себя как раньше; включили — без хвоста", () => {
  it("выключили: обязанность закрыта «правило выключено», задача стала обычной и закрывается прежним уборщиком", async () => {
    const { c } = await withDuty();
    await setSwitch(false);
    try {
      await mr.runMustReachTick();
      expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "switched_off" });
      const t = await prisma.interaction.findFirst({ where: { clientId: c.id, nextAction: { not: null }, completedAt: null } });
      expect(t).toMatchObject({ autoTaskKind: "no_answer_retry" });
      // Поглощения нет: новая автозадача — своя запись; просрочки для бота нет.
      const r = await upsertAutoTask({ clientId: c.id, kind: "voicemail_callback", nextAction: "Голосовая почта: перезвоните",
        nextActionDate: new Date(), ...auto() });
      expect(r.interactionId).not.toBe(t!.id);
      expect(await closeStaleNextActions(c.id)).toBeGreaterThanOrEqual(1);
    } finally {
      await setSwitch(true);
    }
  });

  it("выключено: сторож базы не мешает прежним путям закрыть задачу «Дозвониться»", async () => {
    const { c } = await withDuty();
    await prisma.settings.update({ where: { id: "singleton" }, data: { mustReachEnabled: false } });
    try {
      const t = await task(c.id);
      await prisma.interaction.update({ where: { id: t.id }, data: { completedAt: new Date() } });
      expect((await prisma.interaction.findUniqueOrThrow({ where: { id: t.id } })).completedAt).not.toBeNull();
      expect(await mr.mustReachPromiseOverdue(c.id, new Date(Date.now() + 30 * DAY))).toBe(false);
    } finally {
      await setSwitch(true);
    }
  });
});

describe("п.7: слияние и передача — обязанность идёт за карточкой; закрывает только отказ клиента", () => {
  it("слияние: живая обязанность дубля переходит на основную карточку", async () => {
    const { mergeClients } = await import("../src/lib/clientMerge.js");
    const primary = await client({ createdAt: new Date(Date.now() - 30 * DAY) });
    const { c: dup, d } = await withDuty();
    await mergeClients(primary.id, dup.id, agentId, "тест: слияние, задача «Дозвониться»");
    expect(await prisma.mustReachDuty.findUnique({ where: { id: d.id } })).toMatchObject({ clientId: primary.id, status: "open" });
    expect(await prisma.mustReachDuty.count({ where: { clientId: dup.id } })).toBe(0);
  });

  it("«Без сделки» с передачей следующему агенту: задача не закрывается, а уходит новому агенту", async () => {
    const { c } = await withDuty();
    await prisma.client.update({ where: { id: c.id },
      data: { assignmentRefusedAt: new Date(), assignmentRefusedByAgentId: agentId, assignedAgentId: otherAgentId } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "open", agentId: otherAgentId });
    expect(await task(c.id)).toMatchObject({ subjectAgentId: otherAgentId, completedAt: null });
  });

  it("«Без сделки», карточка осталась у того же агента — закрыто «отказался»", async () => {
    const { c } = await withDuty();
    await prisma.client.update({ where: { id: c.id }, data: { assignmentRefusedAt: new Date(), assignmentRefusedByAgentId: agentId } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "refused" });
  });
});

describe("п.9: недозвоны — за сегодня; «Прочее» без обещания — без задачи; прошедшее «CRM перезвонит сама» убирается", () => {
  it("два «не ответил» вчера: первый сегодняшний переносит на +3 часа, а не на завтра", async () => {
    const { c, d } = await withDuty();
    const now = dushanbeInputToDate("2026-12-23", "10:00");
    await prisma.mustReachDuty.update({ where: { id: d.id }, data: { triggerAt: dushanbeInputToDate("2026-12-21", "10:00") } });
    for (const at of ["11:00", "15:00"]) {
      await prisma.interaction.create({ data: { clientId: c.id, type: "CALL", agentId, outcome: "NO_ANSWER", notes: "не ответил",
        createdAt: dushanbeInputToDate("2026-12-22", at) } });
    }
    const step = await mr.mustReachMissStep(c.id, "NOANSWER", now);
    expect(step?.at).toEqual(dushanbeInputToDate("2026-12-23", "13:00"));
  });

  it("карточка «Прочее» без обещания звонка — задачи нет; бот пообещал звонок — задача есть", async () => {
    const plain = await client({ kind: "OTHER" });
    const promised = await client({ kind: "OTHER" });
    await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `mrr-other-${stamp}-${seq}`, clientId: promised.id,
      messages: [{ role: "user", content: "Здравствуйте", at: new Date().toISOString() },
        { role: "assistant", content: "Спасибо! Наш агент позвонит вам сегодня.", at: new Date(Date.now() + 1000).toISOString() }] } });
    await mr.runMustReachTick(new Date(Date.now() + 2000));
    expect(await duty(plain.id)).toBeNull();
    expect(await duty(promised.id)).toMatchObject({ status: "open" });
  });

  it("перенос на утро убирает прошедшее «CRM перезвонит сама в 14:30»", async () => {
    const { c, d } = await withDuty();
    const t = await task(c.id);
    await prisma.interaction.update({ where: { id: t.id }, data: { nextAction: "CRM перезвонит сама в 14:30", nextActionDate: new Date(Date.now() - 2 * 60 * 60_000) } });
    await prisma.mustReachDuty.update({ where: { id: d.id }, data: { deadlineAt: new Date(Date.now() - 60_000) } });
    await mr.runMustReachTick();
    const after = await task(c.id);
    expect(after.nextAction).not.toMatch(/^CRM перезвонит сама/u);
    expect(after.nextAction).toMatch(/^Дозвониться/u);
    expect(after.nextActionDate!.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("п.8: проверка по кругу — 501-я обязанность не голодает", () => {
  it("505 старых открытых обязанностей впереди: Корзина у новой карточки замечена за два тика", async () => {
    const ids = Array.from({ length: 505 }, (_, i) => `mrr-bulk-${stamp}-${i}`);
    const old = new Date(Date.now() - DAY);
    await prisma.client.createMany({ data: ids.map((id, i) => ({ id, fullName: `Массовый ${stamp}-${i}`, phone: `+99295${stamp.slice(-4)}${String(i).padStart(3, "0")}`, source: "WHATSAPP" as const,
      assignedAgentId: agentId, createdAt: old })) });
    createdClients.push(...ids);
    await prisma.mustReachDuty.createMany({ data: ids.map((clientId) => ({ clientId, cause: "new_lead", triggerAt: old,
      agentId, deadlineAt: new Date(Date.now() + DAY), createdAt: old })) });
    const { c } = await withDuty();
    await prisma.client.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
    await mr.runMustReachTick();
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "trash" });
  }, 120_000);
});

describe("ревью PR 642, поток P2 (24.12.2026)", () => {
  it("«перезвонить» консультанта, адресованное самому агенту карточки, поглощается задачей «Дозвониться»", async () => {
    const { c } = await withDuty();
    const mustReach = await task(c.id);
    const r = await upsertAutoTask({ clientId: c.id, kind: "consultant_callback", nextAction: "Перезвонить: клиент говорил с консультантом",
      nextActionDate: new Date(), ...auto(agentId) });
    expect(r).toEqual({ interactionId: mustReach.id, created: false });
    expect(await prisma.interaction.count({ where: { clientId: c.id, autoTaskKind: "consultant_callback" } })).toBe(0);
  });

  it("карточка в очереди без агента: пропущенные дни не копятся", async () => {
    const { c } = await withDuty();
    const today = dushanbeDateString(new Date());
    const deadline = dushanbeInputToDate(today, "18:00");
    await prisma.client.update({ where: { id: c.id }, data: { assignedAgentId: null } });
    await prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { deadlineAt: deadline, missedDays: 0, agentId: null } });
    await mr.runMustReachTick(new Date(deadline.getTime() + 10 * 60_000));
    expect(await duty(c.id)).toMatchObject({ status: "open", missedDays: 0 });
  });

  it("предложение «закрыть»: «ок» и смайлик в переписке задачу не будят, вопрос — будит", async () => {
    const { c, d } = await withDuty();
    const proposedAt = new Date(Date.now() - 60 * 60_000);
    await prisma.mustReachDuty.update({ where: { id: d.id }, data: { status: "proposed", missedDays: 3, proposedAt, lastCheckedAt: null } });
    const chat = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `must-reach-p2-${stamp}-${++seq}`, clientId: c.id,
      messages: [{ role: "user", content: "ок", at: new Date().toISOString() }, { role: "user", content: "👍", at: new Date().toISOString() }] } });
    try {
      await prisma.client.update({ where: { id: c.id }, data: { lastClientMessageAt: new Date() } });
      await mr.runMustReachTick();
      expect(await duty(c.id)).toMatchObject({ status: "proposed" });
      await prisma.botConversation.update({ where: { id: chat.id }, data: { messages: [
        { role: "user", content: "ок", at: new Date().toISOString() }, { role: "user", content: "А когда можно посмотреть квартиру?", at: new Date().toISOString() }] } });
      await prisma.client.update({ where: { id: c.id }, data: { lastClientMessageAt: new Date() } });
      await prisma.mustReachDuty.update({ where: { id: d.id }, data: { lastCheckedAt: null } });
      await mr.runMustReachTick();
      expect(await duty(c.id)).toMatchObject({ status: "open", missedDays: 0 });
    } finally {
      await prisma.botConversation.delete({ where: { id: chat.id } });
    }
  });

  it("предложение «закрыть»: «ок» не будит ни на первой, ни на второй проверке подряд (ревью 24.12, п.3)", async () => {
    const { c, d } = await withDuty();
    const proposedAt = new Date(Date.now() - 60 * 60_000);
    await prisma.mustReachDuty.update({ where: { id: d.id }, data: { status: "proposed", missedDays: 3, proposedAt, lastCheckedAt: null } });
    const chat = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `must-reach-p3-${stamp}-${++seq}`, clientId: c.id,
      messages: [{ role: "user", content: "ок", at: new Date().toISOString() }] } });
    try {
      await prisma.client.update({ where: { id: c.id }, data: { lastClientMessageAt: new Date() } });
      await mr.runMustReachTick();
      expect(await duty(c.id)).toMatchObject({ status: "proposed" });
      // Следующая проверка той же задачи через час с лишним; переписка с прошлой проверки не менялась.
      const next = new Date(Date.now() + 2 * 60 * 60_000);
      const lastCheck = new Date(next.getTime() - 61 * 60_000);
      await prisma.mustReachDuty.update({ where: { id: d.id }, data: { lastCheckedAt: lastCheck } });
      await prisma.$executeRaw`UPDATE "BotConversation" SET "updatedAt" = ${new Date(lastCheck.getTime() - 5 * 60_000)} WHERE "id" = ${chat.id}`;
      await mr.runMustReachTick(next);
      expect(await duty(c.id)).toMatchObject({ status: "proposed" });
    } finally {
      await prisma.botConversation.delete({ where: { id: chat.id } });
    }
  });

  it("выключили, а пока шла порция, включили обратно — оставшиеся задачи не закрываются", async () => {
    const a = await withDuty();
    const b = await withDuty();
    await setSwitch(false);
    // Список живых задач уже прочитан, и тут владелец включает правило обратно.
    const original = prisma.mustReachDuty.findMany.bind(prisma.mustReachDuty);
    const spy = vi.spyOn(prisma.mustReachDuty, "findMany").mockImplementationOnce((async (args: Parameters<typeof original>[0]) => {
      const rows = await original(args);
      await prisma.settings.update({ where: { id: "singleton" }, data: { mustReachEnabled: true } });
      return rows;
    }) as never);
    try {
      await mr.runMustReachTick();
      expect(await duty(a.c.id)).toMatchObject({ status: "open" });
      expect(await duty(b.c.id)).toMatchObject({ status: "open" });
    } finally {
      spy.mockRestore();
      await setSwitch(true);
    }
  });
});
