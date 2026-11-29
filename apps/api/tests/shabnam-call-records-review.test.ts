import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * РЕВЬЮ PR #551 (29.11.2026): находки независимого ревью по новым инструментам Шабнам.
 *  1. explain_property отдавал заметки «только для проверки» (investigationOnly) из карточки продавца любому,
 *     кому открыт разбор: агенту объекта, роли СБ: canViewInvestigations — только директор и админ.
 *  2. Номер клиента в имени карточки («Входящий +992…») и в резюме разбора звонка уходил в ответ без маски.
 *  3. Журнал правок и звонки выбирались по возрастанию с пределом — у объекта с длинной историей пропадали
 *     САМЫЕ СВЕЖИЕ события. Удалённый объект разбирался как живой.
 * Данные придуманы; к сети, Telegram и поставщику расшифровки тест не ходит.
 */
const { prisma } = await import("../src/db.js");
const { loadAgentAccess } = await import("../src/auth/middleware.js");
const { actorFromAccess } = await import("../src/ai/assistant/actor.js");
const { findAssistantToolPlugin } = await import("../src/ai/assistant/tools/index.js");
const { runAssistantToolPlugin } = await import("../src/ai/assistant/tools/run.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const runId = `${Date.now()}`.slice(-6);
const agentIds: string[] = [];
const clientIds: string[] = [];
const propertyIds: string[] = [];
let directorId: string, securityId: string, agentId: string;
let propertyShortId: number, longPropertyShortId: number, deletedPropertyShortId: number;
let callId: string;
const SECRET_NOTE = `Проверка СБ ${runId}: продавец просил вести сделку мимо CRM`;
// Номера придуманы; в ответе без права clients.viewPhone их цифр быть не должно.
const NAME_PHONE = `+99290${runId}7`;
const SUMMARY_PHONE = `+99291${runId}8`;
const digitsOf = (phone: string) => phone.replace(/\D/gu, "");

async function run(tool: string, id: string, args: Record<string, unknown>) {
  const access = (await loadAgentAccess(id))!;
  const plugin = findAssistantToolPlugin(tool)!;
  return (await runAssistantToolPlugin(plugin, args, actorFromAccess(id, access, "telegram-private"), { channel: "telegram" })) as Record<string, any>;
}

beforeAll(async () => {
  await prisma.settings.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", shabnamCallRecordsEnabled: true, shabnamExplainPropertyEnabled: true },
    update: { shabnamCallRecordsEnabled: true, shabnamExplainPropertyEnabled: true },
  });
  const mk = async (fullName: string, role: string) => {
    const row = await prisma.agent.create({
      data: { fullName, phone: `+99294${runId}${agentIds.length}`, role: role as never, passwordHash: "x" },
    });
    agentIds.push(row.id);
    return row.id;
  };
  directorId = await mk(`Директор ревью ${runId}`, "DIRECTOR");
  securityId = await mk(`СБ ревью ${runId}`, "SECURITY");
  agentId = await mk(`Агент ревью ${runId}`, "AGENT");

  const accepted = { assignedAt: new Date("2026-10-15T05:00:00Z"), acceptedAt: new Date("2026-10-15T05:10:00Z") };
  const seller = await prisma.client.create({
    data: {
      fullName: `Входящий ${NAME_PHONE}`, phone: NAME_PHONE, source: "PHONE_CALL", kind: "SELLER", status: "NEW",
      assignedAgentId: agentId, ...accepted,
    },
  });
  clientIds.push(seller.id);

  const mkProperty = async (title: string, extra: Record<string, unknown> = {}) => {
    const row = await prisma.property.create({
      data: {
        title, type: "APARTMENT", areaSqm: 80, rooms: 3, price: 500000, currency: "TJS", condition: "GOOD",
        sellerClientId: seller.id, createdById: agentId, assignedAgentId: agentId, createdAt: new Date("2026-10-01T07:00:00Z"),
        ...extra,
      } as never,
    });
    propertyIds.push(row.id);
    return row;
  };
  propertyShortId = (await mkProperty(`Квартира ревью ${runId}`)).shortId;

  // Заметка службы безопасности в карточке продавца (как пишет lib/sellerPropertyMissingAntifraud.ts).
  await prisma.interaction.createMany({
    data: [
      { clientId: seller.id, type: "SYSTEM", actorKind: "SYSTEM", notes: SECRET_NOTE, investigationOnly: true, createdAt: new Date("2026-11-01T06:00:00Z") },
      { clientId: seller.id, type: "SYSTEM", actorKind: "AI", notes: `Обычная заметка ИИ ${runId}`, createdAt: new Date("2026-11-02T06:00:00Z") },
    ] as never,
  });

  callId = (await prisma.interaction.create({
    data: {
      clientId: seller.id, agentId, type: "CALL", notes: "Звонок через CRM", createdAt: new Date("2026-11-05T08:00:00Z"),
      recordingUrl: "2026/11/05/out-review-1.mp3", recordingDurationSec: 90,
      transcript: `Агент: Салом.\nКлиент: Запишите второй номер ${SUMMARY_PHONE}.`,
    },
  })).id;
  await prisma.callAnalysis.create({
    data: { interactionId: callId, agentId, score: 60, objections: [], agreements: [], summary: `Продавец дал второй номер ${SUMMARY_PHONE}` },
  });

  // Объект с длинной историей: 205 правок, последняя — 20.11.
  const longProperty = await mkProperty(`Объект с длинной историей ${runId}`);
  longPropertyShortId = longProperty.shortId;
  const base = new Date("2026-10-02T06:00:00Z").getTime();
  await prisma.auditLog.createMany({
    data: Array.from({ length: 205 }, (_, i) => ({
      action: "PROPERTY_FIELDS_CHANGED", entityType: "Property", entityId: longProperty.id, agentId: null, agentName: "Система",
      createdAt: new Date(base + i * 3_600_000),
      meta: { changes: [{ field: "description", label: "Описание", was: `вариант ${i}`, becomes: `вариант ${i + 1}` }] },
    })),
  });
  await prisma.auditLog.create({
    data: {
      action: "PROPERTY_FIELDS_CHANGED", entityType: "Property", entityId: longProperty.id, agentId: null, agentName: "Система",
      createdAt: new Date("2026-11-20T06:00:00Z"),
      meta: { changes: [{ field: "description", label: "Описание", was: "старое", becomes: `САМАЯ ПОСЛЕДНЯЯ ПРАВКА ${runId}` }] },
    },
  });

  deletedPropertyShortId = (await mkProperty(`Удалённый объект ${runId}`, { deletedAt: new Date("2026-11-10T06:00:00Z") })).shortId;
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { entityId: { in: propertyIds } } });
  await prisma.aiAssistantAuditLog.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await deleteAgentsWithTraces(agentIds);
});

describe("explain_property: заметки «только для проверки»", () => {
  it("агент объекта и роль СБ (без права на скрытые заметки, правило CRM: только директор и админ) заметку не видят, обычную — видят", async () => {
    for (const id of [agentId, securityId]) {
      const out = await run("explain_property", id, { object: String(propertyShortId) });
      expect(out.error).toBeUndefined();
      const text = JSON.stringify(out);
      expect(text).not.toContain("Проверка СБ");
      expect(text).toContain(`Обычная заметка ИИ ${runId}`);
    }
  });

  it("директор (право clients.securityReview) видит", async () => {
    const out = await run("explain_property", directorId, { object: String(propertyShortId) });
    expect(JSON.stringify(out)).toContain("Проверка СБ");
  });
});

describe("номера клиента в ответах инструментов звонков", () => {
  it("без права видеть номер: ни в имени, ни в резюме, ни в тексте нет цифр номера", async () => {
    const outs = [
      await run("find_calls", securityId, { object: String(propertyShortId) }),
      await run("get_call_transcript", securityId, { callId }),
      await run("explain_property", securityId, { object: String(propertyShortId) }),
      await run("find_calls", agentId, { object: String(propertyShortId) }),
    ];
    expect(outs[0].items).toHaveLength(1);
    expect(outs[0].items[0].client.name).toContain("Входящий");
    for (const out of outs) {
      const text = JSON.stringify(out).replace(/\D/gu, "");
      expect(text).not.toContain(digitsOf(NAME_PHONE));
      expect(text).not.toContain(digitsOf(SUMMARY_PHONE));
    }
  });

  it("директору имя карточки — как в экране CRM, с номером", async () => {
    const out = await run("find_calls", directorId, { object: String(propertyShortId) });
    expect(out.items[0].client.name).toContain(NAME_PHONE);
  });
});

describe("explain_property: длинная история и удалённые объекты", () => {
  it("у объекта с 206 правками последняя правка есть, а обрезка названа", async () => {
    const out = await run("explain_property", directorId, { object: String(longPropertyShortId) });
    expect(out.error).toBeUndefined();
    const timeline = JSON.stringify(out.timeline);
    expect(timeline).toContain(`САМАЯ ПОСЛЕДНЯЯ ПРАВКА ${runId}`);
    expect(out.timeline.at(-1).what).toContain("САМАЯ ПОСЛЕДНЯЯ ПРАВКА");
    // Хронология идёт по времени.
    const times = out.timeline.map((r: { at: string }) => r.at);
    expect([...times].sort()).toEqual(times);
    expect(JSON.stringify(out.truncated)).toContain("показаны последние 200 из 206");
  });

  it("удалённый объект (в Корзине) не разбирается", async () => {
    const out = await run("explain_property", directorId, { object: String(deletedPropertyShortId) });
    expect(out.error).toContain("Корзине");
  });
});
