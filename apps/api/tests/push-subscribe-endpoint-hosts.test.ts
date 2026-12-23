import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

/**
 * Адрес подписки на уведомления — только https и только узлы пуш-сервисов браузеров
 * (Google, Apple, Mozilla, Microsoft) (23.12.2026). Иное — 400 и запись в журнал ошибок с узлом,
 * чтобы новый законный сервис можно было добавить в список. Рубильник PUSH_ENDPOINT_ALLOWLIST=0.
 */

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { isAllowedPushEndpoint } = await import("../src/lib/pushEndpoint.js");

const tail = String(Date.now()).slice(-7);
let agentId = "";
let token = "";
const keys = { p256dh: "тестовый-ключ", auth: "тестовый-секрет" };
const subscribe = (endpoint: string) =>
  request(app).post("/api/v1/push/subscribe").set("Authorization", `Bearer ${token}`).send({ endpoint, keys });

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Агент адрес подписки", phone: `+99263${tail}`, role: "AGENT" } })).id;
  token = signAccessToken({ sub: agentId, role: "AGENT" });
});

afterAll(async () => {
  delete process.env.PUSH_ENDPOINT_ALLOWLIST;
  await prisma.pushSubscription.deleteMany({ where: { agentId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.$disconnect();
});

describe("адрес подписки на уведомления", () => {
  it.each([
    `https://fcm.googleapis.com/fcm/send/hosts-${tail}-a`,
    `https://web.push.apple.com/hosts-${tail}-b`,
    `https://updates.push.services.mozilla.com/wpush/v2/hosts-${tail}-c`,
    `https://wns2-par02p.notify.windows.com/w/?token=hosts-${tail}-d`,
  ])("сервис браузера принимается: %s", async (endpoint) => {
    expect((await subscribe(endpoint)).status).toBe(201);
  });

  it.each([
    `http://fcm.googleapis.com/fcm/send/hosts-${tail}-e`,
    `https://fcm.googleapis.com.example.test/hosts-${tail}-f`,
    `https://example.test/push/hosts-${tail}-g`,
    `https://127.0.0.1:8080/hosts-${tail}-h`,
    `https://evilpush.apple.com.example.test/hosts-${tail}-i`,
    `https://notpush.services.mozilla.com.example.test/hosts-${tail}-j`,
  ])("иной адрес — 400, подписка не записана: %s", async (endpoint) => {
    const res = await subscribe(endpoint);
    expect(res.status).toBe(400);
    expect(await prisma.pushSubscription.count({ where: { endpoint } })).toBe(0);
  });

  it("правило одно: узел сравнивается целиком или как поддомен сервиса", () => {
    expect(isAllowedPushEndpoint("https://android.googleapis.com/gcm/send/x")).toBe(true);
    expect(isAllowedPushEndpoint("https://api.push.apple.com/x")).toBe(true);
    expect(isAllowedPushEndpoint("https://push.apple.com.evil/x")).toBe(false);
    expect(isAllowedPushEndpoint("https://xpush.apple.com/x")).toBe(false);
    expect(isAllowedPushEndpoint("не ссылка")).toBe(false);
  });

  it("рубильник PUSH_ENDPOINT_ALLOWLIST=0 возвращает прежнее поведение", async () => {
    process.env.PUSH_ENDPOINT_ALLOWLIST = "0";
    expect((await subscribe(`https://example.test/push/hosts-${tail}-k`)).status).toBe(201);
    delete process.env.PUSH_ENDPOINT_ALLOWLIST;
  });
});
