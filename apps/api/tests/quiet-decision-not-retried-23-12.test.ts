import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCustomerMessengerFixture, type CustomerMessengerFixture } from "./helpers/customerMessengerFixture.js";

/**
 * БОТ РЕШИЛ МОЛЧАТЬ — ПОВТОР ЧЕРЕЗ ПОЛЧАСА НЕ ОТВЕЧАЕТ (23.12.2026, прод 16–18.12: 5 из 5).
 *
 * Живой ход промолчал по решению (чужой ролик без слов, нераспознанное вложение — `silent` из вебхука), а повтор
 * «зависших» (lib/stuckConversations.ts) видел «последняя реплика клиента без ответа» и проигрывал ход заново уже без
 * признака молчания: модель отвечала там, где бот сам решил промолчать. Теперь решение молчать — отметка quietDecision
 * на реплике (messengers/quietTurn.ts): выборка её не берёт, проигрыш не зовёт модель. Обычная неотвеченная реплика
 * (настоящий сбой) по-прежнему «зависшая».
 */

const { callAi } = vi.hoisted(() => ({ callAi: vi.fn() }));
vi.mock("../src/ai/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/client.js")>()),
  callAiText: callAi,
}));
const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn(async () => "mid-out-quiet") }));
vi.mock("../src/messengers/meta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/messengers/meta.js")>()),
  sendMessage,
}));

const { prisma } = await import("../src/db.js");
const { processMessengerTurn } = await import("../src/messengers/conversation.js");
const { findStuckConversations, retryStuckConversation } = await import("../src/lib/stuckConversations.js");
const { admitLegacyPhysicalPost, legacyPhysicalDigest } = await import("../src/lib/customerLegacyPhysical.js");
const { legacyMetaDmSourceHash } = await import("../src/lib/customerLegacyPhysicalSource.js");
const { cleanupLegacyPhysicalFixture } = await import("./helpers/cleanupLegacyPhysicalFixture.js");
const attempts: string[] = [];

const runId = Date.now().toString(36);
let instagram: CustomerMessengerFixture;

beforeAll(async () => { instagram = await createCustomerMessengerFixture("INSTAGRAM"); });
beforeEach(() => {
  callAi.mockReset();
  callAi.mockResolvedValue({ reply: ["Видео не открылось, какую квартиру ищете?"], ready: false, confident: true, topic: "other", openQuestion: "", clientAnsweredOpenQuestion: false });
  sendMessage.mockClear();
});
afterEach(async () => { await instagram.cleanupConversations(); });
afterAll(async () => { await cleanupLegacyPhysicalFixture({ ids: attempts }); await instagram.dispose(); await prisma.$disconnect(); });

type Msg = { role: string; content: string; quietDecision?: string; mid?: string; at?: string };
const minutesAgo = (m: number) => new Date(Date.now() - m * 60 * 1000);

async function messagesOf(id: string): Promise<Msg[]> {
  const row = await prisma.botConversation.findUniqueOrThrow({ where: { id }, select: { messages: true } });
  return (row.messages as unknown as Msg[]) ?? [];
}
async function stuckIds(): Promise<string[]> { return (await findStuckConversations()).map((r) => r.id); }

describe("Молчание по решению — не «зависшая» переписка", () => {
  it("чужой ролик без слов (silent из вебхука): реплика с отметкой, повтор её не берёт и модель не зовёт", async () => {
    const peer = `quiet-share-${runId}`;
    const result = await processMessengerTurn({ ...instagram.turnInput(peer), text: "https://www.instagram.com/reel/QUIETx1/",
      silent: true, messageId: `mid-in-${runId}-1` });
    expect(result.shouldReply).toBe(false);
    expect(result.quiet).toBe("silent_input");
    const conv = await prisma.botConversation.findFirstOrThrow({ where: { endpointScopeId: instagram.transport.endpointScopeId, subscriberId: peer } });
    const last = (await messagesOf(conv.id)).at(-1)!;
    expect(last).toMatchObject({ role: "user", quietDecision: "silent_input" });

    // Прошло больше пяти минут — раньше крон здесь ставил повтор.
    await prisma.botConversation.update({ where: { id: conv.id }, data: { lastMessageAt: minutesAgo(31) } });
    expect(await stuckIds()).not.toContain(conv.id);

    // И проигрыш сам по себе (кнопка «Повторить зависшим», уже поставленное задание) — без модели и без отправки.
    const stored = await prisma.botConversation.findUniqueOrThrow({ where: { id: conv.id } });
    const outcome = await retryStuckConversation({ id: conv.id, channel: "INSTAGRAM", subscriberId: peer, name: null,
      accountId: stored.accountId, lastText: last.content, lastMid: last.mid ?? null, lastMessageAt: stored.lastMessageAt! }, "ai_retry");
    expect(outcome).toBe("no-reply");
    expect(callAi).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("повтор, сам дошедший до решения молчать («рахмат» после нашей реплики без вопроса), ставит отметку: второго повтора нет", async () => {
    const peer = `quiet-ack-${runId}`;
    const conv = await instagram.ensureConversation(peer);
    await prisma.botConversation.update({ where: { id: conv.id }, data: {
      lastMessageAt: minutesAgo(31),
      messages: [
        { role: "user", content: "Салом, хонаи дуҳуҷрагӣ доред?", at: minutesAgo(40).toISOString(), mid: `mid-a-${runId}` },
        { role: "assistant", content: "Ҳа, ҳаст. Агент ба шумо занг мезанад.", at: minutesAgo(39).toISOString() },
        { role: "user", content: "Рахмат", at: minutesAgo(31).toISOString(), mid: `mid-b-${runId}` },
      ],
    } });
    expect(await stuckIds()).toContain(conv.id);
    const stored = await prisma.botConversation.findUniqueOrThrow({ where: { id: conv.id } });
    const outcome = await retryStuckConversation({ id: conv.id, channel: "INSTAGRAM", subscriberId: peer, name: null,
      accountId: stored.accountId, lastText: "Рахмат", lastMid: `mid-b-${runId}`, lastMessageAt: stored.lastMessageAt! }, "ai_retry");
    expect(outcome).toBe("no-reply");
    expect(callAi).not.toHaveBeenCalled();
    expect((await messagesOf(conv.id)).at(-1)).toMatchObject({ role: "user", content: "Рахмат", quietDecision: expect.stringMatching(/^(ack_only|repeat_thanks)$/) });
    expect(await stuckIds()).not.toContain(conv.id);
  });

  it("ответ на эту реплику уже уходил в Meta (already_attempted): повтор ставит отметку один раз, а не каждые полчаса", async () => {
    // Прод 09–18.12: «already_attempted» ×6 и «3 пустых повтора» — та же реплика выбиралась снова и снова, хотя второй
    // отправки на неё не будет никогда (защита от двойного ответа, lib/customerLegacyPhysical.ts).
    const peer = `quiet-sent-${runId}`, mid = `mid-sent-${runId}`;
    const conv = await instagram.ensureConversation(peer);
    await prisma.botConversation.update({ where: { id: conv.id }, data: {
      lastMessageAt: minutesAgo(31),
      messages: [{ role: "user", content: "Нархи хона чанд аст?", at: minutesAgo(31).toISOString(), mid }],
    } });
    const scope = await prisma.customerEndpointScope.findUniqueOrThrow({ where: { id: instagram.transport.endpointScopeId }, select: { scopeRevision: true } });
    const sourceHash = legacyMetaDmSourceHash(mid)!;
    attempts.push(await admitLegacyPhysicalPost({ endpointScopeId: instagram.transport.endpointScopeId, scopeRevision: scope.scopeRevision.toString(),
      channel: "INSTAGRAM", surface: "dm", targetDigest: legacyPhysicalDigest(`t-${runId}`), payloadDigest: legacyPhysicalDigest(`p-${runId}`),
      effectKey: legacyPhysicalDigest(`e-${runId}`), sourceHash }));
    expect(await stuckIds()).toContain(conv.id);
    const stored = await prisma.botConversation.findUniqueOrThrow({ where: { id: conv.id } });
    const outcome = await retryStuckConversation({ id: conv.id, channel: "INSTAGRAM", subscriberId: peer, name: null,
      accountId: stored.accountId, lastText: "Нархи хона чанд аст?", lastMid: mid, lastMessageAt: stored.lastMessageAt! }, "ai_retry");
    expect(outcome).toBe("no-reply");
    expect(callAi).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect((await messagesOf(conv.id)).at(-1)).toMatchObject({ role: "user", quietDecision: "reply_attempted" });
    expect(await stuckIds()).not.toContain(conv.id);
  });

  it("настоящая неотвеченная реплика без решения молчать — по-прежнему зависшая", async () => {
    const peer = `quiet-control-${runId}`;
    const conv = await instagram.ensureConversation(peer);
    await prisma.botConversation.update({ where: { id: conv.id }, data: {
      lastMessageAt: minutesAgo(31),
      messages: [{ role: "user", content: "Нархи хонаи сеҳуҷрагӣ чанд аст?", at: minutesAgo(31).toISOString(), mid: `mid-c-${runId}` }],
    } });
    expect(await stuckIds()).toContain(conv.id);
  });

  it("помеченная реплика, за которой лежит неудачный ответ бота: не поднимается каждые полчаса (ревью 23.12, М3)", async () => {
    const peer = `quiet-failed-tail-${runId}`;
    const conv = await instagram.ensureConversation(peer);
    const at = minutesAgo(31).toISOString();
    await prisma.botConversation.update({ where: { id: conv.id }, data: {
      lastMessageAt: minutesAgo(31),
      messages: [
        { role: "user", content: "ок", at, mid: `mid-q-${runId}`, quietDecision: "ack_only" },
        { role: "assistant", content: "Хорошо.", at, deliveryStatus: "failed" },
      ],
    } });
    expect(await stuckIds()).not.toContain(conv.id);
    // Контроль: без отметки такой хвост по-прежнему «завис» (неудачный ответ надо повторить).
    const messages = await messagesOf(conv.id);
    delete messages[0].quietDecision;
    await prisma.botConversation.update({ where: { id: conv.id }, data: { messages: messages as never } });
    expect(await stuckIds()).toContain(conv.id);
  });
});
