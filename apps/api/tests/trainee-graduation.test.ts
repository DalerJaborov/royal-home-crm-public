/**
 * Режим «Стажёр» (29.11.2026): прогресс, условия выпуска директора, выпуск одной фразой через
 * Шабнам, еженедельное предложение директору. Наставника нет, выпуск решает директор.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ list: [] as Array<{ agentId: string; html?: unknown; kind: string }> }));
vi.mock("../src/telegram/staffNotice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/staffNotice.js")>()),
  sendStaffNotice: vi.fn(async (input: { agentId: string; html?: unknown; kind: string }) => {
    sent.list.push(input);
    return "sent";
  }),
}));

import { prisma } from "../src/db.js";
import { runAsActor } from "../src/lib/requestActor.js";
import { trainingPhone, invalidateTrainingScopeCache } from "../src/lib/trainee/trainingScope.js";
import { acceptingLeadsWhere } from "../src/services/leads/selection.js";
import { graduationReady, setTraineeStatus, traineeProgress, weeklyGraduationOffers } from "../src/lib/trainee/progress.js";
import { sendWeeklyGraduationOffers } from "../src/lib/trainee/digest.js";
import { traineeProgressTool, traineeSetTool, traineeSettingsTool } from "../src/ai/assistant/tools/traineeTools.js";
import type { AssistantActor } from "../src/ai/assistant/actor.js";

const runId = String(Date.now()).slice(-6);
let traineeId = "";
let directorId = "";
let settingsBefore: unknown = null;
const name = `Стажёрвыпуск${runId}`;

const actor = (id: string, role: string): AssistantActor => ({ id, role, surface: "telegram-private", permissions: new Set() } as unknown as AssistantActor);

beforeAll(async () => {
  settingsBefore = (await prisma.settings.findUnique({ where: { id: "singleton" }, select: { traineeConfig: true } }))?.traineeConfig ?? null;
  traineeId = (await prisma.agent.create({ data: { fullName: name, phone: `+992935${runId}`, role: "AGENT", passwordHash: "x" } })).id;
  directorId = (await prisma.agent.create({ data: { fullName: `Директор ${runId}`, phone: `+992936${runId}`, role: "DIRECTOR", passwordHash: "x", telegramChatId: `dir-${runId}` } })).id;
}, 120_000);

afterAll(async () => {
  await prisma.settings.updateMany({ where: { id: "singleton" }, data: { traineeConfig: settingsBefore ?? undefined } });
  await prisma.traineeSession.deleteMany({ where: { agentId: traineeId } });
  await prisma.lessonProgress.deleteMany({ where: { agentId: traineeId } });
  await prisma.agent.deleteMany({ where: { id: { in: [traineeId, directorId] } } });
}, 120_000);

describe("выпуск и прогресс", () => {
  it("директор делает стажёром одной фразой; стажёр выпадает из раздачи", async () => {
    const res = (await traineeSetTool.run({ name, trainee: true }, { actor: actor(directorId, "DIRECTOR") })) as { done?: boolean };
    expect(res.done).toBe(true);
    const inQueue = await prisma.agent.count({ where: { ...acceptingLeadsWhere(), id: traineeId } });
    expect(inQueue).toBe(0);
  });

  it("не директор выпустить не может", async () => {
    const res = (await traineeSetTool.run({ name, trainee: false }, { actor: actor(traineeId, "AGENT") })) as { error?: string };
    expect(res.error).toBeTruthy();
    expect((await prisma.agent.findUnique({ where: { id: traineeId } }))?.isTrainee).toBe(true);
  });

  it("прогресс: уроки, тренировки, средний балл, динамика", async () => {
    await prisma.lessonProgress.createMany({ data: [1, 2, 2, 3].map((n, i) => ({ agentId: traineeId, number: n, lang: i === 2 ? "tj" : "ru" })) });
    const base = { agentId: traineeId, chatId: `g-${runId}`, personaId: "x", persona: {}, status: "finished", turns: 5 };
    for (const score of [40, 50, 60, 70, 80, 90]) await prisma.traineeSession.create({ data: { ...base, score } });
    const p = await traineeProgress(traineeId);
    expect(p).toMatchObject({ lessons: 3, sessions: 6, avgScore: 65, trend: 30 });
    expect(graduationReady(p!, { minLessons: null, minSessions: null, minAvgScore: null })).toBe(true);
    expect(graduationReady(p!, { minLessons: 5, minSessions: null, minAvgScore: null })).toBe(false);
    expect(graduationReady(p!, { minLessons: 3, minSessions: 6, minAvgScore: 70 })).toBe(false);
  });

  it("директор задаёт условия словами; готовых нет — Шабнам молчит, есть — пишет директору раз в неделю", async () => {
    await traineeSettingsTool.run({ minLessons: 10 }, { actor: actor(directorId, "DIRECTOR") });
    const none = await weeklyGraduationOffers(new Date("2026-12-07T05:00:00Z"));
    expect(none.text).toBeNull();
    await traineeSettingsTool.run({ minLessons: null }, { actor: actor(directorId, "DIRECTOR") });
    sent.list.length = 0;
    const r = await sendWeeklyGraduationOffers(new Date("2026-12-07T05:00:00Z"));
    expect(r.sent).toBeGreaterThanOrEqual(1);
    const mine = sent.list.find((s) => s.agentId === directorId);
    expect(String(mine?.html)).toMatch(/Сделать полноценным агентом\?/);
    expect(String(mine?.html)).not.toContain("—");
    sent.list.length = 0;
    const again = await sendWeeklyGraduationOffers(new Date("2026-12-08T05:00:00Z"));
    expect(again.sent).toBe(0);
  });

  it("свой учебный клиент директора: с телефоном не принимается, без — принимается", async () => {
    const persona = {
      name: "Сабрина", title: "Сабрина, переезжает из Худжанда", gender: "female", kind: "BUYER", lang: "ru",
      character: "Вежливая, но всё сравнивает с Худжандом", background: "Переезжает к мужу в Душанбе",
      hiddenGoal: "Нужна квартира рядом со школой для дочки", objections: ["В Худжанде дешевле"],
      opener: "Здравствуйте, ищу двушку", success: "Агент спросил про школу и назначил показ",
    };
    const bad = (await traineeSettingsTool.run({ addPersona: { ...persona, background: "Номер 900112233" } }, { actor: actor(directorId, "DIRECTOR") })) as { error?: string };
    expect(bad.error).toBeTruthy();
    const ok = (await traineeSettingsTool.run({ addPersona: persona }, { actor: actor(directorId, "DIRECTOR") })) as { done?: boolean };
    expect(ok.done).toBe(true);
  });

  it("выпуск одной фразой: флаг снят, снова в раздаче; стажёр видит только свой прогресс", async () => {
    invalidateTrainingScopeCache();
    const own = (await traineeProgressTool.run({}, { actor: actor(traineeId, "AGENT") })) as { trainees: unknown[] };
    expect(own.trainees).toHaveLength(1);
    // Задача по учебной карточке у выпускника закрывается при выпуске.
    const card = await runAsActor(traineeId, async () => await prisma.client.create({ data: { fullName: "Учебный выпуск", phone: trainingPhone(), source: "WEBSITE" } }));
    const task = await prisma.interaction.create({ data: { clientId: card.id, agentId: traineeId, type: "CALL", notes: "перезвонить", nextActionDate: new Date() } });
    const res = (await traineeSetTool.run({ name, trainee: false }, { actor: actor(directorId, "DIRECTOR") })) as { result?: string };
    expect(res.result).toMatch(/выпущен/);
    expect((await prisma.interaction.findUnique({ where: { id: task.id } }))?.taskCancelledAt).not.toBeNull();
    await prisma.interaction.deleteMany({ where: { clientId: card.id } });
    await prisma.client.deleteMany({ where: { id: card.id } });
    const row = await prisma.agent.findUnique({ where: { id: traineeId } });
    expect(row?.isTrainee).toBe(false);
    expect(row?.traineeSince).toBeNull();
    expect(await setTraineeStatus(traineeId, false, directorId)).toMatchObject({ ok: true, changed: false });
  });
});
