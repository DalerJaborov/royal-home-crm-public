import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * Запрос кода на номер без учётки отвечает так же, как на номер сотрудника (23.12.2026):
 * подсказка — последние цифры набранного номера, а не заглушка; повтор раньше таймера — 429
 * с тем же текстом; шестой код за час — 503 с временем снятия. Канал и признак Telegram остаются
 * честными (иначе сотрудник с опечаткой в номере ждал бы уведомление, которого не будет).
 */

vi.mock("../src/lib/sms/index.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/sms/index.js")>();
  return { ...orig, sendSms: async () => ({ ok: true, id: "t", parts: 1 }) };
});

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { maskPhoneForHint, issueUnknownPhoneCode, LOGIN_SMS_PER_HOUR } = await import("../src/lib/loginSmsCode.js");

const tail = String(Date.now()).slice(-7);
const staffPhone = `+99267${tail}`;
const unknownPhone = `+99268${tail}`;
let agentId = "";

const ask = (phone: string) => request(app).post("/api/v1/auth/login/code").set("X-Device-Id", `dev-${phone}`).send({ phone, channel: "sms" });

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Сотрудник ответ кода", phone: staffPhone, role: "AGENT" } })).id;
});

afterAll(async () => {
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.$disconnect();
});

describe("ответ на запрос кода", () => {
  it("подсказка — цифры набранного номера и для сотрудника, и для номера без учётки", async () => {
    const staff = await ask(staffPhone);
    const unknown = await ask(unknownPhone);
    expect(staff.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(staff.body.phoneHint).toBe(maskPhoneForHint(staffPhone));
    expect(unknown.body.phoneHint).toBe(maskPhoneForHint(unknownPhone));
    expect(Object.keys(unknown.body).sort()).toEqual(Object.keys(staff.body).filter((k) => k !== "devCode").sort());
  });

  it("повтор раньше таймера — одинаковый 429", async () => {
    const staff = await ask(staffPhone);
    const unknown = await ask(unknownPhone);
    expect(staff.status).toBe(429);
    expect(unknown.status).toBe(429);
    expect(unknown.body.error).toBe(staff.body.error);
    expect(unknown.headers["retry-after"]).toBeDefined();
    expect(typeof unknown.body.resendAfterSec).toBe("number");
  });

  it("предел кодов за час для номера без учётки — тот же 503 с временем снятия", () => {
    const phone = `+99269${tail}`;
    const t0 = Date.UTC(2026, 11, 23, 9, 0, 0);
    for (let i = 0; i < LOGIN_SMS_PER_HOUR; i++) expect(issueUnknownPhoneCode(phone, t0 + i * 61_000).ok).toBe(true);
    const blocked = issueUnknownPhoneCode(phone, t0 + LOGIN_SMS_PER_HOUR * 61_000);
    expect(blocked).toMatchObject({ ok: false, blockReason: "hour" });
    expect(blocked.ok ? 0 : blocked.blockedUntilMs).toBe(t0 + 60 * 60 * 1000 + 60_000);
    expect(issueUnknownPhoneCode(phone, t0 + 61 * 60 * 1000).ok).toBe(true);
  });
});
