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
const {
  maskPhoneForHint,
  issueUnknownPhoneCode,
  verifyUnknownPhoneCode,
  unknownPhoneSubject,
  LOGIN_SMS_PER_HOUR,
  LOGIN_SMS_MAX_ATTEMPTS,
  UNTRUSTED_CODES_PER_DAY,
  UNTRUSTED_WRONG_PER_DAY,
} = await import("../src/lib/loginSmsCode.js");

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

  it("токен не выдаёт, что учётки нет: подставной id выглядит как id сотрудника и постоянен для номера", async () => {
    const unknown = await ask(`+99262${tail}`);
    const sub = JSON.parse(Buffer.from(String(unknown.body.pendingToken).split(".")[1], "base64url").toString()).sub as string;
    expect(sub).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(sub).toBe(unknownPhoneSubject(`+99262${tail}`));
  });

  it("попытки на код и суточные пределы — как у сотрудника с незнакомого устройства", () => {
    const phone = `+99261${tail}`;
    const sub = unknownPhoneSubject(phone);
    const t0 = Date.UTC(2026, 11, 24, 6, 0, 0);
    expect(issueUnknownPhoneCode(phone, t0).ok).toBe(true);
    for (let i = 0; i < LOGIN_SMS_MAX_ATTEMPTS; i++) expect(verifyUnknownPhoneCode(sub, t0 + 1000 + i).error).toBe("Неверный код");
    expect(verifyUnknownPhoneCode(sub, t0 + 2000).error).toMatch(/Слишком много неверных попыток/);
    expect(verifyUnknownPhoneCode(sub, t0 + 6 * 60_000).error).toMatch(/Код истёк или запрошен на другом устройстве/);
    // Ещё один код и неверные вводы до суточного предела: дальше и выдача, и ввод отвечают суточным отказом.
    expect(issueUnknownPhoneCode(phone, t0 + 70 * 60_000).ok).toBe(true);
    for (let i = LOGIN_SMS_MAX_ATTEMPTS; i < UNTRUSTED_WRONG_PER_DAY; i++) verifyUnknownPhoneCode(sub, t0 + 71 * 60_000 + i);
    expect(verifyUnknownPhoneCode(sub, t0 + 72 * 60_000).error).toMatch(/неверных кодов за сутки/);
    expect(issueUnknownPhoneCode(phone, t0 + 140 * 60_000)).toMatchObject({ ok: false, blockReason: "day-wrong" });
  });

  it("кодов за сутки не больше предела — 503 day-codes, как у сотрудника", () => {
    const phone = `+99260${tail}`;
    const t0 = Date.UTC(2026, 11, 24, 0, 0, 0);
    for (let i = 0; i < UNTRUSTED_CODES_PER_DAY; i++) expect(issueUnknownPhoneCode(phone, t0 + i * 61 * 60_000).ok).toBe(true);
    expect(issueUnknownPhoneCode(phone, t0 + UNTRUSTED_CODES_PER_DAY * 61 * 60_000)).toMatchObject({ ok: false, blockReason: "day-codes" });
  });
});
