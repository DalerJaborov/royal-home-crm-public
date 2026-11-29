import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as gemini from "../src/ai/geminiClient.js";
import * as embeddings from "../src/ai/embeddings.js";
import * as tg from "../src/telegram/api.js";
import { runLifeTick } from "../src/lib/shabnamLife/wake.js";

// «Жизнь Шабнам» (29.11.2026): порыв целиком на базе, модель и Telegram подменены. Проверяем то, что модель обойти
// не может: выдуманное число не уходит, спор — молчит, «помолчи» — молчит, хорошая реплика уходит через дверь,
// реакция ставится только на сообщение из ленты, всё пишется в журнал порывов.

vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: vi.fn(),
}));
vi.mock("../src/ai/embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/embeddings.js")>()),
  embedText: vi.fn(),
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: vi.fn(async () => ({ message_id: 9001 })),
  setMessageReaction: vi.fn(async () => "sent"),
}));

const unique = randomInt(100_000, 900_000);
const chatId = String(-980_000_000 - unique);
const noon = new Date("2026-11-29T07:00:00Z"); // 12:00 Душанбе
const awake = () => 0; // монетка: проснулась
let agentId = "";
let before: Record<string, unknown> | null = null;
const callGemini = vi.mocked(gemini.callGemini);
const embedText = vi.mocked(embeddings.embedText);
const send = vi.mocked(tg.sendHtmlMessage);
const react = vi.mocked(tg.setMessageReaction);

const say = (text: string, extra: Record<string, unknown> = {}) =>
  ({ action: "say", form: "text", text, topic: "тест", mood: "бодрая", why: "проверка", ...extra });

async function groupMessage(messageId: number, text: string, minutesAgo = 30) {
  const at = new Date(noon.getTime() - minutesAgo * 60_000);
  await prisma.assistantTelegramContext.create({
    data: { groupChatId: chatId, messageId, occurredAt: at, sourceVersion: at, sourceUpdateId: BigInt(messageId), expiresAt: new Date(noon.getTime() + 86_400_000), text, authorAgentId: agentId, propertyRefs: [] },
  });
}

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Жизнь тест", phone: `+992980${unique}` } })).id;
  before = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true, shabnamLifeEnabled: true, shabnamLifeRehearsalEnabled: true, shabnamLifeMemoryEnabled: true, shabnamLifeMatchmakerEnabled: true } });
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId, shabnamLifeEnabled: true, shabnamLifeRehearsalEnabled: false, shabnamLifeMemoryEnabled: false, shabnamLifeMatchmakerEnabled: false } });
});

afterAll(async () => {
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.shabnamMind.deleteMany({ where: { chatId } });
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

beforeEach(async () => {
  callGemini.mockReset();
  embedText.mockReset();
  embedText.mockResolvedValue(null);
  send.mockClear();
  react.mockClear();
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date(0) } });
});

describe("порыв Шабнам", () => {
  it("спала — ничего не делает и модель не зовёт", async () => {
    expect((await runLifeTick(noon, () => 0.99)).kind).toBe("asleep");
    expect(callGemini).not.toHaveBeenCalled();
  });

  it("хорошая реплика уходит в группу команды через дверь и пишется в журнал", async () => {
    await groupMessage(11, "Всем доброе утро!");
    callGemini.mockResolvedValue(say("Дустон, а у нас сегодня тихо 🙂"));
    const out = await runLifeTick(noon, awake);
    expect(out.kind).toBe("said");
    // Смайлик не в конце (владелец 29.11.2026): чистка переносит его в начало фразы.
    expect(send).toHaveBeenCalledWith(chatId, "🙂 Дустон, а у нас сегодня тихо");
    expect(await prisma.shabnamImpulse.count({ where: { chatId, action: "say" } })).toBe(1);
  });

  it("выдуманное число не уходит: журнал «blocked»", async () => {
    await groupMessage(12, "Сегодня было 7 показов");
    callGemini.mockResolvedValue(say("Ого, 18 показов за день!"));
    const out = await runLifeTick(noon, awake);
    expect(out).toMatchObject({ kind: "blocked", reason: "numbers:18" });
    expect(send).not.toHaveBeenCalled();
  });

  it("номер сообщения (#4711) — не данные: «4711 показов» не проходит", async () => {
    await groupMessage(4711, "Сегодня было 7 показов");
    callGemini.mockResolvedValue(say("Целых 4711 показов!"));
    expect(await runLifeTick(noon, awake)).toMatchObject({ kind: "blocked" });
  });

  it("спор в беседе — молчит, модель не зовёт", async () => {
    await groupMessage(13, "Опять штраф за опоздание, это нечестно");
    expect((await runLifeTick(noon, awake)).kind).toBe("dispute");
    expect(callGemini).not.toHaveBeenCalled();
  });

  it("«помолчи» — молчит", async () => {
    await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { proactiveMutedUntil: new Date(noon.getTime() + 3_600_000) } });
    expect((await runLifeTick(noon, awake)).kind).toBe("muted");
  });

  it("реакция — только на сообщение из ленты", async () => {
    await groupMessage(14, "Первый показ у новенькой прошёл!");
    callGemini.mockResolvedValue(say("", { form: "reaction", reaction_message: 999, reaction_emoji: "🎉" }));
    expect(await runLifeTick(noon, awake)).toMatchObject({ kind: "blocked", reason: "reaction-target" });
    callGemini.mockResolvedValue(say("", { form: "reaction", reaction_message: 14, reaction_emoji: "🎉" }));
    expect((await runLifeTick(noon, awake)).kind).toBe("said");
    expect(react).toHaveBeenCalledWith(chatId, 14, "🎉");
  });

  it("зацикливание: сразу после своего сообщения — пауза", async () => {
    await prisma.shabnamGroupPost.create({ data: { chatId, kind: "life_text", dedupKey: `t:${unique}`, text: "x", createdAt: new Date(noon.getTime() - 60_000) } });
    expect((await runLifeTick(noon, awake)).kind).toBe("loop");
  });
});
