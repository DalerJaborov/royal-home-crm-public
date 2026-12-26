import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import * as OTPAuth from "otpauth";
import request from "supertest";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { encryptSecret } from "../src/crypto.js";
import { generateTotpSecret } from "../src/lib/totp.js";
import { SESSION_INACTIVITY_MS } from "../src/lib/sessions.js";

/**
 * КОД ПОДТВЕРЖДЕНИЯ И СПИСОК УСТРОЙСТВ (26.12.2026).
 * №6: неверный код у вошедшего отвечал 401 — клиент обновлял токен и слал тот же код ещё раз, сжигая две попытки.
 * №8: у кого код из приложения, тому СМС не шлём: сервер её всё равно не примет.
 * №9, №12: «это устройство» и срок отключения приходят вместе со списком; своё текущее устройство отсюда не отзывается.
 */
const runId = Date.now();
const password = "testpass123";
const agentIds: string[] = [];
const totp = (secret: string) => new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) }).generate();

async function person(tag: string, secret?: string) {
  const phone = `+99295${tag}${String(runId).slice(-5)}`;
  const agent = await prisma.agent.create({ data: { fullName: `Сотрудник кода ${tag}`, phone, role: "AGENT", passwordHash: await bcrypt.hash(password, 4),
    ...(secret ? { totpEnabled: true, totpSecret: encryptSecret(secret) } : {}) } });
  agentIds.push(agent.id);
  let login = (await request(app).post("/api/v1/auth/login").send({ phone, password })).body;
  if (secret) login = (await request(app).post("/api/v1/auth/login/verify-totp").send({ pendingToken: login.pendingToken, code: totp(secret) })).body;
  expect(login.accessToken).toBeTruthy();
  return { id: agent.id, auth: { Authorization: `Bearer ${login.accessToken as string}` } };
}

afterAll(async () => {
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
});

describe("неверный код у вошедшего сотрудника", () => {
  it("код из приложения и отключение защиты: 422 WRONG_CODE, а не «токен истёк»", async () => {
    const secret = generateTotpSecret();
    const a = await person("01", secret);
    const stepUp = await request(app).post("/api/v1/auth/step-up").set(a.auth).send({ code: "000000" });
    expect([stepUp.status, stepUp.body.code]).toEqual([422, "WRONG_CODE"]);
    const disable = await request(app).post("/api/v1/me/2fa/disable").set(a.auth).send({ code: "000000" });
    expect([disable.status, disable.body.code]).toEqual([422, "WRONG_CODE"]);
  });

  it("код из СМС: одна опечатка — одна потраченная попытка", async () => {
    const a = await person("02");
    const row = await prisma.loginSmsCode.create({ data: { agentId: a.id, codeHash: await bcrypt.hash("нет такого", 4), channel: "sms",
      expiresAt: new Date(Date.now() + 5 * 60_000) } });
    const wrong = await request(app).post("/api/v1/auth/step-up").set(a.auth).send({ code: "000000" });
    expect([wrong.status, wrong.body.code]).toEqual([422, "WRONG_CODE"]);
    expect((await prisma.loginSmsCode.findUniqueOrThrow({ where: { id: row.id } })).attempts).toBe(1);
  });

  it("сторож: «Неверный код» со статусом 401 остаётся только на входе", () => {
    const dir = path.resolve(import.meta.dirname, "../src/routes");
    const found: string[] = [];
    for (const name of readdirSync(dir, { recursive: true }) as string[]) {
      if (!name.endsWith(".ts")) continue;
      readFileSync(path.join(dir, name), "utf8").split("\n").forEach((line) => {
        if (/status\(401\).*(Неверный код|checked\.error)/.test(line)) found.push(name.replaceAll("\\", "/"));
      });
    }
    expect(found.filter((name) => name !== "auth.ts")).toEqual([]);
    const auth = readFileSync(path.join(dir, "auth.ts"), "utf8");
    const from = auth.indexOf('authRouter.post("/step-up"');
    expect(from).toBeGreaterThan(0);
    expect(auth.slice(from, auth.indexOf("authRouter.", from + 20))).not.toMatch(/status\(401\).*(Неверный код|checked\.error)/);
  });
});

describe("чем подтверждать личность", () => {
  it("включён код из приложения: СМС не уходит и код в базе не заводится", async () => {
    const a = await person("03", generateTotpSecret());
    expect((await request(app).get("/api/v1/auth/step-up").set(a.auth)).body.method).toBe("totp");
    const before = await prisma.loginSmsCode.count({ where: { agentId: a.id } });
    const res = await request(app).post("/api/v1/auth/step-up/send-code").set(a.auth).send({});
    expect([res.status, res.body.method]).toEqual([409, "totp"]);
    expect(res.body.error).toContain("приложени");
    expect(await prisma.loginSmsCode.count({ where: { agentId: a.id } })).toBe(before);
  });
});

describe("активные устройства", () => {
  it("список сам называет текущее устройство и срок; сессия 8 дней назад ещё жива", async () => {
    const a = await person("04");
    const old = await prisma.session.create({ data: { agentId: a.id, deviceKey: `old-${runId}`, device: "Старый телефон",
      lastSeenAt: new Date(Date.now() - 8 * 86_400_000) } });
    const list = await request(app).get("/api/v1/me/sessions").set(a.auth);
    expect(list.body.inactivityDays).toBe(SESSION_INACTIVITY_MS / 86_400_000);
    const ids = (list.body.sessions as Array<{ id: string }>).map((s) => s.id);
    expect(ids).toContain(old.id);
    expect(ids).toContain(list.body.currentSessionId);
    expect(list.body.currentSessionId).not.toBe(old.id);

    // Своё текущее — нельзя, чужое старое — можно.
    expect((await request(app).delete(`/api/v1/me/sessions/${list.body.currentSessionId}`).set(a.auth)).status).toBe(409);
    expect((await request(app).get("/api/v1/me/sessions").set(a.auth)).status).toBe(200);
    expect((await request(app).delete(`/api/v1/me/sessions/${old.id}`).set(a.auth)).status).toBeLessThan(300);
  });
});
