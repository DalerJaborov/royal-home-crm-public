import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { grantElevation } from "../src/lib/stepUp.js";
import { holdRows, waitBlocked } from "./helpers/heldRows.js";

/**
 * «УДАЛИТЬ НАВСЕГДА» НЕ СТИРАЕТ ВОССТАНОВЛЕННОГО КЛИЕНТА (26.12.2026). Корзина проверялась только в начале запроса:
 * карточку успевали восстановить, а стирание шло дальше и уносило её вместе с историей.
 */
const RUN = `${Date.now()}`.slice(-7);
let adminId = "";
let token = "";
const clientIds: string[] = [];

async function trashedClient() {
  const c = await prisma.client.create({
    data: { fullName: `Стирание ${RUN}-${clientIds.length}`, phone: `+99290${clientIds.length}${RUN}`, source: "PHONE_CALL", deletedAt: new Date() },
  });
  clientIds.push(c.id);
  await prisma.interaction.create({ data: { clientId: c.id, agentId: adminId, type: "SYSTEM", notes: "история клиента" } });
  const callback = await prisma.callbackRequest.create({ data: { clientId: c.id, channel: "LIVE_VOICE", topic: `purge-${RUN}` } });
  return { id: c.id, callbackId: callback.id };
}
const purge = (id: string) => request(app).delete(`/api/v1/clients/${id}/permanent`).set("Authorization", `Bearer ${token}`).then((r) => r);

beforeAll(async () => {
  adminId = (await prisma.agent.create({ data: { fullName: `Админ стирания ${RUN}`, phone: `+99291${RUN}`, role: "ADMIN", passwordHash: "x" } })).id;
  token = signAccessToken({ sub: adminId, role: "ADMIN" });
  grantElevation(adminId);
});
afterAll(async () => {
  await prisma.callbackRequest.deleteMany({ where: { topic: `purge-${RUN}` } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: adminId } });
});

describe("безвозвратное удаление против параллельной записи карточки", () => {
  it("карточку восстановили посреди запроса — 409, клиент, история и просьба о звонке целы", async () => {
    const { id, callbackId } = await trashedClient();
    const held = await holdRows("Client", [id]);
    const pending = purge(id);
    expect(await waitBlocked(1)).toBeGreaterThan(0);
    await held.release((tx) => tx.client.update({ where: { id }, data: { deletedAt: null } }));
    expect((await pending).status).toBe(409);
    expect((await prisma.client.findUnique({ where: { id } }))?.deletedAt).toBeNull();
    expect(await prisma.interaction.count({ where: { clientId: id } })).toBe(1);
    expect((await prisma.callbackRequest.findUniqueOrThrow({ where: { id: callbackId } })).doneAt).toBeNull();
  });

  it("карточка в Корзине изменилась посреди запроса — тоже отказ: сомнение решается в пользу данных", async () => {
    const { id } = await trashedClient();
    const held = await holdRows("Client", [id]);
    const pending = purge(id);
    await waitBlocked(1);
    await held.release((tx) => tx.client.update({ where: { id }, data: { requirementsNotes: "дописали" } }));
    expect((await pending).status).toBe(409);
    expect(await prisma.client.count({ where: { id } })).toBe(1);
  });

  it("никто не мешал — удаляется, просьба о звонке закрыта", async () => {
    const { id, callbackId } = await trashedClient();
    expect((await purge(id)).status).toBe(204);
    expect(await prisma.client.count({ where: { id } })).toBe(0);
    expect((await prisma.callbackRequest.findUniqueOrThrow({ where: { id: callbackId } })).doneAt).not.toBeNull();
  });
});
