import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import { prisma } from "../src/db.js";
import { fetchLastCallContactByClient } from "../src/lib/botPauseWatch.js";
import { ROBOT_TASK_TEXT, settleRobotAnsweredCall } from "../src/lib/telephony/robotAnsweredSettle.js";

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

  const makeClient = async (n: number) => {
    const c = await prisma.client.create({ data: { fullName: `Робот-тест ${runId}-${n}`, phone: `+99200${n}${tail}`, source: "INSTAGRAM",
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
    await prisma.agent.deleteMany({ where: { id: agentId } });
  });

  it("живой случай: попытка — «агент не снял», задача «Дозвониться» снова открыта, автодозвон закрыт, контактом не считается", async () => {
    const clientId = await makeClient(1);
    const task = await prisma.interaction.create({ data: { clientId, agentId, type: "SYSTEM", notes: "Дозвониться до клиента: новая заявка",
      nextAction: "Дозвониться до клиента: новая заявка", nextActionDate: new Date(Date.now() - 3_600_000) } });
    const robotCall = await call(clientId, ROBOT_AT_AGENT);
    // Тик закрыл задачу как «поговорили» и автодозвон как «ответил» — до того, как пришла расшифровка.
    await prisma.interaction.update({ where: { id: task.id }, data: { completedAt: new Date(), nextAction: null, nextActionDate: null } });
    const duty = await prisma.mustReachDuty.create({ data: { clientId, cause: "new_lead", triggerAt: new Date(Date.now() - 3_600_000),
      interactionId: task.id, agentId, status: "closed", deadlineAt: new Date(Date.now() + 3_600_000), closedAt: new Date(), closeReason: "talked" } });
    const redial = await prisma.outboundRedial.create({ data: { clientId, agentId, phone: `+99200100${tail}`.slice(0, 13), status: "done",
      lastOutcome: "answered", closedReason: "answered", lastInteractionId: robotCall.id, nextAttemptAt: new Date(), mode: "agent_first" } });

    expect(await settleRobotAnsweredCall(robotCall.id)).toBe("agent");

    const after = await prisma.interaction.findUniqueOrThrow({ where: { id: robotCall.id } });
    expect(after.answeredByRobot).toBe("agent");
    expect(after.callAttempt).toBe("AGENT_NO_PICKUP");
    expect(after.outcome).toBe("NO_ANSWER");
    const dutyAfter = await prisma.mustReachDuty.findUniqueOrThrow({ where: { id: duty.id } });
    expect(dutyAfter.status).toBe("open");
    expect(dutyAfter.closeReason).toBeNull();
    const taskAfter = await prisma.interaction.findUniqueOrThrow({ where: { id: task.id } });
    expect(taskAfter.completedAt).toBeNull();
    expect(taskAfter.nextAction).toBe(ROBOT_TASK_TEXT.agent);
    expect(taskAfter.nextAction).toMatch(/автоответчик.*Перезвоните сами/u);
    const redialAfter = await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redial.id } });
    expect(redialAfter.status).toBe("done");
    expect(redialAfter.lastOutcome).toBe("agent_robot");
    expect((await fetchLastCallContactByClient([clientId])).has(clientId)).toBe(false);
    // Повтор (пере-расшифровка, гонка) ничего не меняет.
    expect(await settleRobotAnsweredCall(robotCall.id)).toBeNull();
    expect(await prisma.mustReachDuty.count({ where: { clientId } })).toBe(1);
  });

  it("автодозвон ещё не разобран тиком — серия закрывается сразу, снова агенту не наберёт", async () => {
    const clientId = await makeClient(2);
    const robotCall = await call(clientId, ROBOT_AT_AGENT);
    const redial = await prisma.outboundRedial.create({ data: { clientId, agentId, phone: `+99200200${tail}`.slice(0, 13), status: "pending",
      lastOutcome: "answered", lastInteractionId: robotCall.id, nextAttemptAt: new Date(), mode: "agent_first" } });
    expect(await settleRobotAnsweredCall(robotCall.id)).toBe("agent");
    const r = await prisma.outboundRedial.findUniqueOrThrow({ where: { id: redial.id } });
    expect(r.status).toBe("gave_up");
    expect(r.closedReason).toBe("agent_robot");
    // Задачи «Дозвониться» не было — запись в истории.
    expect(await prisma.interaction.count({ where: { clientId, type: "SYSTEM", notes: ROBOT_TASK_TEXT.agent } })).toBe(1);
  });

  it("ложная тревога: настоящий разговор с упоминанием автоответчика остаётся разговором", async () => {
    const clientId = await makeClient(3);
    const talk = await call(clientId, REAL_TALK);
    expect(await settleRobotAnsweredCall(talk.id)).toBeNull();
    const after = await prisma.interaction.findUniqueOrThrow({ where: { id: talk.id } });
    expect(after.callAttempt).toBe("TALKED");
    expect(after.answeredByRobot).toBeNull();
  });

  it("итог, поставленный человеком, главнее", async () => {
    const clientId = await makeClient(4);
    const manual = await call(clientId, ROBOT_AT_AGENT, { outcome: "POSITIVE", outcomeSource: "HUMAN" });
    expect(await settleRobotAnsweredCall(manual.id)).toBeNull();
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: manual.id } })).callAttempt).toBe("TALKED");
  });

  it("голосовая почта клиента — обычный недозвон клиента, не «агент не снял»", async () => {
    const clientId = await makeClient(5);
    const vm = await call(clientId, ["Агент: Алло, здравствуйте.",
      "Клиент: Здравствуйте! Номер пока не отвечает, оставьте сообщение и я доставлю его абоненту в Telegram.", "Агент: Перезвоню."].join("\n"));
    expect(await settleRobotAnsweredCall(vm.id)).toBe("client");
    expect((await prisma.interaction.findUniqueOrThrow({ where: { id: vm.id } })).callAttempt).toBe("NO_ANSWER");
  });
});
