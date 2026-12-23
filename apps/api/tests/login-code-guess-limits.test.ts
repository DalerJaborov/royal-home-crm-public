import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * ПОТОЛОК ПОДБОРА КОДА ВХОДА (24.12.2026).
 *
 * - Попытка занимается атомарно до сравнения кода, под той же блокировкой сотрудника, что и выдача:
 *   параллельные вводы не проходят мимо предела ни на код (5 попыток), ни на сутки.
 * - Потолок частоты ввода считается по источнику (codeSourceFor), а не по присланному заголовку:
 *   все незнакомые устройства сотрудника — один счётчик.
 * - Знакомое устройство — только случайный id формата UUID с сеансом, который не отозван удалённо
 *   (обычный выход доверие сохраняет) и был в работе за последние 90 дней.
 * - Код введён не на том устройстве, где его запросили, — честный текст вместо «Код истёк».
 * - Суточный счёт не сбрасывается ни успешным входом, ни ночной чисткой.
 */

const sms: { phone: string; text: string }[] = [];
vi.mock("../src/lib/sms/index.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/sms/index.js")>();
  return {
    ...orig,
    sendSms: async (p: { phone: string; text: string }) => {
      sms.push(p);
      return { ok: true, id: "t", parts: 1 };
    },
  };
});

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const {
  codeSourceFor,
  verifyLoginCode,
  issueLoginCode,
  UNTRUSTED_WRONG_PER_DAY,
  LOGIN_SMS_MAX_ATTEMPTS,
  OTHER_DEVICE_CODE_ERROR,
} = await import("../src/lib/loginSmsCode.js");
const { runAutoCleanup } = await import("../src/lib/dataCleanup.js");

const tail = String(Date.now()).slice(-6);
const agents: string[] = [];
let seq = 0;
let phone = "";
let agentId = "";

const lastCode = (p: string) => sms.filter((m) => m.phone === p).at(-1)?.text.match(/(\d{6})/)?.[1] ?? "";
const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
const ask = (p: string, device?: string) => {
  const req = request(app).post("/api/v1/auth/login/code");
  if (device) req.set("X-Device-Id", device);
  return req.send({ phone: p, channel: "sms" });
};
const verify = (pendingToken: string, code: string, device?: string) => {
  const req = request(app).post("/api/v1/auth/login/verify-code");
  if (device) req.set("X-Device-Id", device);
  return req.send({ pendingToken, code });
};
const dayAttempts = async () =>
  (await prisma.loginSmsCode.findMany({ where: { agentId }, select: { attempts: true } })).reduce((s, r) => s + r.attempts, 0);

beforeEach(async () => {
  sms.length = 0;
  phone = `+9925${String(++seq).padStart(2, "0")}${tail}`;
  agentId = (await prisma.agent.create({ data: { fullName: `Агент подбор кода ${tail}-${seq}`, phone, role: "AGENT" } })).id;
  agents.push(agentId);
});

afterAll(async () => {
  await prisma.loginSmsCode.deleteMany({ where: { agentId: { in: agents } } });
  await prisma.session.deleteMany({ where: { agentId: { in: agents } } });
  await prisma.loginLog.deleteMany({ where: { agentId: { in: agents } } }).catch(() => {});
  await prisma.agent.deleteMany({ where: { id: { in: agents } } }).catch(() => {});
  await prisma.$disconnect();
});

describe("параллельные неверные вводы", () => {
  it("60 запросов с разными id устройства: до сравнения доходят не больше 5, потолок частоты общий", async () => {
    const device = randomUUID();
    const asked = await ask(phone, device);
    expect(asked.status).toBe(200);
    const wrong = wrongOf(lastCode(phone));
    const results = await Promise.all(Array.from({ length: 60 }, () => verify(asked.body.pendingToken, wrong, randomUUID())));
    const compared = results.filter((r) => r.body.error === "Неверный код").length;
    const throttled = results.filter((r) => r.status === 429).length;
    expect(compared).toBeLessThanOrEqual(LOGIN_SMS_MAX_ATTEMPTS);
    expect(throttled).toBeGreaterThanOrEqual(60 - 8);
    expect(await dayAttempts()).toBeLessThanOrEqual(LOGIN_SMS_MAX_ATTEMPTS);
  });

  it("60 параллельных проверок мимо потолка частоты: попытка занимается до сравнения, их не больше 5", async () => {
    const agent = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    expect((await issueLoginCode(agent, "sms")).ok).toBe(true);
    const wrong = wrongOf(lastCode(phone));
    const results = await Promise.all(Array.from({ length: 60 }, () => verifyLoginCode(agentId, wrong)));
    expect(results.filter((r) => !r.ok && r.error === "Неверный код").length).toBeLessThanOrEqual(LOGIN_SMS_MAX_ATTEMPTS);
    expect(await dayAttempts()).toBeLessThanOrEqual(LOGIN_SMS_MAX_ATTEMPTS);
  });

  it("суточный предел проверяется под той же блокировкой: параллельные вводы его не перешагивают", async () => {
    await prisma.loginSmsCode.create({
      data: {
        agentId, codeHash: "x", purpose: "login", source: "new", channel: "sms", attempts: UNTRUSTED_WRONG_PER_DAY - 2,
        expiresAt: new Date(Date.now() - 60_000), createdAt: new Date(Date.now() - 2 * 60 * 60_000),
      },
    });
    const agent = await prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    expect((await issueLoginCode(agent, "sms")).ok).toBe(true);
    const wrong = wrongOf(lastCode(phone));
    await Promise.all(Array.from({ length: 40 }, () => verifyLoginCode(agentId, wrong)));
    expect(await dayAttempts()).toBeLessThanOrEqual(UNTRUSTED_WRONG_PER_DAY);
  });

  it("верный код не считается неверной попыткой", async () => {
    const device = randomUUID();
    const asked = await ask(phone, device);
    expect((await verify(asked.body.pendingToken, lastCode(phone), device)).status).toBe(200);
    expect(await dayAttempts()).toBe(0);
  });
});

describe("знакомое устройство", () => {
  const session = (deviceKey: string, data: { revokedAt?: Date; revokeReason?: string; lastSeenAt?: Date } = {}) =>
    prisma.session.create({ data: { agentId, deviceKey, device: "Тест", ...data } });

  it("ключ по браузеру («chrome|windows», «unknown») доверия не даёт", async () => {
    await session("chrome|windows");
    await session("unknown");
    expect((await codeSourceFor(agentId, "chrome|windows")).trusted).toBe(false);
    expect((await codeSourceFor(agentId, "unknown")).trusted).toBe(false);
  });

  it("UUID с живым сеансом и после обычного выхода — знакомое; отозванный удалённо, при увольнении и давний — нет", async () => {
    const [live, loggedOut, revoked, stale] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await session(live);
    await session(loggedOut, { revokedAt: new Date(), revokeReason: "logout" });
    await session(revoked, { revokedAt: new Date(), revokeReason: "revoked" });
    await session(stale, { lastSeenAt: new Date(Date.now() - 91 * 24 * 60 * 60_000) });
    expect((await codeSourceFor(agentId, live)).trusted).toBe(true);
    expect((await codeSourceFor(agentId, loggedOut)).trusted).toBe(true);
    expect((await codeSourceFor(agentId, revoked)).trusted).toBe(false);
    expect((await codeSourceFor(agentId, stale)).trusted).toBe(false);
    expect((await codeSourceFor(agentId, randomUUID())).trusted).toBe(false);
  });

  it("«выйти везде» снимает доверие и с устройства, где раньше просто вышли; текущее остаётся", async () => {
    const { revokeOtherSessions } = await import("../src/lib/sessions.js");
    const [current, loggedOut] = [randomUUID(), randomUUID()];
    const keep = await session(current);
    await session(loggedOut, { revokedAt: new Date(), revokeReason: "logout" });
    expect(await revokeOtherSessions(agentId, keep.id)).toBe(0);
    expect((await codeSourceFor(agentId, loggedOut)).trusted).toBe(false);
    expect((await codeSourceFor(agentId, current)).trusted).toBe(true);
  });

  it("выход на устройстве оставляет его знакомым, отзыв из профиля — нет", async () => {
    const { revokeSession } = await import("../src/lib/sessions.js");
    const [a, b] = [randomUUID(), randomUUID()];
    const sa = await session(a);
    const sb = await session(b);
    await revokeSession(agentId, sa.id, "logout");
    await revokeSession(agentId, sb.id);
    expect((await codeSourceFor(agentId, a)).trusted).toBe(true);
    expect((await codeSourceFor(agentId, b)).trusted).toBe(false);
  });
});

describe("код введён не на том устройстве", () => {
  it("сотрудник и номер без учётки получают одинаковый честный текст", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const staff = await ask(phone, a);
    const staffElsewhere = await verify(staff.body.pendingToken, lastCode(phone), b);
    const unknown = await ask(`+9924${String(seq).padStart(2, "0")}${tail}`, a);
    const unknownElsewhere = await verify(unknown.body.pendingToken, "123456", b);
    expect(staffElsewhere.status).toBe(401);
    expect(staffElsewhere.body.error).toBe(OTHER_DEVICE_CODE_ERROR);
    expect(unknownElsewhere.status).toBe(401);
    expect(unknownElsewhere.body.error).toBe(OTHER_DEVICE_CODE_ERROR);
  });

  it("рубильник LOGIN_CODE_SAME_DEVICE=0 выключает сверку устройства", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const asked = await ask(phone, a);
    process.env.LOGIN_CODE_SAME_DEVICE = "0";
    try {
      const res = await verify(asked.body.pendingToken, wrongOf(lastCode(phone)), b);
      expect(res.body.error).not.toBe(OTHER_DEVICE_CODE_ERROR);
    } finally {
      delete process.env.LOGIN_CODE_SAME_DEVICE;
    }
  });

  it("код запрошен на знакомом устройстве, а в этом источнике кода нет — тот же текст, а не «Код истёк»", async () => {
    const own = randomUUID();
    await prisma.session.create({ data: { agentId, deviceKey: own, device: "Свой" } });
    await ask(phone, own);
    const res = await verifyLoginCode(agentId, lastCode(phone));
    expect(res).toEqual({ ok: false, error: OTHER_DEVICE_CODE_ERROR });
  });
});

describe("суточный счёт не сбрасывается", () => {
  it("ни успешным входом, ни ночной чисткой", async () => {
    await prisma.loginSmsCode.create({
      data: {
        agentId, codeHash: "x", purpose: "login", source: "new", channel: "sms", attempts: UNTRUSTED_WRONG_PER_DAY,
        expiresAt: new Date(Date.now() - 60 * 60_000), createdAt: new Date(Date.now() - 3 * 60 * 60_000),
      },
    });
    const own = randomUUID();
    await prisma.session.create({ data: { agentId, deviceKey: own, device: "Свой" } });
    const asked = await ask(phone, own);
    expect((await verify(asked.body.pendingToken, lastCode(phone), own)).status).toBe(200);
    await runAutoCleanup();
    const stranger = await ask(phone, randomUUID());
    expect(stranger.status).toBe(503);
    expect(stranger.body.reason).toBe("day-wrong");
  });
});
