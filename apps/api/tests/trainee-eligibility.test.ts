/**
 * Режим «Стажёр» (29.11.2026): одна дверь «может ли сотрудник получать реальных клиентов»
 * и сеть записи/чтения в db.ts (lib/trainee/trainingScope.ts). База нужна.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { runAsActor } from "../src/lib/requestActor.js";
import { acceptingLeadsWhere } from "../src/services/leads/selection.js";
import { checkManualAssignTarget } from "../src/lib/manualAssignTarget.js";
import { canReceiveRealClients, isTraineeAgent } from "../src/lib/trainee/eligibility.js";
import { invalidateTrainingScopeCache, isTrainingPhone } from "../src/lib/trainee/trainingScope.js";
import { buildContactFooter } from "../src/lib/reelsCaptionTemplate.js";

const runId = String(Date.now()).slice(-6);
let traineeId = "";
let agentId = "";
const clientIds: string[] = [];

beforeAll(async () => {
  const trainee = await prisma.agent.create({
    data: { fullName: "Стажёр Тест", phone: `+992930${runId}`, role: "AGENT", passwordHash: "x", isTrainee: true, traineeSince: new Date() },
  });
  const agent = await prisma.agent.create({ data: { fullName: "Агент Тест", phone: `+992931${runId}`, role: "AGENT", passwordHash: "x" } });
  traineeId = trainee.id;
  agentId = agent.id;
  invalidateTrainingScopeCache();
}, 120_000);

afterAll(async () => {
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: { in: [traineeId, agentId] } } });
  invalidateTrainingScopeCache();
});

describe("одна дверь", () => {
  it("canReceiveRealClients и isTraineeAgent", async () => {
    expect(canReceiveRealClients({ isActive: true, isTrainee: true })).toBe(false);
    expect(canReceiveRealClients({ isActive: true, isTrainee: false })).toBe(true);
    expect(canReceiveRealClients({ isActive: false, isTrainee: false })).toBe(false);
    expect(await isTraineeAgent(traineeId)).toBe(true);
    expect(await isTraineeAgent(agentId)).toBe(false);
  });

  it("очередь лидов стажёра не видит", async () => {
    const ids = (await prisma.agent.findMany({ where: { ...acceptingLeadsWhere(), id: { in: [traineeId, agentId] } }, select: { id: true } })).map((a) => a.id);
    expect(ids).not.toContain(traineeId);
  });

  it("ручная передача стажёру — отказ с понятным текстом", async () => {
    const res = await checkManualAssignTarget(traineeId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/стажёр/i);
  });

  it("номер стажёра в подписи поста не появляется", () => {
    const footer = buildContactFooter({ fullName: "Стажёр Тест", phone: `+992930${runId}`, isTrainee: true } as never);
    expect(footer).not.toContain(`930${runId}`);
  });
});

describe("дверь записи и чтения", () => {
  it("реальная карточка на стажёра не записывается (create и update)", async () => {
    const c = await prisma.client.create({
      data: { fullName: "Живой клиент", phone: `+992932${runId}`, source: "WEBSITE", assignedAgentId: traineeId },
    });
    clientIds.push(c.id);
    expect(c.assignedAgentId).toBeNull();
    expect(c.isTraining).toBe(false);
    const u = await prisma.client.update({ where: { id: c.id }, data: { assignedAgentId: traineeId } });
    expect(u.assignedAgentId).toBeNull();
    const ok = await prisma.client.update({ where: { id: c.id }, data: { assignedAgentId: agentId } });
    expect(ok.assignedAgentId).toBe(agentId);
  });

  it("карточка, заведённая стажёром, — учебная, его, с ненабираемым номером", async () => {
    const c = await runAsActor(traineeId, async () =>
      await prisma.client.create({ data: { fullName: "Учебный", phone: `+992933${runId}`, source: "WEBSITE" } }),
    );
    clientIds.push(c.id);
    expect(c.isTraining).toBe(true);
    expect(c.assignedAgentId).toBe(traineeId);
    expect(isTrainingPhone(c.phone)).toBe(true);
  });

  it("отчёты не видят учебную, стажёр и ссылка по id — видят", async () => {
    invalidateTrainingScopeCache();
    const training = clientIds[1];
    const systemCount = await prisma.client.count({ where: { id: { in: clientIds } } });
    expect(systemCount).toBe(1);
    const asTrainee = await runAsActor(traineeId, async () => await prisma.client.count({ where: { id: { in: clientIds } } }));
    expect(asTrainee).toBe(2);
    expect(await prisma.client.findFirst({ where: { id: training } })).not.toBeNull();
    expect(await prisma.client.count({ where: { id: { in: clientIds }, isTraining: true } })).toBe(1);
    const grouped = await prisma.client.groupBy({ by: ["isTraining"], where: { id: { in: clientIds } }, _count: true });
    expect(grouped.map((g) => g.isTraining)).toEqual([false]);
  });

  it("updateMany на стажёра трогает только учебные", async () => {
    const res = await prisma.client.updateMany({ where: { id: { in: clientIds } }, data: { assignedAgentId: traineeId } });
    expect(res.count).toBe(1);
    const real = await prisma.client.findUnique({ where: { id: clientIds[0] } });
    expect(real?.assignedAgentId).toBe(agentId);
  });
});
