/**
 * Тесты клиента ответов Threads. `fetch` подменяется: реальных запросов к
 * graph.threads.net нет, ключ заведомо поддельный.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ThreadsApiError,
  ThreadsReplyTextError,
  THREADS_REPLY_TEXT_MAX,
  getReply,
  listConversation,
  listReplies,
  replyToThread,
  setReplyHidden,
  threadsTextLength,
  type ThreadsLogger,
} from "../src/lib/threadsReplies.js";

const TOKEN = "test-token";
const BASE = "https://graph.threads.test";
const noSleep = vi.fn(async (_ms: number) => {});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function graphError(code: number, message: string, status = 400, extra: Record<string, unknown> = {}): Response {
  return json({ error: { message, type: "OAuthException", code, fbtrace_id: "trace", ...extra } }, status);
}

/** Очередь ответов для подменного fetch + журнал вызовов. */
function mockFetch(...responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("лишний вызов fetch");
    if (next instanceof Error) throw next;
    return next;
  });
  return { fetchImpl: impl as unknown as typeof fetch, calls, impl };
}

const reply = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  text: `Комментарий ${id}`,
  username: "client_user",
  timestamp: "2026-12-17T08:00:00+0000",
  media_type: "TEXT_POST",
  has_replies: false,
  root_post: { id: "100" },
  replied_to: { id: "100" },
  is_reply: true,
  is_reply_owned_by_me: false,
  hide_status: "NOT_HUSHED",
  ...extra,
});

const common = { baseUrl: BASE, sleep: noSleep };

describe("listReplies / listConversation", () => {
  it("читает две страницы по курсору", async () => {
    const { fetchImpl, calls } = mockFetch(
      json({ data: [reply("1"), reply("2")], paging: { cursors: { before: "b1", after: "a1" }, next: "https://next" } }),
      json({ data: [reply("3")], paging: { cursors: { before: "b2", after: "a2" } } })
    );

    const page1 = await listReplies({ mediaId: "100", accessToken: TOKEN, limit: 2, fetchImpl, ...common });
    expect(page1.replies.map((r) => r.id)).toEqual(["1", "2"]);
    expect(page1.nextCursor).toBe("a1");
    expect(page1.replies[0]).toMatchObject({ rootPostId: "100", replyToId: "100", isOwnedByMe: false, username: "client_user" });

    const page2 = await listReplies({ mediaId: "100", accessToken: TOKEN, limit: 2, after: page1.nextCursor!, fetchImpl, ...common });
    expect(page2.replies.map((r) => r.id)).toEqual(["3"]);
    // `next` нет, но страница не пустая: идём по курсору, конец покажет пустая страница.
    expect(page2.nextCursor).toBe("a2");

    const u1 = new URL(calls[0].url);
    expect(u1.pathname).toBe("/v1.0/100/replies");
    expect(u1.searchParams.get("limit")).toBe("2");
    expect(u1.searchParams.get("fields")).toContain("is_reply_owned_by_me");
    expect(new URL(calls[1].url).searchParams.get("after")).toBe("a1");
  });

  it("без next листает до пустой страницы и не зацикливается на том же курсоре", async () => {
    const { fetchImpl } = mockFetch(
      json({ data: [], paging: { cursors: { after: "a9" } } }),
      json({ data: [reply("9")], paging: { cursors: { after: "a1" } } })
    );
    const empty = await listReplies({ mediaId: "100", accessToken: TOKEN, after: "a1", fetchImpl, ...common });
    expect(empty.nextCursor).toBeNull();
    const stuck = await listReplies({ mediaId: "100", accessToken: TOKEN, after: "a1", fetchImpl, ...common });
    expect(stuck.nextCursor).toBeNull();
  });

  it("пустой список", async () => {
    const { fetchImpl } = mockFetch(json({ data: [] }));
    const page = await listConversation({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common });
    expect(page.replies).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it("беседа идёт на /conversation и принимает replied_to строкой", async () => {
    const { fetchImpl, calls } = mockFetch(json({ data: [reply("5", { replied_to: "4", root_post: "100" })] }));
    const page = await listConversation({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common });
    expect(new URL(calls[0].url).pathname).toBe("/v1.0/100/conversation");
    expect(page.replies[0]).toMatchObject({ replyToId: "4", rootPostId: "100" });
  });

  it("ответ не по схеме → invalid_response", async () => {
    const { fetchImpl } = mockFetch(json({ data: [{ text: "без id" }] }));
    const err = await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common }).catch((e) => e);
    expect(err).toBeInstanceOf(ThreadsApiError);
    expect(err.kind).toBe("invalid_response");
    expect(err.retryable).toBe(false);
  });

  it("просроченный ключ → auth, без повтора", async () => {
    const { fetchImpl, impl } = mockFetch(graphError(190, "Error validating access token: Session has expired"));
    const err = await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common }).catch((e) => e);
    expect(err).toMatchObject({ kind: "auth", code: 190, status: 400, retryable: false });
    expect(impl).toHaveBeenCalledTimes(1);
  });

  it("нет права → permission", async () => {
    const { fetchImpl } = mockFetch(graphError(10, "Application does not have permission for this action", 403));
    const err = await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common }).catch((e) => e);
    expect(err).toMatchObject({ kind: "permission", code: 10, retryable: false });
  });

  it("лимит запросов → rate_limit, сам не повторяет", async () => {
    const { fetchImpl, impl } = mockFetch(graphError(4, "Application request limit reached"));
    const err = await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common }).catch((e) => e);
    expect(err).toMatchObject({ kind: "rate_limit", code: 4, retryable: true });
    expect(impl).toHaveBeenCalledTimes(1);
  });

  it("временный сбой повторяется и потом проходит", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const { fetchImpl, impl } = mockFetch(
      graphError(2, "Service temporarily unavailable", 503),
      new TypeError("fetch failed"),
      json({ data: [reply("1")] })
    );
    const page = await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, baseUrl: BASE, sleep });
    expect(page.replies).toHaveLength(1);
    expect(impl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
  });

  it("таймаут чтения повторяется, после исчерпания — ошибка timeout", async () => {
    const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const { fetchImpl, impl } = mockFetch(timeout(), timeout());
    const err = await listReplies({
      mediaId: "100",
      accessToken: TOKEN,
      fetchImpl,
      baseUrl: BASE,
      sleep: noSleep,
      retryDelaysMs: [10],
    }).catch((e) => e);
    expect(err).toMatchObject({ kind: "timeout", status: 0 });
    expect(impl).toHaveBeenCalledTimes(2);
  });

  it("каждая попытка получает свой сигнал таймаута", async () => {
    const { fetchImpl, calls } = mockFetch(json({ data: [] }));
    await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common, timeoutMs: 1234 });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("getReply", () => {
  it("возвращает автора, текст, время, признак нашего ответа и reply_to", async () => {
    const { fetchImpl, calls } = mockFetch(json(reply("7", { is_reply_owned_by_me: true, replied_to: { id: "6" } })));
    const r = await getReply({ replyId: "7", accessToken: TOKEN, fetchImpl, ...common });
    expect(r).toMatchObject({
      id: "7",
      username: "client_user",
      text: "Комментарий 7",
      timestamp: "2026-12-17T08:00:00+0000",
      isOwnedByMe: true,
      replyToId: "6",
    });
    expect(new URL(calls[0].url).pathname).toBe("/v1.0/7");
  });
});

describe("replyToThread", () => {
  const base = { replyToId: "200", text: "Здравствуйте! Ответили вам в директ.", accessToken: TOKEN, userId: "999", ...common };

  it("создаёт контейнер, ждёт FINISHED и публикует", async () => {
    const { fetchImpl, calls } = mockFetch(
      json({ id: "c1" }),
      json({ status: "IN_PROGRESS", id: "c1" }),
      json({ status: "FINISHED", id: "c1" }),
      json({ id: "r1" })
    );
    const res = await replyToThread({ ...base, fetchImpl, statusPollDelaysMs: [0, 5] });
    expect(res).toEqual({ id: "r1" });

    expect(new URL(calls[0].url).pathname).toBe("/v1.0/999/threads");
    const form = new URLSearchParams(String(calls[0].init.body));
    expect(form.get("reply_to_id")).toBe("200");
    expect(form.get("media_type")).toBe("TEXT");
    expect(form.get("text")).toBe(base.text);
    expect(new URL(calls[3].url).pathname).toBe("/v1.0/999/threads_publish");
    expect(new URLSearchParams(String(calls[3].init.body)).get("creation_id")).toBe("c1");
  });

  it("публикацию не повторяет при сбое и помечает исход неизвестным", async () => {
    const { fetchImpl, impl } = mockFetch(
      json({ id: "c1" }),
      json({ status: "FINISHED" }),
      graphError(2, "Service temporarily unavailable", 503)
    );
    const err = await replyToThread({ ...base, fetchImpl, statusPollDelaysMs: [0] }).catch((e) => e);
    expect(err).toBeInstanceOf(ThreadsApiError);
    expect(err).toMatchObject({ outcomeUnknown: true, retryable: false });
    expect(impl).toHaveBeenCalledTimes(3);
  });

  it("таймаут публикации тоже без повтора", async () => {
    const { fetchImpl, impl } = mockFetch(
      json({ id: "c1" }),
      json({ status: "FINISHED" }),
      new DOMException("timeout", "TimeoutError")
    );
    const err = await replyToThread({ ...base, fetchImpl, statusPollDelaysMs: [0] }).catch((e) => e);
    expect(err).toMatchObject({ kind: "timeout", outcomeUnknown: true, retryable: false });
    expect(impl).toHaveBeenCalledTimes(3);
  });

  it("успех без id и 5xx с чужим кодом при публикации → исход неизвестен", async () => {
    for (const publish of [json({ unexpected: true }), graphError(100, "Server error", 500)]) {
      const { fetchImpl, impl } = mockFetch(json({ id: "c1" }), json({ status: "FINISHED" }), publish);
      const err = await replyToThread({ ...base, fetchImpl, statusPollDelaysMs: [0] }).catch((e) => e);
      expect(err).toMatchObject({ outcomeUnknown: true, retryable: false });
      expect(impl).toHaveBeenCalledTimes(3);
    }
  });

  it("контейнер в ERROR → ошибка, публикации нет", async () => {
    const { fetchImpl, impl } = mockFetch(json({ id: "c1" }), json({ status: "ERROR", error_message: "UNKNOWN" }));
    const err = await replyToThread({ ...base, fetchImpl, statusPollDelaysMs: [0] }).catch((e) => e);
    expect(err).toMatchObject({ kind: "permanent" });
    expect(impl).toHaveBeenCalledTimes(2);
  });

  it("текст длиннее предела → понятная ошибка до любого запроса", async () => {
    const { fetchImpl, impl } = mockFetch();
    const long = "а".repeat(THREADS_REPLY_TEXT_MAX + 1);
    const err = await replyToThread({ ...base, text: long, fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(ThreadsReplyTextError);
    expect(err.message).toContain(`${THREADS_REPLY_TEXT_MAX + 1} из ${THREADS_REPLY_TEXT_MAX}`);
    expect(impl).not.toHaveBeenCalled();
  });

  it("ровно 500 знаков проходит, эмодзи считаются по байтам UTF-8", async () => {
    expect(threadsTextLength("а".repeat(500))).toBe(500);
    expect(threadsTextLength("👍")).toBe(4);
    const almost = "а".repeat(497) + "👍"; // 497 + 4 = 501
    const err = await replyToThread({ ...base, text: almost, fetchImpl: mockFetch().fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(ThreadsReplyTextError);
  });

  it("пустой текст → ошибка", async () => {
    const err = await replyToThread({ ...base, text: "   ", fetchImpl: mockFetch().fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(ThreadsReplyTextError);
  });
});

describe("setReplyHidden", () => {
  it("скрывает ответ", async () => {
    const { fetchImpl, calls } = mockFetch(json({ success: true }));
    await expect(setReplyHidden({ replyId: "300", hidden: true, accessToken: TOKEN, fetchImpl, ...common })).resolves.toEqual({
      success: true,
    });
    expect(new URL(calls[0].url).pathname).toBe("/v1.0/300/manage_reply");
    expect(new URLSearchParams(String(calls[0].init.body)).get("hide")).toBe("true");
  });

  it("показывает ответ", async () => {
    const { fetchImpl, calls } = mockFetch(json({ success: true }));
    await setReplyHidden({ replyId: "300", hidden: false, accessToken: TOKEN, fetchImpl, ...common });
    expect(new URLSearchParams(String(calls[0].init.body)).get("hide")).toBe("false");
  });
});

describe("ключ не утекает", () => {
  it("ни в текст ошибки, ни в лог", async () => {
    const secret = "test-token-SECRET/+=";
    const logs: string[] = [];
    const logger: ThreadsLogger = { warn: (m, meta) => logs.push(m + JSON.stringify(meta ?? {})) };
    const { fetchImpl } = mockFetch(
      // Meta иногда повторяет запрос в тексте ошибки — подставим туда ключ.
      graphError(2, `temporary failure for access_token=${encodeURIComponent(secret)}`, 500),
      new TypeError(`connect failed ${secret}`),
      graphError(190, `Invalid OAuth access token ${secret}`)
    );
    const err = await listReplies({
      mediaId: "100",
      accessToken: secret,
      fetchImpl,
      baseUrl: BASE,
      sleep: noSleep,
      logger,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ThreadsApiError);
    expect(err.kind).toBe("auth");
    for (const text of [err.message, String(err), JSON.stringify(err), err.stack ?? "", ...logs]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(encodeURIComponent(secret));
    }
    expect(logs.length).toBe(2);
  });

  it("ошибка схемы не содержит ключа", async () => {
    const { fetchImpl } = mockFetch(json({ data: "не массив" }));
    const err = await listReplies({ mediaId: "100", accessToken: TOKEN, fetchImpl, ...common }).catch((e) => e);
    expect(err.message).not.toContain(TOKEN);
  });
});
