import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * ПОДПИСКА НА УВЕДОМЛЕНИЯ ЖИВЁТ ВМЕСТЕ С СЕАНСОМ УСТРОЙСТВА (23.12.2026).
 *
 * Код входа пушем уходит только на подписки живого сеанса. Выход на устройстве, отзыв
 * устройства из профиля и вытеснение сеанса убирают его подписку. Подписка без сеанса
 * (зарегистрирована до правки) кода не получает, пока её не привяжет следующее открытие
 * CRM; только если СМС и Telegram не доставили код, она остаётся последним запасным путём.
 * Обычные уведомления работающему сотруднику идут как раньше, в том числе на старые подписки.
 */

const sent: string[] = [];
const regularSent: string[] = [];
// Только подписки этого файла: тревоги руководству (журнал ошибок) уходят на чужие подписки базы.
// Коды входа и обычные уведомления — раздельно: обычное уведомление, ушедшее в фоне из соседнего
// шага, не должно выглядеть как код входа на старую подписку.
const sendNotification = vi.fn(async (sub: { endpoint: string }, body?: string) => {
  if (!sub.endpoint.includes(`/sess-${tail}-`)) return {} as unknown;
  (String(body ?? "").includes("login-code") ? sent : regularSent).push(sub.endpoint);
  return {} as unknown;
});
vi.mock("web-push", () => ({
  default: { setVapidDetails: vi.fn(), sendNotification: (...args: unknown[]) => sendNotification(...(args as [{ endpoint: string }, string])) },
}));
process.env.VAPID_PUBLIC_KEY = "тестовый-открытый-ключ";
process.env.VAPID_PRIVATE_KEY = "тестовый-закрытый-ключ";

const sms: { phone: string; text: string }[] = [];
let smsFails = false;
vi.mock("../src/lib/sms/index.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/sms/index.js")>();
  return {
    ...orig,
    sendSms: async (p: { phone: string; text: string }) => {
      if (smsFails) return { ok: false, error: "test provider unavailable" };
      sms.push(p);
      return { ok: true, id: "t", parts: 1 };
    },
  };
});

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { pushFallback } = await import("../src/lib/loginSmsCode.js");
const { deliverPushToAgents } = await import("../src/push.js");
const { revokeSession } = await import("../src/lib/sessions.js");
const { signAccessToken, signRefreshToken } = await import("../src/auth/jwt.js");

const tail = String(Date.now()).slice(-7);
const phone = `+99268${tail}`;
let agentId = "";

const ep = (name: string) => `https://fcm.googleapis.com/fcm/send/sess-${tail}-${name}`;
const KEYS = { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM=", auth: "tBHItJI5svbpez7KI4CCXg==" }; // gitleaks:allow -- synthetic test value
const smsCode = () => sms.at(-1)?.text.match(/(\d{6})/)?.[1];

/**
 * Вошедшее устройство без похода через вход (лимиты попыток входа в одном файле не исчерпываются):
 * строка сеанса и токены, как их выдаёт issueSession. Настоящий вход кодом — в первом тесте.
 */
async function login(device: string): Promise<{ accessToken: string; cookie: string; sid: string }> {
  const session = await prisma.session.upsert({
    where: { agentId_deviceKey: { agentId, deviceKey: device } },
    create: { agentId, deviceKey: device, device: "Тест" },
    update: { revokedAt: null, lastSeenAt: new Date() },
  });
  return {
    accessToken: signAccessToken({ sub: agentId, role: "AGENT", sid: session.id }),
    cookie: `refreshToken=${signRefreshToken({ sub: agentId, sid: session.id })}`,
    sid: session.id,
  };
}

/** Настоящий вход кодом с устройства `device`: токен доступа несёт сеанс этого устройства. */
async function loginByCode(device: string): Promise<{ accessToken: string; cookie: string; sid: string }> {
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  const asked = await request(app).post("/api/v1/auth/login/code").set("X-Device-Id", device).send({ phone, channel: "sms" });
  expect(asked.status).toBe(200);
  const ok = await request(app)
    .post("/api/v1/auth/login/verify-code")
    .set("X-Device-Id", device)
    .send({ pendingToken: asked.body.pendingToken, code: smsCode() });
  expect(ok.status).toBe(200);
  const cookie = String(ok.headers["set-cookie"]?.[0] ?? "").split(";")[0];
  const session = await prisma.session.findUniqueOrThrow({ where: { agentId_deviceKey: { agentId, deviceKey: device } } });
  return { accessToken: ok.body.accessToken, cookie, sid: session.id };
}

async function subscribe(accessToken: string, endpoint: string) {
  const res = await request(app).post("/api/v1/push/subscribe").set("Authorization", `Bearer ${accessToken}`).send({ endpoint, keys: KEYS });
  expect(res.status).toBe(201);
}

const askCode = async (device = "stranger-device") => {
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  return request(app).post("/api/v1/auth/login/code").set("X-Device-Id", device).send({ phone });
};

beforeAll(async () => {
  pushFallback.delayMs = 60_000;
  agentId = (await prisma.agent.create({ data: { fullName: "Агент сеанс-пуш", phone, role: "AGENT" } })).id;
});

beforeEach(async () => {
  sent.length = 0;
  sms.length = 0;
  smsFails = false;
  delete process.env.LOGIN_PUSH_LEGACY_LAST_RESORT;
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  await prisma.pushSubscription.deleteMany({ where: { agentId } });
  await prisma.session.deleteMany({ where: { agentId } });
});

afterAll(async () => {
  pushFallback.delayMs = 30_000;
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  await prisma.pushSubscription.deleteMany({ where: { agentId } });
  await prisma.session.deleteMany({ where: { agentId } });
  await prisma.loginLog.deleteMany({ where: { agentId } }).catch(() => {});
  await prisma.agent.deleteMany({ where: { id: agentId } }).catch(() => {});
  await prisma.$disconnect();
});

describe("подписка на уведомления привязана к сеансу", () => {
  it("регистрация подписки записывает сеанс устройства из токена; код входа уходит пушем на неё", async () => {
    const a = await loginByCode("own-phone");
    await subscribe(a.accessToken, ep("own"));
    const row = await prisma.pushSubscription.findUniqueOrThrow({ where: { endpoint: ep("own") } });
    expect(row.sessionId).toBe(a.sid);
    sent.length = 0;
    const res = await askCode("own-laptop");
    expect(res.body.channel).toBe("push");
    expect(sent).toEqual([ep("own")]);
  });

  it("отзыв устройства из профиля убирает его подписку: код уходит СМС, на устройство пуша нет", async () => {
    const lost = await login("lost-phone");
    await subscribe(lost.accessToken, ep("lost"));
    const own = await login("own-laptop");
    const del = await request(app).delete(`/api/v1/me/sessions/${lost.sid}`).set("Authorization", `Bearer ${own.accessToken}`);
    expect(del.status).toBe(204);
    expect(await prisma.pushSubscription.count({ where: { endpoint: ep("lost") } })).toBe(0);
    sent.length = 0;
    sms.length = 0;
    const res = await askCode("lost-phone");
    expect(res.body.channel).toBe("sms");
    expect(sent).toEqual([]);
  });

  it("выход на устройстве убирает подписку этого сеанса, даже если адрес подписки не прислан", async () => {
    const a = await login("shared-pc");
    await subscribe(a.accessToken, ep("shared"));
    const out = await request(app).post("/api/v1/auth/logout").set("Cookie", a.cookie).send({});
    expect(out.status).toBe(204);
    expect(await prisma.pushSubscription.count({ where: { endpoint: ep("shared") } })).toBe(0);
  });

  it("два устройства: выход на одном не трогает подписку другого, код уходит на оставшееся", async () => {
    const phoneDev = await login("dev-phone");
    await subscribe(phoneDev.accessToken, ep("dev-phone"));
    const pc = await login("dev-pc");
    await subscribe(pc.accessToken, ep("dev-pc"));
    await request(app).post("/api/v1/auth/logout").set("Cookie", pc.cookie).send({});
    expect(await prisma.pushSubscription.count({ where: { endpoint: ep("dev-pc") } })).toBe(0);
    expect(await prisma.pushSubscription.count({ where: { endpoint: ep("dev-phone") } })).toBe(1);
    sent.length = 0;
    await prisma.loginSmsCode.deleteMany({ where: { agentId } });
    const res = await askCode("dev-pc");
    expect(res.body.channel).toBe("push");
    expect(sent).toEqual([ep("dev-phone")]);
  });

  it("сеанс протух или отозван мимо двери: подписка с ним кода не получает", async () => {
    const a = await login("stale-phone");
    await subscribe(a.accessToken, ep("stale"));
    await prisma.session.update({ where: { id: a.sid }, data: { revokedAt: new Date() } });
    sent.length = 0;
    sms.length = 0;
    const res = await askCode("stale-phone");
    expect(res.body.channel).toBe("sms");
    expect(sent).toEqual([]);
  });

  it("подтверждение доставки не продлевает подписку мёртвого сеанса, а живого продлевает", async () => {
    const dead = await login("ack-dead");
    await subscribe(dead.accessToken, ep("ack-dead"));
    const live = await login("ack-live");
    await subscribe(live.accessToken, ep("ack-live"));
    const old = new Date(Date.now() - 20 * 24 * 3600_000);
    await prisma.pushSubscription.updateMany({ where: { agentId }, data: { lastSeenAt: old } });
    sent.length = 0;
    const res = await askCode("ack-live");
    expect(res.body.channel).toBe("push");
    // Сеанс «ack-dead» отозван уже после выдачи кода: подтверждение с его устройства подписку не оживляет.
    await prisma.session.update({ where: { id: dead.sid }, data: { revokedAt: new Date() } });
    const row = await prisma.loginSmsCode.findFirstOrThrow({ where: { agentId }, orderBy: { createdAt: "desc" } });
    expect(row.ackTokenHash).toBeTruthy();
    const ackToken = (sendNotification.mock.calls.at(-1)?.[1] as unknown as string | undefined) ?? "";
    const wire = JSON.parse(ackToken) as { ackToken: string };
    await request(app).post("/api/v1/auth/login/code-ack").send({ ackToken: wire.ackToken, endpoint: ep("ack-dead") });
    expect((await prisma.pushSubscription.findUniqueOrThrow({ where: { endpoint: ep("ack-dead") } })).lastSeenAt?.getTime()).toBe(old.getTime());
    await prisma.loginSmsCode.updateMany({ where: { id: row.id }, data: { ackedAt: null } });
    await request(app).post("/api/v1/auth/login/code-ack").send({ ackToken: wire.ackToken, endpoint: ep("ack-live") });
    expect((await prisma.pushSubscription.findUniqueOrThrow({ where: { endpoint: ep("ack-live") } })).lastSeenAt!.getTime()).toBeGreaterThan(old.getTime());
  });

  it("вытеснение самого давнего сеанса (пятое устройство) убирает и его подписку", async () => {
    const first = await login("evict-0");
    await subscribe(first.accessToken, ep("evict-0"));
    await prisma.session.update({ where: { id: first.sid }, data: { lastSeenAt: new Date(Date.now() - 3600_000) } });
    for (let i = 1; i <= 4; i++) await login(`evict-${i}`);
    // Пятый вход — настоящий: вытесняет дверь createOrRefreshSession.
    await loginByCode("evict-5");
    expect((await prisma.session.findUniqueOrThrow({ where: { id: first.sid } })).revokedAt).not.toBeNull();
    expect(await prisma.pushSubscription.count({ where: { endpoint: ep("evict-0") } })).toBe(0);
  });
});

describe("подписки без сеанса (до 23.12.2026): мягкий переход", () => {
  async function legacy(name: string) {
    return prisma.pushSubscription.create({ data: { agentId, endpoint: ep(name), ...KEYS, lastSeenAt: new Date() } });
  }

  it("код входа на старую подписку не идёт, уходит СМС", async () => {
    await legacy("old-1");
    const res = await askCode();
    expect(res.body.channel).toBe("sms");
    expect(sent).toEqual([]);
    expect(sms).toHaveLength(1);
  });

  it("СМС недоступна и Telegram нет: старая подписка остаётся последним путём, никто не остаётся без кода", async () => {
    await legacy("old-2");
    smsFails = true;
    const res = await askCode();
    expect(res.status).toBe(200);
    expect(res.body.channel).toBe("push");
    expect(sent).toEqual([ep("old-2")]);
  });

  it("рубильник LOGIN_PUSH_LEGACY_LAST_RESORT=0 закрывает и этот путь", async () => {
    process.env.LOGIN_PUSH_LEGACY_LAST_RESORT = "0";
    await legacy("old-3");
    smsFails = true;
    const res = await askCode();
    expect(res.status).toBe(503);
    expect(sent).toEqual([]);
  });

  it("следующее открытие CRM привязывает старую подписку к сеансу, и код снова идёт пушем", async () => {
    await legacy("old-4");
    const a = await login("rebind-phone");
    await subscribe(a.accessToken, ep("old-4"));
    expect((await prisma.pushSubscription.findUniqueOrThrow({ where: { endpoint: ep("old-4") } })).sessionId).toBe(a.sid);
    sent.length = 0;
    const res = await askCode("rebind-laptop");
    expect(res.body.channel).toBe("push");
    expect(sent).toEqual([ep("old-4")]);
  });

  it("обычные уведомления работающему сотруднику идут на все его подписки, и старые, и с сеансом", async () => {
    await legacy("old-5");
    const a = await login("regular-phone");
    await subscribe(a.accessToken, ep("regular"));
    regularSent.length = 0;
    await deliverPushToAgents([agentId], { title: "Новая заявка", body: "Проверка" });
    expect(regularSent.sort()).toEqual([ep("old-5"), ep("regular")].sort());
  });

  it("выход со всех других устройств не снимает старые подписки (уведомления не пропадают), снимает подписки отозванных сеансов", async () => {
    await legacy("old-6");
    const other = await login("other-dev");
    await subscribe(other.accessToken, ep("other"));
    const keep = await login("keep-dev");
    await subscribe(keep.accessToken, ep("keep"));
    const { revokeOtherSessions } = await import("../src/lib/sessions.js");
    await revokeOtherSessions(agentId, keep.sid);
    const left = (await prisma.pushSubscription.findMany({ where: { agentId } })).map((s) => s.endpoint).sort();
    expect(left).toEqual([ep("keep"), ep("old-6")].sort());
  });
});

describe("дверь отзыва сеанса", () => {
  // Увольнение снимает все подписки сотрудника отдельным шагом (staff-access-revocation.test.ts).
  it("revokeSession снимает подписку отозванного сеанса", async () => {
    const a = await login("door-phone");
    await subscribe(a.accessToken, ep("door"));
    expect(await revokeSession(agentId, a.sid)).toBe(true);
    expect(await prisma.pushSubscription.count({ where: { agentId } })).toBe(0);
  });
});
