import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";

/**
 * №168 (ночная проверка 24.09): повтор задания реактивации после таймаута
 * дублировал сообщение клиенту и задачу «Перезвонить» у агента.
 *
 * Медленный Meta (до ~67 с своих повторов) дольше срока попытки — раннер
 * перестаёт ждать, задание уходит в повтор, а первая попытка всё равно
 * досылает. Повтор отправлял ещё раз: замка «уже отправлено на этой неделе» не
 * было. Здесь отправка подменена (сеть не нужна), база настоящая: обработчик
 * зовётся дважды подряд, как его позвала бы очередь после таймаута.
 */

const { deliverToConversation } = vi.hoisted(() => ({
  deliverToConversation: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock("../src/lib/conversationDelivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/conversationDelivery.js")>()),
  findClientDeliveryTarget: vi.fn(async () => ({ kind: "telegram" as const, id: "tg-reactivation-test", subscriberId: "1" })),
  deliverToConversation,
}));

const { prisma } = await import("../src/db.js");
const { clientReactivationJob } = await import("../src/jobs/clientReactivation.js");
const { reactivationWeekKey } = await import("../src/lib/reactivationCampaign.js");

const runId = Date.now();
let agentId: string;
const clientIds: string[] = [];

async function makeColdClient() {
  const c = await prisma.client.create({
    data: {
      fullName: `Остывший клиент ${runId}-${clientIds.length}`,
      phone: `+992931${String(runId).slice(-4)}${String(clientIds.length).padStart(2, "0")}`,
      source: "PHONE_CALL",
      kind: "BUYER",
      status: "COLD",
      // Давно заведён и ни разу не было контакта — «давно без контакта» по общему
      // правилу (16.11.2026), задание перепроверяет его перед отправкой.
      createdAt: new Date(Date.now() - 400 * 86_400_000),
      assignedAgentId: agentId,
      assignedAt: new Date(),
      acceptedAt: new Date(),
    },
  });
  clientIds.push(c.id);
  return c;
}

async function reactivationRows(clientId: string) {
  return prisma.interaction.findMany({
    where: { clientId, type: "SYSTEM", notes: { startsWith: "[reactivation]" } },
  });
}

let wasEnabled = false;
beforeAll(async () => {
  const settings = await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  wasEnabled = settings.reactivationEnabled;
  await prisma.settings.update({ where: { id: "singleton" }, data: { reactivationEnabled: true } });
  agentId = (
    await prisma.agent.create({
      data: {
        fullName: `Агент реактивации ${runId}`,
        phone: `+992932${String(runId).slice(-6)}`,
        role: "AGENT",
        passwordHash: await bcrypt.hash("x", 4),
      },
    })
  ).id;
});

afterAll(async () => {
  await prisma.settings.update({ where: { id: "singleton" }, data: { reactivationEnabled: wasEnabled } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.botConversation.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.$disconnect();
});

beforeEach(() => {
  deliverToConversation.mockClear();
});

describe("задание реактивации одному клиенту", () => {
  it("завершённое назначение не получает реактивацию", async () => {
    const client = await makeColdClient();
    await prisma.client.update({ where: { id: client.id }, data: { status: "CONTACTED", assignmentCompletedAt: new Date() } });
    await clientReactivationJob.run({ clientId: client.id, weekKey: reactivationWeekKey(new Date()) });
    expect(deliverToConversation).not.toHaveBeenCalled();
    expect(await reactivationRows(client.id)).toHaveLength(0);
  });

  it("выключение отменяет задание и освобождает срок", async () => {
    const client = await makeColdClient();
    const now = new Date();
    const payload = { clientId: client.id, weekKey: reactivationWeekKey(now), reservedAt: now.toISOString() };
    await prisma.client.update({ where: { id: client.id }, data: { reactivationAttemptAt: now } });
    const { enqueueBackgroundJob } = await import("../src/jobs/enqueue.js");
    const dedupeKey = `reactivation:${client.id}:${payload.weekKey}`;
    await enqueueBackgroundJob({ type: clientReactivationJob.type, payload, dedupeKey, maxAttempts: 5 });
    try {
      const job = await prisma.backgroundJob.findUniqueOrThrow({ where: { dedupeKey } });
      await prisma.settings.update({ where: { id: "singleton" }, data: { reactivationEnabled: false } });
      await clientReactivationJob.run(clientReactivationJob.schema.parse(job.payload), { attempt: 2 });
      expect(deliverToConversation).not.toHaveBeenCalled();
      expect((await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).reactivationAttemptAt).toBeNull();
    } finally {
      await prisma.backgroundJob.deleteMany({ where: { dedupeKey } });
      await prisma.settings.update({ where: { id: "singleton" }, data: { reactivationEnabled: true } });
    }
  });

  it("повтор той же недели (после таймаута первой попытки) не шлёт второе сообщение и не заводит вторую задачу", async () => {
    const client = await makeColdClient();
    const payload = { clientId: client.id, weekKey: reactivationWeekKey(new Date()) };

    await clientReactivationJob.run(payload);
    await clientReactivationJob.run(payload);

    expect(deliverToConversation).toHaveBeenCalledTimes(1);
    const rows = await reactivationRows(client.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].nextAction).toContain("Перезвонить");
  });

  // Ревью 24.12.2026 (поток O): отказ в WhatsApp, доставка в Telegram — проверка по человеку, а не по виду чата.
  it("человек просил не писать в своём WhatsApp — в Telegram реактивация тоже не идёт", async () => {
    const client = await makeColdClient();
    await prisma.botConversation.create({ data: { channel: "WHATSAPP", subscriberId: `reactivation-opt-out-${runId}`, messages: [],
      clientId: client.id, optedOutAt: new Date() } });
    await clientReactivationJob.run({ clientId: client.id, weekKey: reactivationWeekKey(new Date()) });
    expect(deliverToConversation).not.toHaveBeenCalled();
  });

  it("реактивация прошлой недели новую не блокирует", async () => {
    const client = await makeColdClient();
    const lastWeek = new Date(Date.now() - 7 * 24 * 3600_000);
    await prisma.interaction.create({
      data: {
        clientId: client.id,
        actorKind: "SYSTEM",
        type: "SYSTEM",
        notes: "[reactivation] Реактивация: сообщение отправлено",
        createdAt: lastWeek,
      },
    });

    await clientReactivationJob.run({ clientId: client.id, weekKey: reactivationWeekKey(new Date()) });

    expect(deliverToConversation).toHaveBeenCalledTimes(1);
    expect(await reactivationRows(client.id)).toHaveLength(2);
  });

  it("ждёт отправку дольше медленного Meta (~67 с своих повторов)", () => {
    expect(clientReactivationJob.timeoutMs ?? 60_000).toBeGreaterThan(70_000);
  });
});
