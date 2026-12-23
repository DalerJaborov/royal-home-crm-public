import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * ВЛОЖЕННЫЙ runAsActor НЕ ТЕРЯЕТ СЕАНС ЗАПРОСА (24.12.2026).
 *
 * Окно подтверждения личности привязано к сеансу устройства (lib/stepUp.ts). Двери, которые заново
 * ставят «кто действует» (откат и подтверждение действий Шабнам, инструменты помощника), звали
 * runAsActor без сеанса и затирали его: подтверждённая отмена действия всегда получала 428.
 * Теперь без явного сеанса берётся сеанс внешнего контекста — только если это тот же сотрудник.
 */

const { prisma } = await import("../src/db.js");
const { runAsActor, currentSessionIdFor } = await import("../src/lib/requestActor.js");
const { grantSessionElevation, revokeElevation, isElevated } = await import("../src/lib/stepUp.js");
const { confirmAssistantAction, createPendingAssistantAction, undoAssistantAction } = await import("../src/lib/assistantActions.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { actorFor, cleanupAssistantActionAgents, makeTestExecutor } = await import("./helpers/assistantActionFixture.js");

const runId = String(Date.now()).slice(-8);
let ownerId = "";
const unregisters: Array<() => void> = [];

beforeAll(async () => {
  ownerId = await createTestAgent(`Окно в действиях ${runId}`);
});

afterEach(() => {
  while (unregisters.length) unregisters.pop()!();
  revokeElevation(ownerId);
});

afterAll(async () => {
  await cleanupAssistantActionAgents([ownerId]);
  await prisma.$disconnect();
});

describe("сеанс во вложенном runAsActor", () => {
  it("тот же сотрудник без явного сеанса — сеанс внешнего запроса", () => {
    const sid = randomUUID();
    expect(runAsActor(ownerId, () => runAsActor(ownerId, () => currentSessionIdFor(ownerId)), sid)).toBe(sid);
  });

  it("другой сотрудник чужой сеанс не наследует; явный сеанс важнее внешнего", () => {
    const sid = randomUUID();
    const other = randomUUID();
    expect(runAsActor(ownerId, () => runAsActor(other, () => currentSessionIdFor(other)), sid)).toBeUndefined();
    const inner = randomUUID();
    expect(runAsActor(ownerId, () => runAsActor(ownerId, () => currentSessionIdFor(ownerId), inner), sid)).toBe(inner);
  });

  it("окно, открытое сеансу, видно внутри вложенной двери того же сотрудника", () => {
    const sid = randomUUID();
    grantSessionElevation(ownerId, sid);
    expect(runAsActor(ownerId, () => runAsActor(ownerId, () => isElevated(ownerId)), sid)).toBe(true);
  });

  it("действие Шабнам с подтверждением личности: подтверждённый сеанс исполняет и отменяет без 428", async () => {
    const tool = `test_stepup_${runId}`;
    const fx = makeTestExecutor(tool, { stepUp: true });
    unregisters.push(fx.unregister);
    fx.store.set("p1", { price: 450_000 });
    const sid = randomUUID();
    grantSessionElevation(ownerId, sid);
    const inRequest = <T>(fn: () => Promise<T>) => runAsActor(ownerId, async () => await fn(), sid);
    const action = await inRequest(() => createPendingAssistantAction(actorFor(ownerId), tool, { key: "p1", price: 420_000 }));
    await inRequest(() => confirmAssistantAction(action.id, actorFor(ownerId)));
    expect(fx.store.get("p1")!.price).toBe(420_000);
    const undone = await inRequest(() => undoAssistantAction(action.id, actorFor(ownerId)));
    expect(undone.action.status).toBe("UNDONE");
    expect(fx.store.get("p1")!.price).toBe(450_000);
  });
});
