import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * ПРЕДЕЛЫ КОДА ВХОДА ПО ИСТОЧНИКУ (23.12.2026).
 *
 * Знакомое устройство (с него уже входили в эту учётку) считает пределы своим запасом,
 * незнакомые устройства — общим. Запросы с незнакомого устройства не мешают сотруднику
 * войти со своего: не исчерпывают его часовой предел, не гасят выданный ему код, не тратят
 * его попытки. Суточные пределы: кодов на незнакомые устройства, неверных кодов с незнакомых
 * (по всем кодам вместе) и с одного знакомого; после предела не принимается даже верный код,
 * руководству уходит тревога; директор снимает блок кнопкой.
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
  resetLoginCodeBlock,
  UNTRUSTED_CODES_PER_DAY,
  UNTRUSTED_WRONG_PER_DAY,
  TRUSTED_WRONG_PER_DAY,
  LOGIN_SMS_PER_HOUR,
} = await import("../src/lib/loginSmsCode.js");
const { resetLoginCodeWatch } = await import("../src/lib/loginCodeWatch.js");

const tail = String(Date.now()).slice(-6);
// Случайный id устройства формата UUID — как у веба (lib/deviceId.ts); ключи по браузеру доверия не дают.
const OWN = randomUUID();
// Свой сотрудник на каждый тест: потолки частоты запросов (app.ts) живут в памяти процесса по номеру.
const agents: string[] = [];
let seq = 0;
let phone = "";
let agentId = "";

const smsTo = (p: string) => sms.filter((m) => m.phone === p);
const lastCode = (p: string) => smsTo(p).at(-1)?.text.match(/(\d{6})/)?.[1] ?? "";
const wrongOf = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

function ask(p: string, device?: string) {
  const req = request(app).post("/api/v1/auth/login/code");
  if (device) req.set("X-Device-Id", device);
  return req.send({ phone: p, channel: "sms" });
}
function verify(pendingToken: string, code: string, device?: string) {
  const req = request(app).post("/api/v1/auth/login/verify-code");
  if (device) req.set("X-Device-Id", device);
  return req.send({ pendingToken, code });
}
/** Сдвинуть все коды сотрудника в прошлое: пауза минуты и час не мешают следующему шагу теста. */
async function age(id: string, minutes: number) {
  const rows = await prisma.loginSmsCode.findMany({ where: { agentId: id }, select: { id: true, createdAt: true } });
  for (const row of rows) {
    await prisma.loginSmsCode.update({ where: { id: row.id }, data: { createdAt: new Date(row.createdAt.getTime() - minutes * 60_000) } });
  }
}



/** Новый сотрудник; его «своё» устройство уже входило (сеанс даже закрыт выходом — устройство знакомое). */
beforeEach(async () => {
  sms.length = 0;
  resetLoginCodeWatch();
  phone = `+9926${String(++seq).padStart(2, "0")}${tail}`;
  agentId = (await prisma.agent.create({ data: { fullName: `Агент пределы кода ${tail}-${seq}`, phone, role: "AGENT" } })).id;
  agents.push(agentId);
  await prisma.session.create({ data: { agentId, deviceKey: OWN, device: "Свой телефон", revokedAt: new Date(), revokeReason: "logout" } });
});

afterAll(async () => {
  const ids = agents;
  await prisma.loginSmsCode.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.session.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.loginLog.deleteMany({ where: { agentId: { in: ids } } }).catch(() => {});
  await prisma.agent.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
  await prisma.$disconnect();
});

describe("чужие запросы кода не мешают сотруднику", () => {
  it("часовой предел исчерпан с незнакомого устройства — сотрудник со своего устройства получает код и входит", async () => {
    for (let i = 0; i < LOGIN_SMS_PER_HOUR; i++) {
      expect((await ask(phone, `stranger-${i}`)).status).toBe(200);
      await age(agentId, 2);
    }
    const blocked = await ask(phone, "stranger-x");
    expect(blocked.status).toBe(503);
    expect(blocked.body.reason).toBe("hour");
    const own = await ask(phone, OWN);
    expect(own.status).toBe(200);
    const ok = await verify(own.body.pendingToken, lastCode(phone), OWN);
    expect(ok.status).toBe(200);
  });

  it("запрос с незнакомого устройства не гасит последний код сотрудника и не мешает его паузе", async () => {
    const own = await ask(phone, OWN);
    const ownCode = lastCode(phone);
    const stranger = await ask(phone);
    expect(stranger.status).toBe(200);
    expect(lastCode(phone)).not.toBe(ownCode);
    const ok = await verify(own.body.pendingToken, ownCode, OWN);
    expect(ok.status).toBe(200);
  });

  it("неверные коды с незнакомого устройства не тратят попытки кода сотрудника", async () => {
    const own = await ask(phone, OWN);
    const ownCode = lastCode(phone);
    const stranger = await ask(phone);
    for (let i = 0; i < 5; i++) expect((await verify(stranger.body.pendingToken, wrongOf(ownCode))).status).toBe(401);
    expect((await verify(own.body.pendingToken, ownCode, OWN)).status).toBe(200);
  });
});

describe("суточные пределы", () => {
  it("кодов на незнакомые устройства за сутки не больше предела: СМС дальше не уходят, своё устройство получает код", async () => {
    for (let i = 0; i < UNTRUSTED_CODES_PER_DAY; i++) {
      expect((await ask(phone, `rotating-${i}`)).status).toBe(200);
      await age(agentId, 70);
    }
    const before = smsTo(phone).length;
    const blocked = await ask(phone, "rotating-last");
    expect(blocked.status).toBe(503);
    expect(blocked.body.reason).toBe("day-codes");
    expect(typeof blocked.body.retryAt).toBe("string");
    expect(smsTo(phone)).toHaveLength(before);
    expect((await ask(phone, OWN)).status).toBe(200);
  });

  it("неверные коды с незнакомых устройств: после предела не проходит даже верный код, тревога руководству; своё устройство входит", async () => {
    let wrong = 0;
    let pending = "";
    while (wrong < UNTRUSTED_WRONG_PER_DAY) {
      const asked = await ask(phone, "guess-device");
      expect(asked.status).toBe(200);
      pending = asked.body.pendingToken;
      // По 4 на код: у последнего кода попытки ещё остаются, и держит именно суточный предел.
      // Сами вводы — прямо в дверь (lib/loginSmsCode.ts): потолок частоты app.ts (8 за 5 минут на все
      // незнакомые устройства) живёт в памяти и проверен отдельно (login-code-guess-limits).
      for (let i = 0; i < 4 && wrong < UNTRUSTED_WRONG_PER_DAY; i++, wrong++) {
        expect(await verifyLoginCode(agentId, wrongOf(lastCode(phone)))).toEqual({ ok: false, error: "Неверный код" });
      }
      await age(agentId, 2);
    }
    // Свежий код на незнакомое устройство больше не выдаётся, а уже выданный не принимается даже верным.
    const refused = await ask(phone, "guess-new");
    expect(refused.status).toBe(503);
    expect(refused.body.reason).toBe("day-wrong");
    const last = await prisma.loginSmsCode.findFirstOrThrow({ where: { agentId, source: "new" }, orderBy: { createdAt: "desc" } });
    expect(last.attempts).toBeLessThan(5);
    const correctButBlocked = await verify(pending, lastCode(phone), "guess-device");
    expect(correctButBlocked.status).toBe(401);
    expect(correctButBlocked.body.error).toMatch(/неверных кодов за сутки/);
    await vi.waitFor(async () => {
      const alert = await prisma.errorLog.findFirst({ where: { message: { contains: `Агент пределы кода ${tail}-${seq}` } }, orderBy: { createdAt: "desc" } });
      expect(alert?.message).toMatch(/приостановлен на сутки/);
    });
    // Своё устройство — свой счёт.
    const own = await ask(phone, OWN);
    expect(own.status).toBe(200);
    expect((await verify(own.body.pendingToken, lastCode(phone), OWN)).status).toBe(200);
  });

  it("своё устройство: после своего суточного предела неверных кодов верный код не проходит; незнакомые этим не закрываются", async () => {
    // Дверью, а не маршрутом: потолок частоты ввода (8 за 5 минут) иначе остановил бы раньше.
    const own = await codeSourceFor(agentId, OWN);
    expect(own.trusted).toBe(true);
    let wrong = 0;
    while (wrong < TRUSTED_WRONG_PER_DAY) {
      expect((await ask(phone, OWN)).status).toBe(200);
      for (let i = 0; i < 5 && wrong < TRUSTED_WRONG_PER_DAY; i++, wrong++) {
        expect((await verifyLoginCode(agentId, wrongOf(lastCode(phone)), "login", own)).ok).toBe(false);
      }
      await age(agentId, 13);
    }
    const blocked = await ask(phone, OWN);
    expect(blocked.status).toBe(503);
    expect(blocked.body.reason).toBe("day-wrong");
    expect((await ask(phone, "another-new-device")).status).toBe(200);
  });

  it("директор снимает суточный блок: сотрудник снова получает код", async () => {
    for (let i = 0; i < UNTRUSTED_CODES_PER_DAY; i++) {
      await ask(phone, `reset-${i}`);
      await age(agentId, 70);
    }
    expect((await ask(phone, "reset-x")).status).toBe(503);
    expect(await resetLoginCodeBlock(agentId)).toBe(UNTRUSTED_CODES_PER_DAY);
    expect((await ask(phone, "reset-x")).status).toBe(200);
  });
});

describe("потолок частоты ввода кода", () => {
  it("попытки с чужого устройства не закрывают ввод кода сотруднику на его устройстве", async () => {
    const stranger = await ask(phone, "limiter-stranger");
    expect(stranger.status).toBe(200);
    let limited = false;
    for (let i = 0; i < 12 && !limited; i++) {
      limited = (await verify(stranger.body.pendingToken, "000000", "limiter-stranger")).status === 429;
    }
    expect(limited).toBe(true);
    await age(agentId, 2);
    const own = await ask(phone, OWN);
    expect(own.status).toBe(200);
    const ok = await verify(own.body.pendingToken, lastCode(phone), OWN);
    expect(ok.status).toBe(200);
  });
});
