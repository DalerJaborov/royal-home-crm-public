import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { grantElevation } from "../src/lib/stepUp.js";
import { holdRows, waitBlocked } from "./helpers/heldRows.js";

/**
 * КЛИЕНТ НЕ УХОДИТ В КОРЗИНУ ВМЕСТЕ С ТОЛЬКО ЧТО ЗАВЕДЁННОЙ СДЕЛКОЙ ИЛИ ОБЪЕКТОМ (26.12.2026). Проверка «нет сделок и
 * объектов в работе» шла до записи и без замка карточки: сделка пропадала с доски, объект оставался в резерве.
 */
const RUN = `${Date.now()}`.slice(-7);
let agentId = "";
let directorId = "";
let agentToken = "";
let directorToken = "";
let districtId = "";
const clientIds: string[] = [];
const propertyIds: string[] = [];

async function makeClient(kind: "BUYER" | "SELLER" = "BUYER") {
  const c = await prisma.client.create({
    data: { fullName: `Корзина ${RUN}-${clientIds.length}`, phone: `+99290${clientIds.length}${RUN}`, source: "PHONE_CALL", kind, assignedAgentId: agentId, acceptedAt: new Date() },
  });
  clientIds.push(c.id);
  return c.id;
}
async function makeProperty() {
  const p = await prisma.property.create({
    data: { title: `Корзина ${RUN}`, type: "APARTMENT", areaSqm: 50, price: 100000, currency: "TJS", districtId, address: `Корзина ${RUN}`, condition: "GOOD" },
  });
  propertyIds.push(p.id);
  return p.id;
}
const trash = (id: string) => request(app).delete(`/api/v1/clients/${id}`).set("Authorization", `Bearer ${directorToken}`).then((r) => r);
const inTrash = async (id: string) => !!(await prisma.client.findUniqueOrThrow({ where: { id } })).deletedAt;

beforeAll(async () => {
  districtId = (await prisma.district.create({ data: { name: `Корзина ${RUN}` } })).id;
  agentId = (await prisma.agent.create({ data: { fullName: `Агент корзины ${RUN}`, phone: `+99291${RUN}`, role: "AGENT", passwordHash: "x" } })).id;
  directorId = (await prisma.agent.create({ data: { fullName: `Директор корзины ${RUN}`, phone: `+99292${RUN}`, role: "DIRECTOR", passwordHash: "x" } })).id;
  agentToken = signAccessToken({ sub: agentId, role: "AGENT" });
  directorToken = signAccessToken({ sub: directorId, role: "DIRECTOR" });
  grantElevation(directorId);
});
afterAll(async () => {
  const made = await prisma.property.findMany({ where: { OR: [{ id: { in: propertyIds } }, { sellerClientId: { in: clientIds } }] }, select: { id: true } });
  await prisma.deal.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.property.deleteMany({ where: { id: { in: made.map((p) => p.id) } } });
  await prisma.agent.deleteMany({ where: { id: { in: [agentId, directorId] } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("Корзина клиента против параллельной работы по нему", () => {
  it("сделку завели, пока шло удаление, — удаление отказывает", async () => {
    const [clientId, propertyId] = [await makeClient(), await makeProperty()];
    const held = await holdRows("Client", [clientId]);
    const pending = trash(clientId);
    expect(await waitBlocked(1)).toBeGreaterThan(0);
    await held.release((tx) => tx.deal.create({ data: { clientId, propertyId, agentId, stage: "NEGOTIATION" } }));
    expect((await pending).status).toBe(409);
    expect(await inTrash(clientId)).toBe(false);
  });

  it("два настоящих запроса сразу — успешен ровно один", async () => {
    for (let i = 0; i < 4; i++) {
      const [clientId, propertyId] = [await makeClient(), await makeProperty()];
      const [deleted, deal] = await Promise.all([
        trash(clientId),
        request(app).post("/api/v1/deals").set("Authorization", `Bearer ${agentToken}`).send({ clientId, propertyId, agentId }).then((r) => r),
      ]);
      expect([deleted.status === 200, deal.status === 201].filter(Boolean)).toHaveLength(1);
      expect(await inTrash(clientId)).toBe(deleted.status === 200);
      expect((await prisma.property.findUniqueOrThrow({ where: { id: propertyId } })).status).toBe(deal.status === 201 ? "RESERVED" : "AVAILABLE");
    }
  });

  it("отменённую сделку возвращают, пока клиента удаляют, — возврат отказывает, объект не в резерве", async () => {
    const [clientId, propertyId] = [await makeClient(), await makeProperty()];
    const deal = await prisma.deal.create({ data: { clientId, propertyId, agentId, stage: "CANCELLED" } });
    const held = await holdRows("Client", [clientId]);
    const pending = request(app).patch(`/api/v1/deals/${deal.id}`).set("Authorization", `Bearer ${directorToken}`).send({ stage: "NEGOTIATION" }).then((r) => r);
    await waitBlocked(1);
    await held.release((tx) => tx.client.update({ where: { id: clientId }, data: { deletedAt: new Date() } }));
    expect((await pending).status).toBe(409);
    expect((await prisma.deal.findUniqueOrThrow({ where: { id: deal.id } })).stage).toBe("CANCELLED");
    expect((await prisma.property.findUniqueOrThrow({ where: { id: propertyId } })).status).toBe("AVAILABLE");
  });

  it("объект заводят продавцу, которого в эту секунду удалили, — отказ, объекта без собственника нет", async () => {
    const sellerId = await makeClient("SELLER");
    const held = await holdRows("Client", [sellerId]);
    const pending = request(app).post("/api/v1/properties").set("Authorization", `Bearer ${agentToken}`).send({
      type: "APARTMENT", areaSqm: 40, rooms: 1, floor: 2, totalFloors: 5, windowCount: 2, price: 200000, currency: "TJS",
      districtId, address: `Продавец в корзине ${RUN}`, condition: "GOOD", clientId: sellerId,
    }).then((r) => r);
    await waitBlocked(1);
    await held.release((tx) => tx.client.update({ where: { id: sellerId }, data: { deletedAt: new Date() } }));
    expect((await pending).status).toBe(409);
    expect(await prisma.property.count({ where: { sellerClientId: sellerId } })).toBe(0);
  });
});
