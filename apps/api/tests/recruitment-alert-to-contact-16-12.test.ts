import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";

/**
 * УВЕДОМЛЕНИЯ О КАНДИДАТАХ — ЛИЧНО КОНТАКТУ ДЛЯ КАНДИДАТОВ (владелец 16.12.2026:
 * «пусть уведомление о кандидате приходит лично Баходуру»). На проде два «Баходура»:
 * действующий директор и отключённый агент, — уйти должно действующему.
 */
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: vi.fn(async () => undefined),
  sendDevicePushToAgents: vi.fn(async () => 0),
}));

const { recruitmentContactAgentIds } = await import("../src/lib/recruitmentAlertRecipients.js");
const { enqueueDirectorAlert, flushDirectorAlertQueue } = await import("../src/lib/directorAlertQueue.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

type A = { id: string; fullName: string; role: string };
const fake = (agents: A[]) => ({ agent: { findMany: async () => agents } }) as never;

describe("recruitmentContactAgentIds: кто «Баходур»", () => {
  it("один действующий с этим именем — он", async () => {
    expect(await recruitmentContactAgentIds(fake([{ id: "b", fullName: "Баходур", role: "DIRECTOR" }, { id: "n", fullName: "Ноза", role: "AGENT" }]))).toEqual(["b"]);
  });
  it("двое действующих — директор, если он один", async () => {
    expect(await recruitmentContactAgentIds(fake([{ id: "a", fullName: "Баходур Рахимов", role: "AGENT" }, { id: "d", fullName: "Баходур Назаров", role: "DIRECTOR" }]))).toEqual(["d"]);
  });
  it("не нашли однозначно — пусто (вызывающий шлёт кругу vacancies.view)", async () => {
    expect(await recruitmentContactAgentIds(fake([{ id: "n", fullName: "Ноза", role: "AGENT" }]))).toEqual([]);
    expect(await recruitmentContactAgentIds(fake([{ id: "1", fullName: "Баходур", role: "AGENT" }, { id: "2", fullName: "Баходур", role: "AGENT" }]))).toEqual([]);
  });
});

const runId = Date.now();
const agentIds: string[] = [];
const tags: string[] = [];
afterAll(async () => {
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { in: tags } } });
  await prisma.notification.deleteMany({ where: { tag: { in: tags } } });
  await deleteAgentsWithTraces(agentIds);
});

describe("очередь: recipientAgentIds — лично им, а не всему кругу", () => {
  const NOW = new Date("2026-09-01T07:00:00Z"); // 12:00 Душанбе — внутри окна алармов
  it("уведомление ложится в колокольчик только личному получателю", async () => {
    const personal = await createTestAgent(`Лично-кандидаты ${runId}`, "DIRECTOR");
    const other = await createTestAgent(`Круг-вакансий ${runId}`, "DIRECTOR");
    agentIds.push(personal, other);
    const tag = `candidate-personal-${runId}`;
    tags.push(tag);
    expect(await enqueueDirectorAlert({ title: "💼 Кандидат оставил номер", body: "тест", tag, kind: "oversight",
      recipientPermission: "vacancies.view", recipientAgentIds: [personal] })).toBe(true);
    await flushDirectorAlertQueue(NOW);
    const got = (await prisma.notification.findMany({ where: { tag }, select: { agentId: true } })).map(n => n.agentId);
    expect(got).toContain(personal);
    expect(got).not.toContain(other);
  });
  it("личный получатель отключён — уходит запасному кругу, сигнал не теряется", async () => {
    const gone = await createTestAgent(`Отключён-кандидаты ${runId}`, "DIRECTOR");
    const other = await createTestAgent(`Круг-запас ${runId}`, "DIRECTOR");
    agentIds.push(gone, other);
    await prisma.agent.update({ where: { id: gone }, data: { isActive: false } });
    const tag = `candidate-fallback-${runId}`;
    tags.push(tag);
    await enqueueDirectorAlert({ title: "💼 Кандидат оставил номер", body: "тест", tag, kind: "oversight",
      recipientPermission: "vacancies.view", recipientAgentIds: [gone] });
    await flushDirectorAlertQueue(NOW);
    const got = (await prisma.notification.findMany({ where: { tag }, select: { agentId: true } })).map(n => n.agentId);
    expect(got).toContain(other);
    expect(got).not.toContain(gone);
  });
});
