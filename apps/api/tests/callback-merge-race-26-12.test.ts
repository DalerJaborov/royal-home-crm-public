import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/workingHours.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/workingHours.js")>()),
  isWithinWorkingHours: async () => true,
}));
const duty = vi.hoisted(() => ({ operator: null as null | { id: string; sipExtension: string; phone: string | null } }));
vi.mock("../src/lib/telephony/dutyOperator.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/dutyOperator.js")>()),
  loadDutyOperator: async () => duty.operator,
}));

const { prisma } = await import("../src/db.js");
const { mergeClients } = await import("../src/lib/clientMerge.js");
const { loadPendingCallbackRequests } = await import("../src/lib/callbackRequests.js");
const { connectCallbackToOperator } = await import("../src/lib/telephony/callbackConnect.js");

/**
 * ПРОСЬБА О ЗВОНКЕ ПЕРЕЖИВАЕТ ОБЪЕДИНЕНИЕ КАРТОЧЕК (26.12.2026). Очередь и автодозвон читали просьбу дубля, слияние
 * переносило её на основную карточку, а читатель, не найдя дубль среди живых, закрывал её по id — клиенту не звонили.
 */
const RUN = `${Date.now()}`.slice(-7);
let agentId = "";
const clientIds: string[] = [];

async function pair() {
  const make = async (n: number) => {
    const c = await prisma.client.create({ data: { fullName: `Слияние ${RUN}-${clientIds.length}`, phone: `+9929${n}${clientIds.length}${RUN}`, source: "PHONE_CALL", assignedAgentId: agentId } });
    clientIds.push(c.id);
    return c.id;
  };
  const [primary, duplicate] = [await make(1), await make(2)];
  const callback = await prisma.callbackRequest.create({ data: { clientId: duplicate, channel: "LIVE_VOICE", topic: `merge-${RUN}` } });
  return { primary, duplicate, callbackId: callback.id };
}
/** Слияние встаёт ровно между чтением просьбы и поиском её карточки. */
function mergeBeforeRead(method: "findMany" | "findFirst", ids: { primary: string; duplicate: string }) {
  const real = (prisma.client[method] as (...a: unknown[]) => Promise<unknown>).bind(prisma.client);
  let merged = false;
  vi.spyOn(prisma.client, method).mockImplementation((async (args: { where?: { id?: unknown } }) => {
    const asked = JSON.stringify(args?.where?.id ?? null).includes(ids.duplicate);
    if (!merged && asked) {
      merged = true;
      await mergeClients(ids.primary, ids.duplicate, agentId, "проверка гонки");
    }
    return real(args);
  }) as never);
}
const callback = (id: string) => prisma.callbackRequest.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: `Оператор слияния ${RUN}`, phone: `+99293${RUN}`, role: "ADMIN", passwordHash: "x", sipExtension: `8${RUN}` } })).id;
  duty.operator = { id: agentId, sipExtension: `8${RUN}`, phone: null };
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await prisma.callbackRequest.deleteMany({ where: { topic: `merge-${RUN}` } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

describe("просьба о звонке и слияние карточек", () => {
  it("очередь оператора: перенесённая просьба остаётся открытой и видна на основной карточке", async () => {
    const ids = await pair();
    mergeBeforeRead("findMany", ids);
    await loadPendingCallbackRequests(500);
    vi.restoreAllMocks();
    expect(await callback(ids.callbackId)).toMatchObject({ clientId: ids.primary, doneAt: null });
    expect((await loadPendingCallbackRequests(500)).find((r) => r.id === ids.callbackId)?.clientId).toBe(ids.primary);
  });

  it("автодозвон: просьба не закрывается, её наберёт следующий проход", async () => {
    const ids = await pair();
    mergeBeforeRead("findFirst", ids);
    expect(await connectCallbackToOperator(ids.callbackId)).toBe("too_soon");
    expect(await callback(ids.callbackId)).toMatchObject({ clientId: ids.primary, doneAt: null });
  });

  it("карточка действительно в Корзине — просьба закрывается, как раньше", async () => {
    const ids = await pair();
    await prisma.client.update({ where: { id: ids.duplicate }, data: { deletedAt: new Date() } });
    expect(await connectCallbackToOperator(ids.callbackId)).toBe("closed");
    const { doneAt } = await callback(ids.callbackId);
    expect(Math.abs(doneAt!.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
