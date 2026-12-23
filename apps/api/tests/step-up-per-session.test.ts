import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";

/**
 * ПОДТВЕРЖДЕНИЕ ЛИЧНОСТИ ДЕЙСТВУЕТ НА ОДНОМ СЕАНСЕ УСТРОЙСТВА (23.12.2026).
 *
 * Окно, которое открывают вход кодом и /auth/step-up, принадлежит сеансу (sid в токене доступа),
 * а не сотруднику целиком: подтверждение на одном устройстве не открывает Настройки, привязку
 * отпечатка и смену номера-логина на другом. Выход и отзыв устройства закрывают окно этого сеанса.
 * Сторож: рабочий код не открывает окно на все сеансы (grantElevation — только для тестов).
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
const { signAccessToken, signRefreshToken } = await import("../src/auth/jwt.js");
const { isElevated, grantSessionElevation, revokeElevation } = await import("../src/lib/stepUp.js");
const { runAsActor } = await import("../src/lib/requestActor.js");
const { revokeSession } = await import("../src/lib/sessions.js");

const tail = String(Date.now()).slice(-7);
const phone = `+99266${tail}`;
let agentId = "";

const smsCode = () => sms.at(-1)?.text.match(/(\d{6})/)?.[1] ?? "";
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function sessionToken(device: string) {
  const session = await prisma.session.create({ data: { agentId, deviceKey: device, device: "Тест" } });
  return { sid: session.id, token: signAccessToken({ sub: agentId, role: "AGENT", sid: session.id }) };
}

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Агент окно сеанса", phone, role: "AGENT" } })).id;
});

beforeEach(async () => {
  sms.length = 0;
  revokeElevation(agentId);
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  await prisma.session.deleteMany({ where: { agentId } });
});

afterAll(async () => {
  revokeElevation(agentId);
  await prisma.loginSmsCode.deleteMany({ where: { agentId } });
  await prisma.session.deleteMany({ where: { agentId } });
  await prisma.loginLog.deleteMany({ where: { agentId } }).catch(() => {});
  await prisma.auditLog.deleteMany({ where: { entityId: agentId } }).catch(() => {});
  await prisma.agent.deleteMany({ where: { id: agentId } }).catch(() => {});
  await prisma.$disconnect();
});

describe("окно подтверждения у сеанса", () => {
  it("вход кодом открывает окно только своему сеансу: на другом устройстве Настройки и смена номера просят подтверждение", async () => {
    const other = await sessionToken("other-device");
    const asked = await request(app).post("/api/v1/auth/login/code").set("X-Device-Id", "login-device").send({ phone, channel: "sms" });
    expect(asked.status).toBe(200);
    const ok = await request(app)
      .post("/api/v1/auth/login/verify-code")
      .set("X-Device-Id", "login-device")
      .send({ pendingToken: asked.body.pendingToken, code: smsCode() });
    expect(ok.status).toBe(200);
    const fresh = ok.body.accessToken as string;

    expect((await request(app).get("/api/v1/auth/step-up").set(bearer(fresh))).body.elevated).toBe(true);
    expect((await request(app).get("/api/v1/auth/step-up").set(bearer(other.token))).body.elevated).toBe(false);
    expect((await request(app).post("/api/v1/me/passkeys/options").set(bearer(other.token))).status).toBe(428);
    expect((await request(app).post("/api/v1/me/passkeys/options").set(bearer(fresh))).status).not.toBe(428);

    const newPhone = `+99265${tail}`;
    const onOther = await request(app).patch("/api/v1/me").set(bearer(other.token)).send({ phone: newPhone });
    expect(onOther.status).toBe(428);
    expect((await prisma.agent.findUniqueOrThrow({ where: { id: agentId } })).phone).toBe(phone);
  });

  it("подтверждение кодом на одном устройстве не открывает другое; смена номера — в подтверждённом сеансе", async () => {
    const a = await sessionToken("device-a");
    const b = await sessionToken("device-b");
    const sent = await request(app).post("/api/v1/auth/step-up/send-code").set(bearer(a.token)).set("X-Device-Id", "device-a").send({});
    expect(sent.status).toBe(200);
    const confirmed = await request(app).post("/api/v1/auth/step-up").set(bearer(a.token)).set("X-Device-Id", "device-a").send({ code: smsCode() });
    expect(confirmed.status).toBe(200);
    expect((await request(app).get("/api/v1/auth/step-up").set(bearer(a.token))).body.elevated).toBe(true);
    expect((await request(app).get("/api/v1/auth/step-up").set(bearer(b.token))).body.elevated).toBe(false);
    expect((await request(app).patch("/api/v1/me").set(bearer(b.token)).send({ phone: `+99264${tail}` })).status).toBe(428);
    const changed = await request(app).patch("/api/v1/me").set(bearer(a.token)).send({ phone: `+99264${tail}` });
    expect(changed.status).toBe(200);
    await prisma.agent.update({ where: { id: agentId }, data: { phone } });
  });

  it("выход на устройстве закрывает окно этого сеанса, другое устройство не трогает", async () => {
    const a = await sessionToken("logout-a");
    const b = await sessionToken("logout-b");
    grantSessionElevation(agentId, a.sid);
    grantSessionElevation(agentId, b.sid);
    const out = await request(app).post("/api/v1/auth/logout").set("Cookie", `refreshToken=${signRefreshToken({ sub: agentId, sid: a.sid })}`).send({});
    expect(out.status).toBe(204);
    expect(isElevated(agentId, a.sid)).toBe(false);
    expect(isElevated(agentId, b.sid)).toBe(true);
  });

  it("отзыв устройства из профиля закрывает его окно", async () => {
    const lost = await sessionToken("lost");
    grantSessionElevation(agentId, lost.sid);
    expect(await revokeSession(agentId, lost.sid)).toBe(true);
    expect(isElevated(agentId, lost.sid)).toBe(false);
  });

  it("проверка без явного сеанса берёт сеанс текущего запроса; вне запроса окна нет", async () => {
    const a = await sessionToken("als-a");
    const b = await sessionToken("als-b");
    grantSessionElevation(agentId, a.sid);
    expect(runAsActor(agentId, () => isElevated(agentId), a.sid)).toBe(true);
    expect(runAsActor(agentId, () => isElevated(agentId), b.sid)).toBe(false);
    expect(isElevated(agentId)).toBe(false);
  });
});

describe("сторож: окно на все сеансы открывает только тест", () => {
  it("в src нет вызовов grantElevation вне lib/stepUp.ts", () => {
    const root = join(process.cwd(), "src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === "generated" || name === "node_modules") continue;
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name) && /\bgrantElevation\s*\(/.test(readFileSync(path, "utf8"))) offenders.push(relative(root, path).replace(/\\/g, "/"));
      }
    };
    walk(root);
    expect(offenders).toEqual(["lib/stepUp.ts"]);
  });
});
