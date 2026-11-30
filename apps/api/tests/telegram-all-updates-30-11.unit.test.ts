import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 30.11.2026 (владелец: «принимать всё, что есть»): бот просит у Telegram все полезные типы событий, а диспетчер
 * спокойно пропускает те, что не разбирает. Здесь: состав списка, тело getUpdates/setWebhook, пропуск пассивных типов.
 */

const calls: { method: string; body: Record<string, unknown> | undefined }[] = [];
process.env.TELEGRAM_BOT_TOKEN = "123456:synthetic-test-token";
delete process.env.TELEGRAM_API_BASE_URL;
vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string }) => {
  const method = String(url).split("/").pop() ?? "";
  calls.push({ method, body: init?.body ? JSON.parse(init.body) : undefined });
  return { json: async () => ({ ok: true, result: method === "getUpdates" ? [] : true }) } as unknown as Response;
}));
vi.resetModules();
const api = await import("../src/telegram/api.js");
const passive = await import("../src/telegram/passiveUpdates.js");
const bot = await import("../src/telegram/bot.js");
afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.TELEGRAM_BOT_TOKEN;
});

const WANTED = [
  "message", "edited_message", "channel_post", "edited_channel_post", "callback_query", "poll", "poll_answer",
  "my_chat_member", "chat_member", "chat_join_request", "message_reaction", "message_reaction_count", "chat_boost", "removed_chat_boost",
];
const NOT_WANTED = ["inline_query", "chosen_inline_result", "shipping_query", "pre_checkout_query", "business_connection", "business_message", "edited_business_message", "deleted_business_messages"];
const PASSIVE = ["channel_post", "edited_channel_post", "poll", "poll_answer", "message_reaction_count", "chat_boost", "removed_chat_boost"];

beforeEach(() => passive.resetPassiveTelegramUpdateCounts());

describe("список allowed_updates", () => {
  it("содержит ровно нужные типы и не просит лишнего", () => {
    expect([...api.TELEGRAM_ALLOWED_UPDATES].sort()).toEqual([...WANTED].sort());
    for (const type of NOT_WANTED) expect(api.TELEGRAM_ALLOWED_UPDATES as readonly string[]).not.toContain(type);
  });

  it("getUpdates и setWebhook отдают тот же список в запросе", async () => {
    calls.length = 0;
    await api.getUpdates(1);
    await api.setWebhook("https://example.test/hook", "secret-token-for-test");
    expect(calls.find((c) => c.method === "getUpdates")?.body?.allowed_updates).toEqual([...api.TELEGRAM_ALLOWED_UPDATES]);
    expect(calls.find((c) => c.method === "setWebhook")?.body?.allowed_updates).toEqual([...api.TELEGRAM_ALLOWED_UPDATES]);
  });
});

describe("пассивные типы", () => {
  it.each(PASSIVE)("%s: диспетчер пропускает без ошибки и без сети", async (type) => {
    calls.length = 0;
    const update = { update_id: 900_000 + PASSIVE.indexOf(type), [type]: { chat: { id: -1001234567890, type: "channel" }, text: "привет", message_id: 5 } };
    await expect(bot.handleTelegramUpdate(update as never)).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(passive.passiveTelegramUpdateCounts()).toEqual({ [type]: 1 });
  });

  it("channel_post не имеет чата очереди: не превращается в сообщение группы", () => {
    expect(api.telegramUpdateChatId({ update_id: 1, channel_post: { chat: { id: -100123 } } } as never)).toBeUndefined();
  });

  it("неизвестный будущий тип пропускается и считается как есть", () => {
    expect(passive.skipPassiveTelegramUpdate({ update_id: 2, some_future_type: { a: 1 } } as never)).toBe(true);
    expect(passive.skipPassiveTelegramUpdate({ update_id: 3 } as never)).toBe(true);
    expect(passive.passiveTelegramUpdateCounts()).toEqual({ some_future_type: 1, unknown: 1 });
  });

  it("разбираемые типы не пассивные", () => {
    for (const key of ["message", "edited_message", "callback_query", "chat_member", "my_chat_member", "chat_join_request", "message_reaction"]) {
      expect(passive.skipPassiveTelegramUpdate({ update_id: 4, [key]: {} } as never)).toBe(false);
    }
    expect(passive.passiveTelegramUpdateCounts()).toEqual({});
  });

  it("мусор вместо апдейта не бросает исключение", () => {
    expect(passive.skipPassiveTelegramUpdate(null)).toBe(true);
    expect(passive.skipPassiveTelegramUpdate(undefined)).toBe(true);
  });
});
