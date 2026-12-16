import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { createCustomerMessengerFixture, type CustomerMessengerFixture } from "./helpers/customerMessengerFixture.js";
import { processAuthorComments, type CommentRunStats, type QueuedComment } from "../src/messengers/comments.js";
import { youtubeApiErrorForTest, isYouTubeTransientError } from "../src/messengers/youtubeComments.js";

/**
 * ОЧЕРЕДЬ КОММЕНТАРИЕВ БЕЗ СНА ПОД ЗАМКОМ (прод 16.12.2026).
 *
 * Тик крона держит общий замок (cron.ts, isCommentsRunning) и раньше спал 60-120 секунд перед каждым публичным ответом.
 * Комментарии ядра за это время стояли за замком, и у них истекал срок хода (120 с): 21 из 42 FAILED за 30 дней —
 * `managed_core:failed:expired`, часть с attempts=0. Теперь пауза — срок в строке (replyDueAt), а тик идёт дальше.
 *
 * Модель и Graph подменены; база, захват строки и запись итога — настоящие. Пауза включается подменой
 * commentReplyPaceMs (под тестами она 0 — остальные файлы проверяют ответ сразу).
 */

const { decide, pace, sleep, postReply } = vi.hoisted(() => ({
  decide: vi.fn(),
  pace: vi.fn(() => 0),
  sleep: vi.fn(async (_ms: number) => {}),
  postReply: { failWith: null as Error | null },
}));
vi.mock("../src/ai/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/client.js")>()),
  callAiText: decide,
}));
vi.mock("../src/messengers/humanPacing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/messengers/humanPacing.js")>()),
  sleep,
  commentReplyPaceMs: pace,
}));
// Канальные рубильники и ключи YouTube — не предмет этого файла: бот на канале включён.
vi.mock("../src/messengers/commentIngest.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/messengers/commentIngest.js")>()),
  isCommentsBotEnabled: async () => true,
}));
vi.mock("../src/messengers/commentGraphActions.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/messengers/commentGraphActions.js")>();
  return {
    ...original,
    postCommentReply: vi.fn(async (...args: Parameters<typeof original.postCommentReply>) => {
      if (postReply.failWith) throw postReply.failWith;
      return original.postCommentReply(...args);
    }),
  };
});

const runId = Date.now().toString(36);
let graphCalls: { url: string; method?: string }[] = [];
let instagram: CustomerMessengerFixture;
let savedPhoneConversation: boolean | null = null;

function jsonResponse(data: unknown): Response {
  const text = JSON.stringify(data);
  return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) } as unknown as Response;
}

beforeAll(async () => {
  savedPhoneConversation = (await prisma.settings.findUnique({ where: { id: "singleton" }, select: { botCommentPhoneConversation: true } }))
    ?.botCommentPhoneConversation ?? null;
  await prisma.settings.update({ where: { id: "singleton" }, data: { botCommentPhoneConversation: false } });
  instagram = await createCustomerMessengerFixture("INSTAGRAM");
});

afterAll(async () => {
  if (savedPhoneConversation !== null) {
    await prisma.settings.update({ where: { id: "singleton" }, data: { botCommentPhoneConversation: savedPhoneConversation } });
  }
  await prisma.instagramComment.deleteMany({ where: { commentId: { startsWith: `cq-${runId}` } } });
  await instagram.dispose();
});

beforeEach(() => {
  graphCalls = [];
  decide.mockReset();
  pace.mockReset();
  pace.mockReturnValue(90_000);
  sleep.mockClear();
  postReply.failWith = null;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: { body?: unknown; method?: string }) => {
    graphCalls.push({ url: String(url), method: init?.method });
    if (String(url).includes("fields=permalink")) return jsonResponse({ permalink: `https://www.instagram.com/p/cq${runId}/`, caption: "" });
    return jsonResponse({ id: `our-reply-${graphCalls.length}` });
  }));
});

afterEach(() => vi.unstubAllGlobals());

async function queue(suffix: string, over: { authorId?: string; text?: string; channel?: string; attempts?: number; note?: string;
  replyText?: string; replyDueAt?: Date } = {}): Promise<QueuedComment> {
  await prisma.instagramComment.deleteMany({ where: { commentId: `cq-${runId}-${suffix}` } });
  const authorId = over.authorId ?? `cq-author-${runId}-${suffix}`;
  const endpoint = instagram.turnInput(authorId);
  return (await prisma.instagramComment.create({ data: {
    commentId: `cq-${runId}-${suffix}`,
    channel: over.channel ?? "INSTAGRAM",
    accountExternalId: over.channel === "YOUTUBE" ? null : endpoint.accountExternalId,
    mediaId: `cq-media-${runId}`,
    authorId,
    authorName: "sardor",
    text: over.text ?? "Салом! Нархаш чанд?",
    replyDueAt: over.replyDueAt ?? new Date(),
    attempts: over.attempts ?? 0,
    ...(over.note ? { note: over.note } : {}),
    ...(over.replyText ? { replyText: over.replyText } : {}),
  } })) as QueuedComment;
}

const fresh = async (id: string) => (await prisma.instagramComment.findUniqueOrThrow({ where: { id } })) as QueuedComment & {
  replyCommentId: string | null; replyDueAt: Date; repliedAt: Date | null };
const stats = (): CommentRunStats => ({ replied: 0, hidden: 0, deleted: 0, escalated: 0, skipped: 0 });
const replies = () => graphCalls.filter((c) => c.url.includes("/replies"));

describe("публичный ответ ждёт сроком в строке, а не сном внутри тика", () => {
  it("тик не спит: готовый ответ ложится в строку со сроком 1-2 минуты, попытка не тратится", async () => {
    decide.mockResolvedValue({ action: "reply", reply: "Салом! Нархаш дар саҳифа навишта шудааст." });
    const row = await queue("paced");
    const before = Date.now();

    await processAuthorComments([row], stats());

    expect(sleep).not.toHaveBeenCalled();
    expect(replies()).toHaveLength(0);
    const saved = await fresh(row.id);
    expect(saved.status).toBe("PENDING");
    expect(saved.replyText).toBeTruthy();
    expect(saved.note).toMatch(/^paced_reply:/);
    expect(saved.attempts).toBe(0);
    expect(saved.replyDueAt.getTime()).toBeGreaterThanOrEqual(before + 90_000 - 1_000);
    expect(saved.replyDueAt.getTime()).toBeLessThanOrEqual(Date.now() + 90_000 + 1_000);
  });

  it("срок настал: следующий проход только публикует решённый текст, без второго хода модели", async () => {
    decide.mockResolvedValue({ action: "reply", reply: "Салом! Нархаш дар саҳифа навишта шудааст." });
    const row = await queue("paced-publish");
    await processAuthorComments([row], stats());
    const scheduled = await fresh(row.id);
    decide.mockClear();

    const run = stats();
    await processAuthorComments([scheduled], run);

    expect(decide).not.toHaveBeenCalled();
    expect(replies()).toHaveLength(1);
    expect(run.replied).toBe(1);
    const saved = await fresh(row.id);
    expect(saved.status).toBe("REPLIED");
    expect(saved.replyText).toBe(scheduled.replyText);
    expect(saved.replyCommentId).toBeTruthy();
    expect(saved.repliedAt).not.toBeNull();
    expect(saved.note ?? "").not.toMatch(/^paced_reply:/);
  });

  it("второй комментарий того же автора ждёт, пока первый ответ не опубликован (ограничитель круга видит его)", async () => {
    decide.mockResolvedValue({ action: "reply", reply: "Салом! Нархаш дар саҳифа навишта шудааст." });
    const authorId = `cq-same-${runId}`;
    const first = await queue("same-1", { authorId });
    const second = await queue("same-2", { authorId, text: "Дар куҷо?" });

    await processAuthorComments([first, second], stats());

    expect(decide).toHaveBeenCalledTimes(1);
    expect((await fresh(first.id)).note).toMatch(/^paced_reply:/);
    const waiting = await fresh(second.id);
    expect(waiting.status).toBe("PENDING");
    expect(waiting.attempts).toBe(0);
    expect(waiting.note).toBeNull();
  });
});

describe("временный отказ YouTube — терпеливая лесенка, а не no_answer после трёх попыток (прод 16.12.2026)", () => {
  it("классификатор: 5xx, processingFailure и квота — временные; нехватка прав — нет", () => {
    expect(isYouTubeTransientError(youtubeApiErrorForTest(503, {}))).toBe(true);
    expect(isYouTubeTransientError(youtubeApiErrorForTest(400, { error: { errors: [{ reason: "processingFailure" }] } }))).toBe(true);
    expect(isYouTubeTransientError(youtubeApiErrorForTest(403, { error: { errors: [{ reason: "quotaExceeded" }] } }))).toBe(true);
    expect(isYouTubeTransientError(youtubeApiErrorForTest(403, { error: { errors: [{ reason: "insufficientPermissions" }] } }))).toBe(false);
    expect(isYouTubeTransientError(new Error("HTTP 500"))).toBe(false);
  });

  it("третья неудачная публикация под роликом из-за 503 не хоронит комментарий", async () => {
    postReply.failWith = youtubeApiErrorForTest(503, { error: { errors: [{ reason: "backendError" }] } });
    const plan = JSON.stringify({ kind: "reply", status: "REPLIED", note: null });
    const row = await queue("yt-503", { channel: "YOUTUBE", attempts: 2, note: `paced_reply:${plan}`, replyText: "Раҳмат!" });

    await processAuthorComments([row], stats());

    const saved = await fresh(row.id);
    expect(saved.status).toBe("PENDING");
    expect(saved.attempts).toBe(3);
    // 5 мин × 2^(3-1) = 20 минут: лесенка недоступного ИИ, а не «ещё 5 минут и FAILED».
    expect(saved.replyDueAt.getTime()).toBeGreaterThan(Date.now() + 15 * 60_000);
    expect(saved.replyText).toBe("Раҳмат!");
  });

  it("постоянный отказ YouTube по-прежнему закрывается no_answer и не оставляет текст как «ответ бота»", async () => {
    postReply.failWith = youtubeApiErrorForTest(403, { error: { errors: [{ reason: "insufficientPermissions" }] } });
    const plan = JSON.stringify({ kind: "reply", status: "REPLIED", note: null });
    const row = await queue("yt-403", { channel: "YOUTUBE", attempts: 2, note: `paced_reply:${plan}`, replyText: "Раҳмат!" });

    await processAuthorComments([row], stats());

    const saved = await fresh(row.id);
    expect(saved.status).toBe("FAILED");
    expect(saved.note).toBe("no_answer");
    expect(saved.replyText).toBeNull();
  });
});
