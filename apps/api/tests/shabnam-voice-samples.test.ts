import { beforeEach, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { AUTOMATION_SWITCH_DEFAULT_OFF, isAutomationSwitchOn } from "@royal-home/shared";

const { sendVoice, findAgent, role } = vi.hoisted(() => ({ sendVoice: vi.fn(), findAgent: vi.fn(), role: { value: "ADMIN", seq: 0 } }));
vi.mock("../src/telegram/assistantVoice.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/telegram/assistantVoice.js")>()), sendAssistantVoiceReply: sendVoice }));
vi.mock("../src/db.js", () => ({ prisma: { $disconnect: vi.fn(), agent: { findUnique: findAgent } } }));
vi.mock("../src/lib/audit.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/audit.js")>()), logAudit: vi.fn() }));
vi.mock("../src/auth/middleware.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/auth/middleware.js")>()),
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => { (req as never as { agent: unknown }).agent = { id: `agent-${role.value}-${role.seq}`, role: role.value, permissions: new Set(["settings.manage"]) }; next(); },
  requirePermission: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
import { settingsShabnamVoiceSamplesRouter } from "../src/routes/settingsShabnamVoiceSamples.js";
import { VOICE_SAMPLES, resetVoiceSamplesCooldown } from "../src/lib/shabnamVoiceSamples.js";
import { prepareAssistantReply } from "../src/telegram/assistantReply.js";

const app = express();
app.use(express.json());
app.use("/samples", settingsShabnamVoiceSamplesRouter);

beforeEach(() => {
  resetVoiceSamplesCooldown();
  role.seq += 1; // свежий сотрудник на каждый тест: предел частоты маршрута считается по сотруднику
  sendVoice.mockReset().mockResolvedValue(true);
  findAgent.mockReset().mockResolvedValue({ telegramChatId: "777001" });
  role.value = "ADMIN";
});

it("defaults: tone ON, ambience and greetings OFF (owner decision 06.12.2026)", () => {
  expect(isAutomationSwitchOn({}, "shabnamWarmVoiceEnabled")).toBe(true);
  expect(isAutomationSwitchOn({}, "shabnamAmbientVoiceEnabled")).toBe(false);
  expect(isAutomationSwitchOn({}, "shabnamAmbientVoiceRuEnabled")).toBe(false);
  expect(AUTOMATION_SWITCH_DEFAULT_OFF.has("shabnamWarmVoiceEnabled")).toBe(false);
});

it("samples: one Russian, two Tajik, no digits, no dashes, language detected as declared", () => {
  expect(VOICE_SAMPLES.map((s) => s.language)).toEqual(["ru", "tg", "tg"]);
  for (const s of VOICE_SAMPLES) {
    expect(s.text).not.toMatch(/[0-9—–]/u);
    expect(prepareAssistantReply(s.text, false, s.language).language).toBe(s.language);
  }
});

it("director/admin: three samples go to the requester's own private chat only, with preview and caption", async () => {
  const res = await request(app).post("/samples").send({});
  expect(res.status).toBe(200);
  expect(res.body.sent).toHaveLength(3);
  expect(sendVoice).toHaveBeenCalledTimes(3);
  for (const call of sendVoice.mock.calls) {
    expect(call[0]).toBe("777001");
    expect(call[6]).toMatchObject({ preview: true, caption: expect.any(String) });
  }
  expect(findAgent).toHaveBeenCalledWith(expect.objectContaining({ where: { id: `agent-ADMIN-${role.seq}` } }));
});

it("a recipient in the body is rejected: no way to aim samples at a client or a group", async () => {
  const res = await request(app).post("/samples").send({ chatId: "-100500", telegramChatId: "555" });
  expect(res.status).toBe(400);
  expect(sendVoice).not.toHaveBeenCalled();
});

it("a group (negative) chat id stored on the agent is never used", async () => {
  findAgent.mockResolvedValue({ telegramChatId: "-1001234567" });
  const res = await request(app).post("/samples").send({});
  expect(res.status).toBe(409);
  expect(res.body.code).toBe("NOT_PRIVATE");
  expect(sendVoice).not.toHaveBeenCalled();
});

it("no linked Telegram: 409, nothing sent", async () => {
  findAgent.mockResolvedValue({ telegramChatId: null });
  expect((await request(app).post("/samples").send({})).status).toBe(409);
  expect(sendVoice).not.toHaveBeenCalled();
});

it("other roles are refused", async () => {
  for (const r of ["AGENT", "MANAGER", "ACCOUNTANT"]) {
    role.value = r;
    role.seq += 1;
    expect((await request(app).post("/samples").send({})).status).toBe(403);
  }
  expect(sendVoice).not.toHaveBeenCalled();
});

it("second press within two minutes is refused (429), voice unavailable gives 502 and frees the slot", async () => {
  expect((await request(app).post("/samples").send({})).status).toBe(200);
  const again = await request(app).post("/samples").send({});
  expect(again.status).toBe(429);
  expect(again.headers["retry-after"]).toBeDefined();
  resetVoiceSamplesCooldown();
  role.seq += 1;
  sendVoice.mockResolvedValue(false);
  expect((await request(app).post("/samples").send({})).status).toBe(502);
  sendVoice.mockResolvedValue(true);
  role.seq += 1;
  expect((await request(app).post("/samples").send({})).status).toBe(200);
});
