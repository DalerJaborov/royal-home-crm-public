import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import { prisma } from "../src/db.js";
import { fetchLastCallContactByClient } from "../src/lib/botPauseWatch.js";
import { dismissRobotMarkAfterHumanOutcome, ROBOT_CALLBACK_TEXT, ROBOT_TASK_TEXT, settleRobotAnsweredCall } from "../src/lib/telephony/robotAnsweredSettle.js";
import { applyAiCallOutcome } from "../src/lib/aiCallOutcome.js";

/**
 * ЗВОНОК «СНАЧАЛА АГЕНТ», ТРУБКУ АГЕНТА ВЗЯЛ ЕГО АВТООТВЕТЧИК (24.12.2026). Форма живого случая: клиент 23 секунды
 * говорил с роботом, CRM записала «поговорили», закрыла задачу «Дозвониться» и автодозвон. Теперь: не разговор нигде,
 * та же задача снова у агента со сроком сегодня, автодозвон этому агенту не возобновляется. Номера и имена вымышленные.
 */
const ROBOT_AT_AGENT = ["Клиент: Алло.", "Клиент: Алло.", "Агент: Записал, а каким именем мне подписать сообщение от вас?",
  "Клиент: Кому писать сообщение? Не понял вас.", "Агент: Если забыли добавить что-либо важное, можете сделать это сейчас.", "Клиент: Кто вы?"].join("\n");
const REAL_TALK = ["Клиент: Алло.", "Агент: Добрый вечер.", "Агент: Несколько раз пыталась вам позвонить, не отвечали.",
  "Клиент: Я перезванивал, кто-то другой взял.", "Агент: А это наш автоответчик с вами разговаривал.", "Клиент: Понятно.",
  "Агент: Квартира ещё не продана?", "Клиент: Нет ещё."].join("\n");

describe("ответил робот агента — не разговор", () => {
  const runId = Date.now();
  const tail = String(runId).slice(-6);
  let agentId = "";
  const clients: string[] = [];
  const otherAgents: string[] = [];

  const makeClient = async (n: number) => {
    const c = await prisma.client.create({ data: { fullName: `Робот-тест ${runId}-${n}`, phone: `+9920${String(n).padStart(2, "0")}${tail}`, source: "INSTAGRAM",
      assignedAgentId: agentId, acceptedAt: new Date(), assignedAt: new Date(Date.now() - 3_600_000) } });
    clients.push(c.id);
    return c.id;
  };
  const call = (clientId: string, transcript: string, extra: Record<string, unknown> = {}) =>
    prisma.interaction.create({ data: { clientId, agentId, type: "CALL", notes: "Звонок через CRM, разговор 0:23", callAttempt: "TALKED",
      recordingDurationSec: 23, transcript, createdAt: new Date(Date.now() - 120_000), ...extra } });

  beforeAll(async () => {
    agentId = (await prisma.agent.create({ data: { fullName: "Агент робот-теста", phone: `+99291${tail}0`.slice(0, 13),
      role: "AGENT", passwordHash: await bcrypt.hash("testpass123", 4) } })).id;
  });

  afterAll(async () => {
    await prisma.mustReachDuty.deleteMany({ where: { clientId: { in: clients } } });
    await prisma.outboundRedial.deleteMany({ where: { clientId: { in: clients } } });
    await prisma.interaction.deleteMany({ where: { clientId: { in: clients } } });
    await prisma.client.deleteMany({ where: { id: { in: clients } } });
    await prisma.agent.deleteMany({ where: { id: { in: [agentId, ...otherAgents] } } });
  });

  const openDuty = async (clientId: string, robotCallId: string, extra: Record<string, unknown> = {}) => {
    const task = await prisma.interaction.create({ data: { clientId, agentId, type: "SYSTEM", notes: "Дозвониться до клиента: новая заявка",
      completedAt: new Date(), nextAction: null, nextActionDate: null } });
    // Тик закрыл задачу как «поговорили» — до того, как пришла расшифровка.
    const duty = await prisma.mustReachDuty.create({ data: { clientId, cause: "new_lead", triggerAt: new Date(Date.now() - 3_600_000),
      interactionId: task.id, agentId, status: "closed", deadlineAt: new Date(Date.now() + 3_600_000), closedAt: new Date(), closeReason: "talked",
      missedDays: 2, ...extra } });
    void robotCallId;
    return { task, duty };
  };

  it("живой случай (сначала агент, мобильный): сторона неизвестна — не разговор и не недозвон клиента, задача снова открыта, серия закрыта", async () => {
    const clientId = await makeClient(1);
    const robotCall = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    const { task, duty } = await openDuty(clientId, robotCall.id);
    const redial = await prisma.outboundRedial.create({ data: { clientId, agentId, phone: `+99200100${tail}`.slice(0, 13), status: "done",
      lastOutcome: "answered", closedReason: "answered", lastInteractionId: robotCall.id, nextAttemptAt: new Date(), mode: "agent_first" } });

    expect(await settleRobotAnsweredCall(robotCall.id)).toBe("unknown");

    const after = await prisma.interaction.findUniqueOrThrow({ where: { id: robotCall.id } });
    expect(after.answeredByRobot).toBe("unknown");
    expect(after.callAttempt).toBe("AGENT_NO_PICKUP");
    expect(after.outcome).toBeNull(); // не недозвон клиента: в серию «не отвечает» не идёт
    const dutyAfter = await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: duty.id } });
    expect(dutyAfter.status).toBe("open");
    expect(dutyAfter.missedDays).toBe(2);
    const taskAfter = await prisma.interaction.findUniqueOrThrow({ where: { id: task.id } });
    expect(taskAfter.completedAt).toBeNull();
    expect(taskAfter.nextAction).toBe(ROBOT_TASK_TEXT.unknown);
    const redialAfter = await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redial.id } });
    expect(redialAfter.status).toBe("done");
    expect(redialAfter.closedReason).toBe("robot_unknown");
    expect((await fetchLastCallContactByClient([clientId])).has(clientId)).toBe(false);
    // ИИ-итог поверх отметки не пишется.
    expect(await applyAiCallOutcome({ interactionId: robotCall.id, agentId, clientId, transcriptLength: 5000, outcome: "WAITING_CALL",
      nextAction: null, showingAt: null, callbackAt: null, summary: "Клиент ждёт звонка" })).toBe(false);
    // Повтор (пере-расшифровка, гонка) ничего не меняет.
    expect(await settleRobotAnsweredCall(robotCall.id)).toBeNull();
    expect(await prisma.mustReachDuty.count({ where: { clientId } })).toBe(1);
  });

  it("метки расшифровки перепутаны — сторону решает станция, а не «Агент:/Клиент:»", async () => {
    const swapped = ROBOT_AT_AGENT.replace(/^Агент:/gmu, "X:").replace(/^Клиент:/gmu, "Агент:").replace(/^X:/gmu, "Клиент:");
    const viaMobile = await call(await makeClient(2), swapped, { agentLeg: "mobile" });
    expect(await settleRobotAnsweredCall(viaMobile.id)).toBe("unknown");
    const viaExtension = await call(await makeClient(3), ROBOT_AT_AGENT, { agentLeg: "extension" });
    expect(await settleRobotAnsweredCall(viaExtension.id)).toBe("client");
  });

  it("«нажмите один»: агент подтвердил кнопкой — робот клиента даже при звонке на мобильный агента; без нажатия сторона неизвестна", async () => {
    const pressed = await call(await makeClient(41), ROBOT_AT_AGENT, { agentLeg: "mobile", agentConfirmed: true });
    expect(await settleRobotAnsweredCall(pressed.id)).toBe("client");
    expect(await prisma.interaction.findUniqueOrThrow({ where: { id: pressed.id } })).toMatchObject({ answeredByRobot: "client", callAttempt: "NO_ANSWER", outcome: "NO_ANSWER" });
    const old = await call(await makeClient(42), ROBOT_AT_AGENT, { agentLeg: "mobile" });
    expect(await settleRobotAnsweredCall(old.id)).toBe("unknown");
  });

  it("автодозвон ещё не разобран тиком, сторона неизвестна — серия закрывается сразу, тем же путём не наберёт", async () => {
    const clientId = await makeClient(4);
    const robotCall = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    const redial = await prisma.outboundRedial.create({ data: { clientId, agentId, phone: `+99200200${tail}`.slice(0, 13), status: "pending",
      lastOutcome: "answered", lastInteractionId: robotCall.id, nextAttemptAt: new Date(), mode: "agent_first" } });
    expect(await settleRobotAnsweredCall(robotCall.id)).toBe("unknown");
    const r = await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redial.id } });
    expect(r.status).toBe("gave_up");
    expect(r.closedReason).toBe("robot_unknown");
    // Задачи «Дозвониться» не было — агенту задача «перезвоните» (ревью #648, 3-й круг).
    expect(await prisma.interaction.count({ where: { clientId, autoTaskKind: "no_answer_retry", nextAction: ROBOT_CALLBACK_TEXT.unknown, completedAt: null } })).toBe(1);
  });

  it("голосовая почта клиента (плечо агента — внутренний): недозвон, серия НЕ в очередь — перезванивает агент (ревью #648, 2-й круг)", async () => {
    const clientId = await makeClient(5);
    const vm = await call(clientId, ["Агент: Алло, здравствуйте.",
      "Клиент: Здравствуйте! Вызываемый абонент не отвечает, оставьте сообщение после сигнала.", "Агент: Перезвоню."].join("\n"), { agentLeg: "extension" });
    const redial = await prisma.outboundRedial.create({ data: { clientId, agentId, phone: `+99200500${tail}`.slice(0, 13), status: "done",
      lastOutcome: "answered", closedReason: "answered", lastInteractionId: vm.id, nextAttemptAt: new Date(), mode: "agent_first" } });
    expect(await settleRobotAnsweredCall(vm.id)).toBe("client");
    const after = await prisma.interaction.findUniqueOrThrow({ where: { id: vm.id } });
    expect(after.callAttempt).toBe("NO_ANSWER");
    expect(after.outcome).toBe("NO_ANSWER");
    const r = await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redial.id } });
    expect(r.status).toBe("done");
    expect(r.closedReason).toBe("robot_voicemail");
    expect(await prisma.outboundRedial.count({ where: { clientId, status: "pending" } })).toBe(0);
    // Задачи «Дозвониться» не было — агенту задача «перезвоните», клиент не теряется (ревью #648, 3-й круг).
    expect(await prisma.interaction.count({ where: { clientId, autoTaskKind: "no_answer_retry", nextAction: ROBOT_CALLBACK_TEXT.client, completedAt: null } })).toBe(1);
    // Повторный разбор — без дублей.
    expect(await settleRobotAnsweredCall(vm.id)).toBeNull();
    expect(await prisma.interaction.count({ where: { clientId, autoTaskKind: "no_answer_retry", completedAt: null } })).toBe(1);
  });

  it("ревью #648, 3-й круг, п.1: «перезвоните» не ставится — другая живая задача, контакт после звонка, карточка у другого агента", async () => {
    const VM = ["Агент: Алло.", "Клиент: Здравствуйте! Вызываемый абонент не отвечает, оставьте сообщение после сигнала."].join("\n");
    const open = (id: string) => prisma.interaction.count({ where: { clientId: id, autoTaskKind: "no_answer_retry", completedAt: null } });
    // Другая живая задача у клиента — агент и так его видит.
    const busy = await makeClient(30);
    await prisma.interaction.create({ data: { clientId: busy, agentId, type: "MESSAGE", notes: "Своя задача", nextAction: "Отправить варианты", nextActionDate: new Date() } });
    expect(await settleRobotAnsweredCall((await call(busy, VM, { agentLeg: "extension" })).id)).toBe("client");
    expect(await open(busy)).toBe(0);
    // Был разговор после звонка.
    const talked = await makeClient(31);
    const vmCall = await call(talked, VM, { agentLeg: "extension" });
    await prisma.interaction.create({ data: { clientId: talked, agentId, type: "CALL", notes: "Поговорили", callAttempt: "TALKED", createdAt: new Date(Date.now() - 30_000) } });
    expect(await settleRobotAnsweredCall(vmCall.id)).toBe("client");
    expect(await open(talked)).toBe(0);
    // Карточка у другого агента.
    const moved = await makeClient(32);
    const movedCall = await call(moved, VM, { agentLeg: "extension" });
    const other = await prisma.agent.create({ data: { fullName: "Третий агент робот-теста", phone: `+99291${tail}2`.slice(0, 13), role: "AGENT", passwordHash: "x" } });
    otherAgents.push(other.id);
    await prisma.client.update({ where: { id: moved }, data: { assignedAgentId: other.id } });
    expect(await settleRobotAnsweredCall(movedCall.id)).toBe("client");
    expect(await open(moved)).toBe(0);
    // Во всех случаях — строка в истории, что разговора не было.
    for (const id of [busy, talked, moved]) {
      expect(await prisma.interaction.count({ where: { clientId: id, type: "SYSTEM", notes: ROBOT_TASK_TEXT.client } })).toBe(1);
    }
  });

  it("ревью #648, 3-й круг, п.2: секретарь агента + «Алло, слушаю» — робот; «я вам вчера … оставлял» + «Да, слушаю» — разговор", async () => {
    const secretary = ["Клиент: Алло, слушаю.", "Агент: Записал, а каким именем мне подписать сообщение от вас?", "Клиент: Алло, слушаю.",
      "Агент: Если забыли добавить что-либо важное, можете сделать это сейчас."].join("\n");
    const robotCall = await call(await makeClient(33), secretary, { agentLeg: "mobile" });
    expect(await settleRobotAnsweredCall(robotCall.id)).toBe("unknown");
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: robotCall.id } })).callAttempt).toBe("AGENT_NO_PICKUP");
    const live = ["Агент: Здравствуйте, я вам вчера на голосовую почту оставлял.", "Клиент: Да, слушаю."].join("\n");
    const liveCall = await call(await makeClient(34), live, { agentLeg: "extension" });
    expect(await settleRobotAnsweredCall(liveCall.id)).toBeNull();
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: liveCall.id } })).callAttempt).toBe("TALKED");
  });

  it("ревью #648, 2-й круг, п.1: живой разговор «я вам вчера на голосовую почту оставлял» — «Да, слушаю» остаётся разговором", async () => {
    const live = ["Агент: Здравствуйте, я вам вчера на голосовую почту оставлял.", "Клиент: Да, слушаю."].join("\n");
    for (const [n, durationSec] of [[20, 20], [21, 240]] as const) {
      const clientId = await makeClient(n);
      // Плечо агента — внутренний: прежде это было «робот клиента» → серия снова в очереди → робот звонил бы опять.
      const talk = await call(clientId, live, { agentLeg: "extension", recordingDurationSec: durationSec });
      const { duty } = await openDuty(clientId, talk.id);
      const redial = await prisma.outboundRedial.create({ data: { clientId, agentId, phone: `+9920${n}00${tail}`.slice(0, 13), status: "done",
        lastOutcome: "answered", closedReason: "answered", lastInteractionId: talk.id, nextAttemptAt: new Date(), mode: "agent_first" } });
      expect(await settleRobotAnsweredCall(talk.id)).toBeNull();
      const after = await prisma.interaction.findUniqueOrThrow({ where: { id: talk.id } });
      expect(after.callAttempt).toBe("TALKED");
      expect(after.answeredByRobot).toBeNull();
      expect(after.outcome).toBeNull();
      const r = await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redial.id } });
      expect([r.status, r.closedReason]).toEqual(["done", "answered"]);
      expect(await prisma.outboundRedial.count({ where: { clientId, status: "pending" } })).toBe(0);
      expect((await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: duty.id } })).status).toBe("closed");
    }
  });

  it("ревью #648, 2-й круг: звонок дольше минуты с двумя голосами — не робот, даже с фразой секретаря", async () => {
    const clientId = await makeClient(22);
    const long = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "mobile", recordingDurationSec: 180 });
    expect(await settleRobotAnsweredCall(long.id)).toBeNull();
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: long.id } })).callAttempt).toBe("TALKED");
  });

  it("ложная тревога: настоящий разговор с упоминанием автоответчика остаётся разговором", async () => {
    const clientId = await makeClient(6);
    const talk = await call(clientId, REAL_TALK, { agentLeg: "mobile" });
    expect(await settleRobotAnsweredCall(talk.id)).toBeNull();
    const after = await prisma.interaction.findUniqueOrThrow({ where: { id: talk.id } });
    expect(after.callAttempt).toBe("TALKED");
    expect(after.answeredByRobot).toBeNull();
  });

  it("итог человека главнее — и на самом звонке, и отдельной записью после него", async () => {
    const manual = await call(await makeClient(7), ROBOT_AT_AGENT, { outcome: "WAITING_CALL", outcomeSource: "HUMAN", agentLeg: "mobile" });
    expect(await settleRobotAnsweredCall(manual.id)).toBeNull();
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: manual.id } })).callAttempt).toBe("TALKED");
    const clientId = await makeClient(8);
    const robotCall = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    await prisma.interaction.create({ data: { clientId, agentId, type: "CALL", notes: "Поговорили", outcome: "WAITING_CALL" } });
    expect(await settleRobotAnsweredCall(robotCall.id)).toBeNull();
  });

  it("агент записал итог после отметки — отметка снимается, повторная расшифровка её не вернёт", async () => {
    const clientId = await makeClient(9);
    const vm = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "extension" });
    expect(await settleRobotAnsweredCall(vm.id)).toBe("client");
    // Так делает POST /clients/:id/interactions: запись итога агента, потом снятие отметки.
    await prisma.interaction.create({ data: { clientId, agentId, type: "CALL", notes: "Поговорили, ждёт вариантов", outcome: "WAITING_OPTIONS" } });
    expect(await dismissRobotMarkAfterHumanOutcome(clientId)).toBe(1);
    const after = await prisma.interaction.findUniqueOrThrow({ where: { id: vm.id } });
    expect(after.answeredByRobot).toBeNull();
    expect(after.callAttempt).toBe("TALKED");
    expect(after.outcome).toBeNull();
    expect(await settleRobotAnsweredCall(vm.id)).toBeNull();
  });

  it("ревью #648, 2-й круг, п.2: итог агента снимает отметку только у последнего звонка, не у вчерашней голосовой почты", async () => {
    const clientId = await makeClient(23);
    const older = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "extension", createdAt: new Date(Date.now() - 5 * 3_600_000) });
    expect(await settleRobotAnsweredCall(older.id)).toBe("client");
    const latest = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "extension", createdAt: new Date(Date.now() - 60_000) });
    expect(await settleRobotAnsweredCall(latest.id)).toBe("client");
    expect(await dismissRobotMarkAfterHumanOutcome(clientId)).toBe(1);
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: latest.id } })).answeredByRobot).toBeNull();
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: older.id } })).answeredByRobot).toBe("client");

    // Последний звонок станции — обычный разговор: итог к нему, старая отметка робота остаётся.
    const other = await makeClient(24);
    const vm = await call(other, ROBOT_AT_AGENT, { agentLeg: "extension", createdAt: new Date(Date.now() - 2 * 3_600_000) });
    expect(await settleRobotAnsweredCall(vm.id)).toBe("client");
    await call(other, REAL_TALK, { agentLeg: "mobile", createdAt: new Date(Date.now() - 30_000) });
    expect(await dismissRobotMarkAfterHumanOutcome(other)).toBe(0);
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: vm.id } })).answeredByRobot).toBe("client");
  });

  it("после звонка уже был настоящий контакт — задачу не открываем, только строка в истории", async () => {
    const clientId = await makeClient(10);
    const robotCall = await call(clientId, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    const { duty } = await openDuty(clientId, robotCall.id);
    await prisma.interaction.create({ data: { clientId, agentId, type: "CALL", notes: "Звонок через CRM, разговор 3:10", callAttempt: "TALKED",
      createdAt: new Date(Date.now() - 30_000) } });
    expect(await settleRobotAnsweredCall(robotCall.id)).toBe("unknown");
    expect((await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: duty.id } })).status).toBe("closed");
    expect(await prisma.interaction.count({ where: { clientId, type: "SYSTEM", notes: ROBOT_TASK_TEXT.unknown } })).toBe(1);
  });

  it("клиент в Корзине, у другого агента или закрытие ждёт руководителя — задачу не трогаем", async () => {
    const trashed = await makeClient(11);
    const c1 = await call(trashed, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    const d1 = (await openDuty(trashed, c1.id)).duty;
    await prisma.client.update({ where: { id: trashed }, data: { deletedAt: new Date() } });
    await settleRobotAnsweredCall(c1.id);
    expect((await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: d1.id } })).status).toBe("closed");

    const moved = await makeClient(12);
    const c2 = await call(moved, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    const d2 = (await openDuty(moved, c2.id)).duty;
    const other = await prisma.agent.create({ data: { fullName: "Другой агент робот-теста", phone: `+99291${tail}1`.slice(0, 13), role: "AGENT", passwordHash: "x" } });
    otherAgents.push(other.id);
    await prisma.client.update({ where: { id: moved }, data: { assignedAgentId: other.id } });
    await settleRobotAnsweredCall(c2.id);
    expect((await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: d2.id } })).status).toBe("closed");

    const proposed = await makeClient(13);
    const c3 = await call(proposed, ROBOT_AT_AGENT, { agentLeg: "mobile" });
    const d3 = (await openDuty(proposed, c3.id, { status: "proposed", closedAt: null, closeReason: null, proposedAt: new Date() })).duty;
    await settleRobotAnsweredCall(c3.id);
    expect((await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: d3.id } })).status).toBe("proposed");
  });
});
