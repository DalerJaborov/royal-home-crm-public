import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

/** Что выполнить, пока одобренная заявка пытается удалить карточку; удаление при этом отказывает. */
const during = vi.hoisted(() => ({ client: null as null | (() => Promise<unknown>), property: null as null | (() => Promise<unknown>) }));
vi.mock("../src/lib/trashClient.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/trashClient.js")>();
  return { ...real, trashClient: async (...args: Parameters<typeof real.trashClient>) => {
    if (!during.client) return real.trashClient(...args);
    await during.client();
    return { ok: false as const, status: 409 as const, error: "У клиента есть активная сделка" };
  } };
});
vi.mock("../src/lib/trashProperty.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/trashProperty.js")>();
  return { ...real, trashProperty: async (...args: Parameters<typeof real.trashProperty>) => {
    if (!during.property) return real.trashProperty(...args);
    await during.property();
    return { ok: false as const, status: 409 as const, error: "По объекту есть сделка" };
  } };
});

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { grantElevation } = await import("../src/lib/stepUp.js");
const { holdRows, waitBlocked } = await import("./helpers/heldRows.js");

/**
 * ПО КАРТОЧКЕ ЖДЁТ ОДНА ЗАЯВКА НА УДАЛЕНИЕ (26.12.2026). Две, поданные одновременно с разных устройств, проходили обе:
 * руководитель отклонял одну, а по второй карточку всё равно можно было удалить.
 */
const RUN = `${Date.now()}`.slice(-7);
let agentId = "";
let adminId = "";
let districtId = "";
let agentToken = "";
let adminToken = "";
let clientId = "";
let propertyId = "";

const kinds = [
  { name: "клиент", table: "Client" as const, id: () => clientId, base: "clients", reason: "OTHER",
    pending: () => prisma.clientDeleteRequest.findMany({ where: { clientId, status: "PENDING" } }),
    file: () => prisma.clientDeleteRequest.create({ data: { clientId, requestedById: agentId, reason: "OTHER", comment: "новая" } }),
    wipe: () => prisma.clientDeleteRequest.deleteMany({ where: { clientId } }),
    find: (id: string) => prisma.clientDeleteRequest.findUniqueOrThrow({ where: { id } }) },
  { name: "объект", table: "Property" as const, id: () => propertyId, base: "properties", reason: "OTHER",
    pending: () => prisma.propertyDeleteRequest.findMany({ where: { propertyId, status: "PENDING" } }),
    file: () => prisma.propertyDeleteRequest.create({ data: { propertyId, requestedById: agentId, reason: "OTHER", comment: "новая" } }),
    wipe: () => prisma.propertyDeleteRequest.deleteMany({ where: { propertyId } }),
    find: (id: string) => prisma.propertyDeleteRequest.findUniqueOrThrow({ where: { id } }) },
];

beforeAll(async () => {
  districtId = (await prisma.district.create({ data: { name: `Заявки ${RUN}` } })).id;
  agentId = (await prisma.agent.create({ data: { fullName: `Агент заявок ${RUN}`, phone: `+99291${RUN}`, role: "AGENT", passwordHash: "x" } })).id;
  adminId = (await prisma.agent.create({ data: { fullName: `Админ заявок ${RUN}`, phone: `+99292${RUN}`, role: "ADMIN", passwordHash: "x" } })).id;
  agentToken = signAccessToken({ sub: agentId, role: "AGENT" });
  adminToken = signAccessToken({ sub: adminId, role: "ADMIN" });
  grantElevation(adminId);
  clientId = (await prisma.client.create({ data: { fullName: `Заявка ${RUN}`, phone: `+99293${RUN}`, source: "PHONE_CALL", assignedAgentId: agentId, acceptedAt: new Date() } })).id;
  propertyId = (await prisma.property.create({ data: { title: `Заявка ${RUN}`, type: "APARTMENT", areaSqm: 50, price: 100000, currency: "TJS", districtId, address: `Заявка ${RUN}`, condition: "GOOD", intakeAgentId: agentId, assignedAgentId: agentId } })).id;
});
afterAll(async () => {
  for (const k of kinds) await k.wipe();
  await prisma.interaction.deleteMany({ where: { clientId } });
  await prisma.client.deleteMany({ where: { id: clientId } });
  await prisma.property.deleteMany({ where: { id: propertyId } });
  await prisma.idempotencyKey.deleteMany({ where: { agentId: { in: [agentId, adminId] } } });
  await prisma.agent.deleteMany({ where: { id: { in: [agentId, adminId] } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe.each(kinds)("заявка на удаление: $name", (k) => {
  it("две одновременные с разными ключами повтора — в очереди одна, второй ответ 409", async () => {
    await k.wipe();
    const send = (token: string, key: string) => request(app).post(`/api/v1/${k.base}/${k.id()}/delete-request`)
      .set("Authorization", `Bearer ${token}`).set("Idempotency-Key", `${key}-${k.base}-${RUN}`).send({ reason: k.reason, comment: "Просим удалить карточку" }).then((r) => r);
    const held = await holdRows(k.table, [k.id()]);
    const pending = [send(agentToken, "phone"), send(adminToken, "desk")];
    expect(await waitBlocked(2)).toBeGreaterThanOrEqual(2);
    await held.release();
    expect((await Promise.all(pending)).map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await k.pending()).toHaveLength(1);
  });

  it("удалить не вышло, а за это время подали новую — ждёт одна, прежняя закрыта с пояснением", async () => {
    await k.wipe();
    const first = await k.file();
    during[k.table === "Client" ? "client" : "property"] = () => k.file();
    const res = await request(app).post(`/api/v1/${k.base}/delete-requests/${first.id}/approve`).set("Authorization", `Bearer ${adminToken}`).send({});
    during.client = during.property = null;
    expect(res.status).toBe(409);
    expect(await k.pending()).toHaveLength(1);
    expect(await k.find(first.id)).toMatchObject({ status: "REJECTED", decidedById: null, decisionNote: expect.stringContaining("другая заявка") });
  });

  it("новой не было — заявка возвращается в очередь, как раньше", async () => {
    await k.wipe();
    const first = await k.file();
    during[k.table === "Client" ? "client" : "property"] = async () => undefined;
    await request(app).post(`/api/v1/${k.base}/delete-requests/${first.id}/approve`).set("Authorization", `Bearer ${adminToken}`).send({});
    during.client = during.property = null;
    expect(await k.find(first.id)).toMatchObject({ status: "PENDING", decidedById: null, decidedAt: null });
  });
});

it("сторож: заявку на удаление создают только две двери", () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const creators = fs.readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.startsWith("generated"))
    .filter((f) => /(client|property)DeleteRequest\.create/.test(fs.readFileSync(path.join(src, f), "utf8")))
    .map((f) => f.replace(/\\/g, "/")).sort();
  expect(creators).toEqual(["lib/clientDeleteRequest.ts", "lib/propertyDeleteRequest.ts"]);
});
