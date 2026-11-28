import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";

/**
 * ДЕНЬ РОЖДЕНИЯ СОТРУДНИКА (владелец 28.11.2026): сохранение, права, проверка даты и
 * сторож «не спрашивать чаще, чем решено, и не спрашивать после отказа».
 */
const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { updateStaffMember, listStaffDirectory } = await import("../src/lib/staffAdmin.js");
const { currentBirthdayPrompt, answerBirthdayPrompt } = await import("../src/lib/birthdayPrompt.js");

const runId = Date.now();
const tail = String(runId).slice(-7);
const ids: string[] = [];
let agentId = "";
let token = "";
let adminId = "";
const DAY = 24 * 60 * 60 * 1000;

const patchMe = (body: unknown) => request(app).patch("/api/v1/me").set("Authorization", `Bearer ${token}`).send(body);
const getMe = () => request(app).get("/api/v1/me").set("Authorization", `Bearer ${token}`);
const answer = (action: string) => request(app).post("/api/v1/me/birthday-prompt").set("Authorization", `Bearer ${token}`).send({ action });
const row = () =>
  prisma.agent.findUniqueOrThrow({
    where: { id: agentId },
    select: { birthDate: true, birthdayPromptAsks: true, birthdayPromptDeclined: true, birthdayPromptNextAt: true, birthdayOnboardedAt: true },
  });

beforeAll(async () => {
  // «Старый» сотрудник: заведён задолго до выката анкеты.
  const agent = await prisma.agent.create({
    data: { fullName: `Агент ДР ${runId}`, phone: `+99298${tail}`, role: "AGENT", passwordHash: "x", createdAt: new Date("2026-01-10T00:00:00Z") },
  });
  const admin = await prisma.agent.create({ data: { fullName: `Директор ДР ${runId}`, phone: `+99296${tail}`, role: "ADMIN", passwordHash: "x" } });
  agentId = agent.id;
  adminId = admin.id;
  ids.push(agent.id, admin.id);
  token = signAccessToken({ sub: agent.id, role: "AGENT" });
});
afterAll(async () => {
  await deleteAgentsWithTraces(ids);
});

describe("PATCH /me: своя дата рождения", () => {
  it("сохраняет день и месяц без года, отдаёт year: null", async () => {
    const res = await patchMe({ birthDate: { day: 29, month: 2 } });
    expect(res.status).toBe(200);
    expect(res.body.birthDate).toEqual({ day: 29, month: 2, year: null });
    expect((await row()).birthDate?.toISOString()).toBe("1904-02-29T00:00:00.000Z");
    expect((await getMe()).body.birthDate).toEqual({ day: 29, month: 2, year: null });
  });

  it("сохраняет с годом и стирает по null", async () => {
    const res = await patchMe({ birthDate: { day: 5, month: 3, year: 1990 } });
    expect(res.body.birthDate).toEqual({ day: 5, month: 3, year: 1990 });
    const cleared = await patchMe({ birthDate: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.birthDate).toBeNull();
    expect((await row()).birthDate).toBeNull();
  });

  it("не трогает дату, если поле не прислали", async () => {
    await patchMe({ birthDate: { day: 1, month: 1 } });
    const res = await patchMe({ fullName: `Агент ДР ${runId}` });
    expect(res.status).toBe(200);
    expect(res.body.birthDate).toEqual({ day: 1, month: 1, year: null });
  });

  it.each([
    ["31 февраля", { day: 31, month: 2 }],
    ["месяц 13", { day: 1, month: 13 }],
    ["будущий год", { day: 1, month: 1, year: new Date().getUTCFullYear() + 1 }],
    ["младше 14", { day: 1, month: 1, year: new Date().getUTCFullYear() - 10 }],
    ["старше 90", { day: 1, month: 1, year: new Date().getUTCFullYear() - 100 }],
    ["29 февраля в невисокосный год", { day: 29, month: 2, year: 1991 }],
    ["лишнее поле", { day: 1, month: 1, hack: 1 }],
  ])("отказ 400: %s", async (_name, birthDate) => {
    expect((await patchMe({ birthDate })).status).toBe(400);
  });
});

describe("директор и список сотрудников", () => {
  const actor = (role: string, manage: boolean) => ({ id: adminId, role, can: () => manage });

  it("директор вписывает дату любому сотруднику", async () => {
    const out = await updateStaffMember(actor("ADMIN", true), agentId, { birthDate: { day: 12, month: 7, year: 1995 } });
    expect(out.status).toBe(200);
    expect((await row()).birthDate?.toISOString()).toBe("1995-07-12T00:00:00.000Z");
  });

  it("директору список отдаёт дату, остальным её там нет", async () => {
    type Row = { id: string; birthDate?: unknown };
    const adminRows = (await listStaffDirectory(actor("ADMIN", true), { telephony: false })) as Row[];
    const adminRow = adminRows.find((r) => r.id === agentId);
    expect(adminRow).toBeDefined();
    expect(adminRow!.birthDate).toEqual({ day: 12, month: 7, year: 1995 });

    // Коллега без agents.manage видит справочник без даты рождения вовсе.
    const peerRows = (await listStaffDirectory(actor("AGENT", false), { telephony: false })) as Row[];
    const peerRow = peerRows.find((r) => r.id === agentId);
    expect(peerRow).toBeDefined();
    expect(peerRow).not.toHaveProperty("birthDate");
  });
});

describe("вопрос про день рождения: не чаще решённого", () => {
  const reset = () =>
    prisma.agent.update({
      where: { id: agentId },
      data: { birthDate: null, birthdayPromptAsks: 0, birthdayPromptDeclined: false, birthdayPromptNextAt: null, birthdayOnboardedAt: null },
    });

  it("старому сотруднику сначала назначается срок в 1–3 дня, сразу не спрашиваем", async () => {
    await reset();
    const now = new Date();
    expect(await currentBirthdayPrompt(agentId, now, 0.5)).toBeNull();
    const next = (await row()).birthdayPromptNextAt!;
    expect(next.getTime() - now.getTime()).toBeGreaterThanOrEqual(DAY);
    expect(next.getTime() - now.getTime()).toBeLessThanOrEqual(3 * DAY + 1000);
    // Повторный вход срок не передвигает.
    await currentBirthdayPrompt(agentId, new Date(now.getTime() + 1000), 0.99);
    expect((await row()).birthdayPromptNextAt!.getTime()).toBe(next.getTime());
  });

  it("после срока спрашиваем; «Позже» откладывает на неделю, после третьего раза молчим", async () => {
    await reset();
    const t0 = new Date();
    await currentBirthdayPrompt(agentId, t0, 0);
    let now = new Date(t0.getTime() + 4 * DAY);
    expect(await currentBirthdayPrompt(agentId, now)).toBe("reminder");
    for (let i = 1; i <= 3; i++) {
      await answerBirthdayPrompt(agentId, "later", now);
      const r = await row();
      expect(r.birthdayPromptAsks).toBe(i);
      expect(r.birthdayPromptNextAt!.getTime() - now.getTime()).toBe(7 * DAY);
      now = new Date(r.birthdayPromptNextAt!.getTime() + 1000);
      // Через неделю снова спрашиваем, пока не исчерпали три раза.
      expect(await currentBirthdayPrompt(agentId, now)).toBe(i < 3 ? "reminder" : null);
    }
  });

  it("«Позже» не в свой срок и из двух вкладок подряд считается один раз", async () => {
    await reset();
    const t0 = new Date();
    await currentBirthdayPrompt(agentId, t0, 0);
    // Срок ещё не пришёл: «Позже» ничего не тратит.
    expect((await answer("later")).status).toBe(200);
    expect((await row()).birthdayPromptAsks).toBe(0);
    // Срок пришёл, окно открыто в двух вкладках: нажали в обеих почти разом.
    await prisma.agent.update({ where: { id: agentId }, data: { birthdayPromptNextAt: new Date(Date.now() - 1000) } });
    await Promise.all([answer("later"), answer("later")]);
    expect((await row()).birthdayPromptAsks).toBe(1);
  });

  it("«Не хочу указывать» гасит вопрос навсегда", async () => {
    await reset();
    await currentBirthdayPrompt(agentId, new Date(), 0);
    expect((await answer("decline")).status).toBe(200);
    expect((await row()).birthdayPromptDeclined).toBe(true);
    expect(await currentBirthdayPrompt(agentId, new Date(Date.now() + 365 * DAY))).toBeNull();
  });

  it("с датой не спрашиваем; чужое действие — 400", async () => {
    await reset();
    await patchMe({ birthDate: { day: 3, month: 4 } });
    expect(await currentBirthdayPrompt(agentId, new Date(Date.now() + 30 * DAY))).toBeNull();
    expect((await answer("later-forever")).status).toBe(400);
  });

  it("новичку анкета сразу, один раз; рубильник её гасит", async () => {
    const fresh = await prisma.agent.create({ data: { fullName: `Новичок ДР ${runId}`, phone: `+99295${tail}`, role: "AGENT", passwordHash: "x", createdAt: new Date("2026-12-05T00:00:00Z") } });
    ids.push(fresh.id);
    expect(await currentBirthdayPrompt(fresh.id)).toBe("onboarding");
    await answerBirthdayPrompt(fresh.id, "later");
    // Анкета закрыта «Позже»: следующий вопрос через неделю, сразу не спрашиваем.
    expect(await currentBirthdayPrompt(fresh.id, new Date(), 0.5)).toBeNull();
    await prisma.agent.update({ where: { id: fresh.id }, data: { birthdayOnboardedAt: null } });
    await prisma.settings.upsert({ where: { id: "singleton" }, update: { birthdayPromptEnabled: false }, create: { id: "singleton", birthdayPromptEnabled: false } });
    try {
      expect(await currentBirthdayPrompt(fresh.id)).toBeNull();
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { birthdayPromptEnabled: true } });
    }
  });
});
