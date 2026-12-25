import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА ОБЯЗАТЕЛЕН (24.12.2026, поток P) — на настоящем Postgres: от заявки до закрытия.
 * Живой класс (прод 17.12): одним UPDATE закрыты 40 задач «перезвонить», 18 клиентам после этого не звонил никто.
 */
const feed = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../src/lib/notifications.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/notifications.js")>()),
  notifyFeedOnly: (...args: unknown[]) => feed(...args),
}));

const { prisma } = await import("../src/db.js");
const { app } = await import("../src/app.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const auth = () => `Bearer ${signAccessToken({ sub: agentId, role: "AGENT" })}`;
const mr = await import("../src/lib/mustReach.js");
const { MUST_REACH_TASK_KIND } = await import("../src/lib/mustReachTask.js");
const { upsertAutoTask } = await import("../src/lib/autoTasks.js");
const { closeStaleNextActions } = await import("../src/lib/nextActionAutoClose.js");
const { planNoAnswerStep } = await import("../src/lib/noAnswerStreak.js");
const { completeInteractionTask } = await import("../src/lib/taskCompletion.js");
const { dushanbeInputToDate, dushanbeDateString } = await import("../src/lib/dushanbeTime.js");

const stamp = String(Date.now()).slice(-6);
let seq = 0;
let agentId = "";
const createdClients: string[] = [];
const HOURS = { start: "09:00", end: "18:00" };

async function client(extra: Record<string, unknown> = {}) {
  const c = await prisma.client.create({
    data: { fullName: `Клиент дозвон ${stamp}-${++seq}`, phone: `+99293${stamp.slice(-4)}${String(seq).padStart(3, "0")}`, source: "WHATSAPP",
      assignedAgentId: agentId, ...extra },
  });
  createdClients.push(c.id);
  return c;
}
const auto = () => ({ notes: "автозадача теста", actor: { kind: "system" as const, source: "test", subjectAgentId: agentId } });
const duty = (clientId: string) => prisma.mustReachDuty.findFirst({ where: { clientId }, orderBy: { createdAt: "desc" } });
const reachTasks = (clientId: string) => prisma.interaction.findMany({ where: { clientId, autoTaskKind: MUST_REACH_TASK_KIND } });
const openTasks = (clientId: string) => prisma.interaction.findMany({
  where: { clientId, nextAction: { not: null }, completedAt: null, taskCancelledAt: null } });

beforeAll(async () => {
  const a = await prisma.agent.create({ data: { fullName: `Агент дозвон ${stamp}`, phone: `+99298${stamp.slice(-5)}01`, role: "AGENT", passwordHash: "x" } });
  agentId = a.id;
  // Настройки общие для всех файлов процесса: запомнить и вернуть как было (afterAll).
  savedSettings = await prisma.settings.findUnique({ where: { id: "singleton" },
    select: { workHoursStart: true, workHoursEnd: true, companyDaysOff: true, mustReachEnabled: true, mustReachSince: true, outboundRedialEnabled: true } });
  await prisma.settings.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", workHoursStart: HOURS.start, workHoursEnd: HOURS.end, companyDaysOff: [0], mustReachEnabled: true,
      mustReachSince: new Date(), outboundRedialEnabled: false },
    update: { workHoursStart: HOURS.start, workHoursEnd: HOURS.end, companyDaysOff: [0], mustReachEnabled: true,
      mustReachSince: new Date(), outboundRedialEnabled: false },
  });
});
beforeEach(() => feed.mockClear());
let savedSettings: Record<string, unknown> | null = null;
afterAll(async () => {
  if (savedSettings) await prisma.settings.update({ where: { id: "singleton" }, data: savedSettings });
  // Своё и только своё: обязанности, задачи и карточки этого файла.
  await prisma.mustReachDuty.updateMany({ where: { clientId: { in: createdClients }, status: { not: "closed" } },
    data: { status: "closed", closedAt: new Date(), closeReason: "client_gone" } });
  await prisma.mustReachDuty.deleteMany({ where: { clientId: { in: createdClients } } });
}, 60_000);

describe("срок: днём — сегодня, вечером и в выходной — утро следующего рабочего дня (Настройки)", () => {
  const cal = { companyDaysOff: [0] };
  it("заявка в среду в 11:00 — срок до 18:00 того же дня, задача сразу", () => {
    const at = dushanbeInputToDate("2026-12-23", "11:00");
    const w = mr.mustReachWindow(at, HOURS, cal);
    expect(w.start).toEqual(at);
    expect(w.deadline).toEqual(dushanbeInputToDate("2026-12-23", "18:00"));
  });
  it("заявка в среду в 21:30 — утро четверга 09:00, срок до 18:00 четверга", () => {
    const w = mr.mustReachWindow(dushanbeInputToDate("2026-12-23", "21:30"), HOURS, cal);
    expect(w.start).toEqual(dushanbeInputToDate("2026-12-24", "09:00"));
    expect(w.deadline).toEqual(dushanbeInputToDate("2026-12-24", "18:00"));
  });
  it("заявка в субботу вечером, воскресенье выходной — утро понедельника", () => {
    const w = mr.mustReachWindow(dushanbeInputToDate("2026-12-26", "19:00"), HOURS, cal);
    expect(w.start).toEqual(dushanbeInputToDate("2026-12-28", "09:00"));
  });
  it("ночь (03:00) — утро того же дня", () => {
    expect(mr.mustReachWindow(dushanbeInputToDate("2026-12-24", "03:00"), HOURS, cal).start).toEqual(dushanbeInputToDate("2026-12-24", "09:00"));
  });
  it("недозвон по причинам: занято 5→30 мин, не ответил +3 ч → утро, выключен +2 ч → утро, сеть — сразу с подсказкой WhatsApp", () => {
    const from = dushanbeInputToDate("2026-12-23", "11:00");
    const p = (reason: Parameters<typeof mr.planMustReachMiss>[0]["reason"], missesBefore: number) =>
      mr.planMustReachMiss({ reason, missesBefore, from, hours: HOURS, cal });
    expect(p("BUSY", 0).at).toEqual(dushanbeInputToDate("2026-12-23", "11:05"));
    expect(p("BUSY", 1).at).toEqual(dushanbeInputToDate("2026-12-23", "11:30"));
    expect(p("NOANSWER", 0).at).toEqual(dushanbeInputToDate("2026-12-23", "14:00"));
    expect(p("NOANSWER", 1).at).toEqual(dushanbeInputToDate("2026-12-24", "09:00"));
    expect(p("CHANUNAVAIL", 0).at).toEqual(dushanbeInputToDate("2026-12-23", "13:00"));
    expect(p("CHANUNAVAIL", 1).at).toEqual(dushanbeInputToDate("2026-12-24", "09:00"));
    expect(p("CONGESTION", 0)).toEqual({ at: from, text: expect.stringMatching(/Напишите клиенту в переписке/u) });
    // Вечером «через 3 часа» не уходит в ночь — переносится на рабочее утро.
    expect(mr.planMustReachMiss({ reason: "NOANSWER", missesBefore: 0, from: dushanbeInputToDate("2026-12-23", "17:00"), hours: HOURS, cal }).at)
      .toEqual(dushanbeInputToDate("2026-12-24", "09:00"));
  });
});

describe("Postgres: от заявки до закрытия", () => {
  it("новая заявка после включения — одна задача «Дозвониться» с агентом; повторный тик ничего не удваивает", async () => {
    const c = await client();
    await mr.runMustReachTick();
    await mr.runMustReachTick();
    const d = await duty(c.id);
    expect(d).toMatchObject({ cause: "new_lead", status: "open", agentId });
    const tasks = await reachTasks(c.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ subjectAgentId: agentId, completedAt: null, id: d!.interactionId });
    expect(tasks[0]!.nextAction).toMatch(/^Дозвониться/u);
  });

  it("до принятия календарь и Главная скрывают содержание задачи", async () => {
    const c = await client();
    await mr.runMustReachTick();
    const [task] = await reachTasks(c.id);
    const secret = "Скрытые подробности заявки";
    await prisma.interaction.update({ where: { id: task!.id }, data: {
      notes: secret, nextAction: secret, nextActionDate: new Date(),
    } });
    const calendar = await request(app).get("/api/v1/calendar/tasks").set("Authorization", auth()).expect(200);
    const home = await request(app).get("/api/v1/dashboard/summary").set("Authorization", auth()).expect(200);
    for (const list of [calendar.body, home.body.tasksToday]) {
      const row = list.find((item: { id: string }) => item.id === task!.id);
      expect(row.client.phone).toContain("•");
      expect(JSON.stringify(row)).not.toContain(secret);
    }
    expect(JSON.stringify(home.body)).not.toContain(secret);
  });

  it("недозвон агента до тика и ручной недозвон оставляют одну задачу", async () => {
    const c = await client({ acceptedAt: new Date() });
    const call = await prisma.interaction.create({ data: {
      clientId: c.id, agentId, type: "CALL", outcome: "NO_ANSWER", notes: "Недозвон",
      autoTaskKind: "no_answer_retry", nextAction: "Перезвонить", nextActionDate: new Date(),
    } });
    await mr.runMustReachTick();
    expect((await duty(c.id))?.interactionId).toBe(call.id);
    await request(app).post(`/api/v1/clients/${c.id}/interactions`).set("Authorization", auth())
      .send({ type: "CALL", outcome: "NO_ANSWER", notes: "Повторный недозвон" }).expect(201);
    expect((await openTasks(c.id)).map(t => t.id)).toEqual([call.id]);
  });

  it.each(["telegram", "direct"])("ответ сотруднику в %s закрывает дозвон", async channel => {
    const c = await client();
    await mr.runMustReachTick();
    const data = { clientId: c.id, chatId: `test-${c.id}`, messages: [
      { role: "assistant", content: "Вопрос", by: { kind: "agent" }, at: new Date(Date.now() + 1000).toISOString() },
      { role: "user", content: "Ответ", at: new Date(Date.now() + 2000).toISOString() },
    ] };
    if (channel === "telegram") await prisma.telegramConversation.create({ data });
    else await prisma.telegramDirectConversation.create({ data: { ...data, topicId: "1" } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "chat_reply" });
  });

  it("СТАРЫЕ КАРТОЧКИ НЕ ТРОНУТЫ: заявка до включения не получает ни задачи, ни строки, её задачи не меняются", async () => {
    const old = await client({ createdAt: new Date(Date.now() - 30 * 86_400_000), lastContactAt: new Date(Date.now() - 86_400_000) });
    const task = await upsertAutoTask({ clientId: old.id, kind: "no_answer_retry", nextAction: "Перезвонить — клиент не ответил",
      nextActionDate: new Date(), ...auto() });
    const before = await prisma.interaction.findMany({ where: { clientId: old.id }, orderBy: { id: "asc" } });
    await mr.runMustReachTick();
    expect(await prisma.mustReachDuty.count({ where: { clientId: old.id } })).toBe(0);
    expect(await prisma.interaction.findMany({ where: { clientId: old.id }, orderBy: { id: "asc" } })).toEqual(before);
    expect(task?.interactionId).toBeTruthy();
  });

  it("старый клиент сам написал после недели тишины — задача «он снова обратился сам»; клиент, с которым говорили вчера, — нет", async () => {
    const quiet = await client({ createdAt: new Date(Date.now() - 60 * 86_400_000), lastContactAt: new Date(Date.now() - 20 * 86_400_000) });
    const fresh = await client({ createdAt: new Date(Date.now() - 60 * 86_400_000), lastContactAt: new Date(Date.now() - 86_400_000) });
    await prisma.client.updateMany({ where: { id: { in: [quiet.id, fresh.id] } }, data: { lastClientMessageAt: new Date() } });
    await mr.runMustReachTick();
    expect(await duty(quiet.id)).toMatchObject({ cause: "returning", status: "open" });
    expect(await duty(fresh.id)).toBeNull();
  });

  it("дубли того же смысла заменяются: открытый «перезвонить» становится задачей «Дозвониться», новая автозадача пишется в неё", async () => {
    const c = await client();
    await upsertAutoTask({ clientId: c.id, kind: "no_answer_retry", nextAction: "Перезвонить — клиент не ответил", nextActionDate: new Date(), ...auto() });
    await upsertAutoTask({ clientId: c.id, kind: "chat_window_closed", nextAction: "Окно переписки закрыто: позвоните", nextActionDate: new Date(), ...auto() });
    await mr.runMustReachTick();
    expect(await openTasks(c.id)).toHaveLength(1);
    const absorbed = await upsertAutoTask({ clientId: c.id, kind: "inbound_missed_callback", nextAction: "Клиент звонил сам — перезвоните",
      nextActionDate: new Date(), ...auto() });
    const open = await openTasks(c.id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ autoTaskKind: MUST_REACH_TASK_KIND, id: absorbed?.interactionId });
    expect(open[0]!.nextAction).toBe("Дозвониться: клиент звонил сам — перезвоните");
  });

  it.each([
    ["BUSY", /занято/u],
    ["NOANSWER", /не ответил/u],
    ["CHANUNAVAIL", /выключен/u],
    ["CONGESTION", /Напишите клиенту в переписке/u],
  ])("недозвон %s не закрывает задачу и не уводит к руководителю, а переносит её", async (dialStatus, text) => {
    const c = await client();
    await mr.runMustReachTick();
    const step = await planNoAnswerStep(c.id, new Date(), { dialStatus, agentId, source: "call" });
    expect(step.escalated).toBe(false);
    expect(step.nextAction).toMatch(text);
    // Новое событие клиента (звонок без ответа) у прежнего уборщика гасило ВСЕ задачи — «Дозвониться» он не трогает.
    await closeStaleNextActions(c.id);
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "open" });
    expect((await reachTasks(c.id))[0]).toMatchObject({ completedAt: null });
  });

  it("сторож: массовый UPDATE задач «Дозвониться» без причины не закрывает их (триггер базы)", async () => {
    const c = await client();
    await mr.runMustReachTick();
    const n = await prisma.interaction.updateMany({ where: { autoTaskKind: MUST_REACH_TASK_KIND, clientId: c.id },
      data: { completedAt: new Date(), nextAction: null, nextActionDate: null, autoTaskKind: null } });
    expect(n.count).toBe(1);
    const [task] = await reachTasks(c.id);
    expect(task).toMatchObject({ completedAt: null, autoTaskKind: MUST_REACH_TASK_KIND });
    expect(task!.nextAction).toBeTruthy();
    await expect(prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { status: "closed", closedAt: new Date() } })).rejects.toThrow();
  });

  it("разговор закрывает: звонок агента с разговором после заявки", async () => {
    const c = await client();
    await mr.runMustReachTick();
    await prisma.interaction.create({ data: { clientId: c.id, type: "CALL", agentId, notes: "Поговорили", outcome: "POSITIVE", recordingDurationSec: 40 } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "talked" });
    expect(await openTasks(c.id)).toHaveLength(0);
  });

  it("переписка: сотрудник написал, клиент ответил — закрыто «ответил в переписке»; ответ одного бота не считается", async () => {
    const c = await client();
    await mr.runMustReachTick();
    const at = (s: number) => new Date(Date.now() + s * 1000).toISOString();
    const conv = await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `mr-${stamp}-${seq}`, clientId: c.id,
      messages: [{ role: "assistant", content: "бот", at: at(1) }, { role: "user", content: "ок", at: at(2) }] } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "open" });
    await prisma.botConversation.update({ where: { id: conv.id }, data: { messages: [
      { role: "assistant", content: "Ассалому алейкум, агент", at: at(3), by: { kind: "agent" } }, { role: "user", content: "Рахмат", at: at(4) }] } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "chat_reply" });
  });

  it("отказ: «не пишите мне» (отметка отказа) — закрыто с причиной «отказался»", async () => {
    const c = await client();
    await mr.runMustReachTick();
    await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `mr-opt-${stamp}-${seq}`, clientId: c.id,
      messages: [], optedOutAt: new Date(Date.now() + 1000) } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "refused" });
  });

  it("«не звоните» (без «не пишите») — задача не закрывается, а становится «напишите клиенту»; станция ему не звонит", async () => {
    const c = await client();
    await mr.runMustReachTick();
    await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `mr-nocall-${stamp}-${seq}`, clientId: c.id,
      messages: [], noCallAt: new Date(Date.now() + 1000) } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "open" });
    expect((await reachTasks(c.id))[0]!.nextAction).toBe(mr.MUST_REACH_NO_CALL_TEXT);
    const { mustReachStationHold } = await import("../src/lib/mustReachTask.js");
    expect(await mustReachStationHold(c.id)).toBe(true);
    // Станция включена, а план недозвона — без звонка и без обещания «CRM перезвонит сама».
    await prisma.settings.update({ where: { id: "singleton" }, data: { outboundRedialEnabled: true } });
    try {
      const step = await planNoAnswerStep(c.id, new Date(), { dialStatus: "NOANSWER", agentId, source: "call" });
      expect(step.redial).toBeNull();
      expect(step.nextAction).not.toMatch(/^CRM перезвонит сама/u);
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { outboundRedialEnabled: false } });
    }
  });

  it("Корзина закрывает; возвращённая из Корзины карточка без нового обращения задачу не получает", async () => {
    const c = await client();
    await mr.runMustReachTick();
    await prisma.client.update({ where: { id: c.id }, data: { deletedAt: new Date() } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "trash" });
    await prisma.client.update({ where: { id: c.id }, data: { deletedAt: null } });
    await mr.runMustReachTick();
    expect(await prisma.mustReachDuty.count({ where: { clientId: c.id, status: { not: "closed" } } })).toBe(0);
  });

  it("«Отметить выполненной» у задачи «Дозвониться» — закрывает обязанность с причиной и автором", async () => {
    const c = await client();
    await mr.runMustReachTick();
    const [task] = await reachTasks(c.id);
    const { changed } = await completeInteractionTask(task!);
    expect(changed).toBe(true);
    expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "personal_phone", closedById: agentId });
  });

  it("двойное Сделано не показывает наполовину закрытую обязанность", async () => {
    const c = await client({ acceptedAt: new Date() });
    await mr.runMustReachTick();
    const [task] = await reachTasks(c.id);
    const finish = () => request(app).patch(`/api/v1/interactions/${task!.id}/complete`)
      .set("Authorization", auth()).expect(200).then(r => r.body.completedAt);
    const mark = mr.markMustReachClosedByTask;
    let concurrent: Promise<string> | undefined;
    let visible: string | undefined;
    const spy = vi.spyOn(mr, "markMustReachClosedByTask").mockImplementationOnce(async (...args) => {
      const closed = await mark(...args);
      concurrent = finish();
      visible = (await duty(c.id))?.status;
      return closed;
    });
    try {
      const first = await finish();
      expect(await concurrent).toBe(first);
      expect(visible).toBe("open");
      expect(first).toBeTruthy();
      expect(await duty(c.id)).toMatchObject({ status: "closed", closeReason: "personal_phone" });
      expect(await openTasks(c.id)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("отменённый показ нельзя завершить из старой вкладки", async () => {
    const c = await client({ acceptedAt: new Date() });
    const showing = await prisma.interaction.create({ data: {
      clientId: c.id, agentId, type: "SHOWING", notes: "Показ",
      nextActionDate: new Date(Date.now() + 86_400_000), nextAction: "Показ",
    } });
    await prisma.interaction.update({ where: { id: showing.id }, data: { declinedAt: new Date(), nextAction: null } });
    expect((await completeInteractionTask(showing)).changed).toBe(false);
    await request(app).patch(`/api/v1/interactions/${showing.id}/complete`).set("Authorization", auth()).expect(409);
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: showing.id } })).completedAt).toBeNull();
  });

  it("гонка: два события закрывают одновременно — одно закрытие; два тика открывают одновременно — одна задача", async () => {
    const c = await client();
    const [a, b] = await Promise.all([
      mr.openMustReachDuty({ clientId: c.id, cause: "new_lead", triggerAt: new Date() }),
      mr.openMustReachDuty({ clientId: c.id, cause: "new_lead", triggerAt: new Date() }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await reachTasks(c.id)).toHaveLength(1);
    const closed = await Promise.all([mr.closeMustReachDuty(c.id, "talked"), mr.closeMustReachDuty(c.id, "personal_phone")]);
    expect(closed.filter(Boolean)).toHaveLength(1);
  });

  it("конец дня: срок прошёл — одна сводка руководителю по агенту, задача на утро; второй тик сводку не повторяет; пусто — молчим", async () => {
    await mr.runMustReachTick();
    feed.mockClear();
    await prisma.processedMessage.deleteMany({ where: { channel: "must-reach-eod" } });
    await mr.runMustReachTick();
    expect(feed).not.toHaveBeenCalled(); // сроки не прошли — пусто, не отправляем
    const c = await client();
    await mr.runMustReachTick();
    // Срок — конец рабочего дня сегодня; сводка уходит после него (ревью 24.12, п.1): тик — вечером по Душанбе.
    const end = dushanbeInputToDate(dushanbeDateString(new Date()), "18:00");
    const past = end;
    await prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { deadlineAt: past } });
    const evening = new Date(Math.max(Date.now(), end.getTime() + 10 * 60_000));
    await mr.runMustReachTick(evening);
    await mr.runMustReachTick(new Date(evening.getTime() + 5 * 60_000));
    expect(feed).toHaveBeenCalledTimes(1);
    expect(feed.mock.calls[0]![1]).toMatchObject({ title: expect.stringMatching(/^Не дозвонились сегодня: \d+/u),
      body: expect.stringContaining(`Агент дозвон ${stamp}`) });
    const d = await duty(c.id);
    expect(d).toMatchObject({ status: "open", missedDays: 1 });
    expect(d!.deadlineAt.getTime()).toBeGreaterThan(past.getTime());
  });

  it("3 рабочих дня без ответа — предложение «закрыть»: станция больше не набирает, клиенту ничего не уходит", async () => {
    const c = await client();
    await mr.runMustReachTick();
    await prisma.mustReachDuty.updateMany({ where: { clientId: c.id }, data: { deadlineAt: new Date(Date.now() - 60_000), missedDays: 2 } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toMatchObject({ status: "proposed", missedDays: 3 });
    expect((await mr.mustReachCardView(c.id))?.suggestedTrashReason).toBe("NO_CONTACT_EVER");
    const { enqueueOutboundRedial } = await import("../src/lib/telephony/outboundRedialQueue.js");
    void enqueueOutboundRedial;
    expect(await prisma.outboundRedial.count({ where: { clientId: c.id, status: "pending" } })).toBe(0);
    expect(await mr.mustReachPromiseOverdue(c.id)).toBe(true);
    // Отказ сотрудника от предложения не нужен: закрыть может только человек — разговором или Корзиной.
    expect(await mr.closeMustReachDuty(c.id, "trash")).toBe(true);
  });

  it("рубильник выключен — новых задач нет, дата включения снимается; включили снова — только заявки с этой минуты", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { mustReachEnabled: false } });
    const c = await client();
    await mr.runMustReachTick();
    expect(await duty(c.id)).toBeNull();
    expect((await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" } })).mustReachSince).toBeNull();
    await prisma.settings.update({ where: { id: "singleton" }, data: { mustReachEnabled: true } });
    await mr.runMustReachTick();
    expect(await duty(c.id)).toBeNull(); // заявка пришла, пока было выключено
    const after = await client();
    await mr.runMustReachTick();
    expect(await duty(after.id)).toMatchObject({ status: "open" });
  });

  it("счётчик первой недели: задач на агента в день и чем закрыты", async () => {
    const rows = await mr.mustReachStats(7);
    const mine = rows.find((r) => r.agentId === agentId);
    expect(mine).toBeDefined();
    expect(mine!.opened).toBeGreaterThan(5);
    expect(mine!.closed).toMatchObject({ talked: expect.any(Number), trash: expect.any(Number), personal_phone: expect.any(Number) });
  });
});
