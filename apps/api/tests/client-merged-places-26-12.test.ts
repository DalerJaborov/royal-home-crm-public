import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { MAX_DESIRED_PLACES } from "@royal-home/shared";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { mergeClients } from "../src/lib/clientMerge.js";

/**
 * КАРТОЧКА ПОСЛЕ ОБЪЕДИНЕНИЯ РЕДАКТИРУЕТСЯ (26.12.2026). Слияние переносит все места поиска, и их становится больше
 * пяти, а сервер отвергал любой такой список целиком: место нельзя было ни поправить, ни убрать.
 */
const RUN = `${Date.now()}`.slice(-7);
let agentId = "";
let token = "";
const clientIds: string[] = [];
const place = (n: number) => ({ lat: 38.5 + n / 100, lng: 68.7 + n / 100, radiusM: 1000, label: `Место ${n}` });

async function makeClient(n: number, places: number[]) {
  const c = await prisma.client.create({ data: { fullName: `Места ${RUN}-${n}`, phone: `+9929${n}${RUN}0`, source: "PHONE_CALL", kind: "BUYER", assignedAgentId: agentId, acceptedAt: new Date(), desiredPlaces: { create: places.map(place) } } });
  clientIds.push(c.id);
  return c.id;
}
const patch = (id: string, body: object) => request(app).patch(`/api/v1/clients/${id}`).set("Authorization", `Bearer ${token}`).send(body);
const saved = (id: string) => prisma.clientDesiredPlace.count({ where: { clientId: id } });

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: `Директор мест ${RUN}`, phone: `+99299${RUN}`, role: "DIRECTOR", passwordHash: "x" } })).id;
  token = signAccessToken({ sub: agentId, role: "DIRECTOR" });
});
afterAll(async () => {
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

describe("места поиска после объединения карточек", () => {
  it("шесть мест сохраняются вместе с адресом, их можно править и убирать, но не добавлять", async () => {
    const [primary, duplicate] = [await makeClient(1, [1, 2, 3]), await makeClient(2, [4, 5, 6])];
    await mergeClients(primary, duplicate, agentId, "проверка мест");
    expect(await saved(primary)).toBe(6);
    const six = [1, 2, 3, 4, 5, 6].map(place);

    const kept = await patch(primary, { address: "Новый адрес", desiredPlaces: six });
    expect(kept.status).toBe(200);
    expect(kept.body.address).toBe("Новый адрес");
    expect(await saved(primary)).toBe(6);

    const more = await patch(primary, { desiredPlaces: [...six, place(7)] });
    expect(more.status).toBe(400);
    expect(more.body.error).toContain(String(MAX_DESIRED_PLACES));
    expect(await saved(primary)).toBe(6);

    expect((await patch(primary, { desiredPlaces: six.slice(0, 5) })).status).toBe(200);
    expect(await saved(primary)).toBe(5);
    // Сократили до предела — дальше он обычный.
    expect((await patch(primary, { desiredPlaces: six })).status).toBe(400);
  });

  it("обычной карточке больше пяти мест не записать, пустой список очищает", async () => {
    const id = await makeClient(3, [1]);
    expect((await patch(id, { desiredPlaces: [1, 2, 3, 4, 5, 6].map(place) })).status).toBe(400);
    expect((await patch(id, { desiredPlaces: [1, 2, 3, 4, 5].map(place) })).status).toBe(200);
    expect((await patch(id, { desiredPlaces: [] })).status).toBe(200);
    expect(await saved(id)).toBe(0);
  });
});
