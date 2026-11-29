import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЛИЧКА ШАБНАМ, ДВЕ ЖИВЫЕ НАХОДКИ ВЛАДЕЛЬЦА (29.11.2026):
 *  A) send_academy_link прислал карточку прямо в личку, а модель второй репликой дописала «Ссылка отправлена
 *     вам в личные сообщения!» — неверно и лишне. Ход, где инструмент сам доставил сообщение сюда, второй
 *     реплики не даёт; в историю — пометка, чтобы следующий ход знал, что карточка ушла.
 *  C) «удали не надо» — отмена: ответ кодом «Хорошо, не удаляю.», модель не зовётся, ничего не удаляется.
 * Модель подменена (runAssistantDetailed), Telegram — тоже: живым людям ничего не уходит.
 */
const { sendMessage, sendHtmlMessage, runner, claimCap } = vi.hoisted(() => ({
  sendMessage: vi.fn(async (_chatId: string, _text: string, _reply?: number) => ({})),
  sendHtmlMessage: vi.fn(async (_chatId: string, _text: string, _reply?: number, _buttons?: unknown) => ({})),
  runner: vi.fn(),
  claimCap: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendMessage,
  sendHtmlMessage,
  sendChatAction: vi.fn(async () => {}),
  setMessageReaction: vi.fn(async () => "sent"),
  getBotUsername: async () => "rh_test_bot",
}));
vi.mock("../src/telegram/assistantVoice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/assistantVoice.js")>()),
  sendAssistantVoiceReply: vi.fn(async () => false),
}));
vi.mock("../src/ai/assistant.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant.js")>()),
  isAiAssistantEnabled: async () => true,
  runAssistantDetailed: runner,
}));
vi.mock("../src/lib/agentAiActionCap.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/agentAiActionCap.js")>()),
  claimAgentAiAction: claimCap,
}));

delete process.env.TELEGRAM_BOT_TOKEN;

const { prisma } = await import("../src/db.js");
const { handleAssistantPrivate } = await import("../src/telegram/assistantBot.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const runId = String(Date.now()).slice(-7);
const CHAT = 810_000_000 + Number(runId);
let agent = "";
let nextId = 7000;
const sentTexts = () => [...sendMessage.mock.calls, ...sendHtmlMessage.mock.calls].map((c) => String(c[1]));
const message = (text: string) => ({
  message_id: nextId++,
  date: Math.floor(Date.now() / 1000),
  chat: { id: CHAT, type: "private" as const },
  from: { id: CHAT, is_bot: false, first_name: "Тест" },
  text,
});
const DUPLICATE = "Ссылка на Академию Royal Home отправлена вам в личные сообщения! Там доступны оба курса.";
const delivered = { ok: true, done: true, sent: "ссылка на Академию", to: "этот личный чат", deliveredHere: true, replyNotNeeded: true };

/** Ход модели: инструмент вернул result, затем модель написала reply. */
function turnWith(tool: string, result: unknown, reply: string) {
  return async (_messages: unknown, _actor: unknown, options: { onToolResult?: (n: string, r: unknown, a?: unknown) => void }) => {
    options.onToolResult?.(tool, result, {});
    return { ok: true, reply };
  };
}

async function storedHistory(): Promise<{ role: string; content: string }[]> {
  const row = await prisma.telegramDialogState.findUnique({ where: { chatId: String(CHAT) } });
  return ((row?.payload as { messages?: { role: string; content: string }[] } | null)?.messages) ?? [];
}

beforeAll(async () => {
  agent = await createTestAgent(`Агент лички ${runId}`);
});
afterAll(async () => {
  await prisma.processedMessage.deleteMany({ where: { messageId: { startsWith: `tg:${CHAT}:` } } });
  await prisma.telegramDialogState.deleteMany({ where: { chatId: String(CHAT) } });
  await deleteAgentsWithTraces([agent]);
  await prisma.$disconnect();
});
beforeEach(() => {
  sendMessage.mockClear();
  sendHtmlMessage.mockClear();
  runner.mockReset();
});

describe("A: карточка Академии ушла в этот же чат — второй реплики нет", () => {
  it("«отправлена вам в личные сообщения» не уходит; в историю — пометка, что карточка здесь", async () => {
    runner.mockImplementation(turnWith("send_academy_link", delivered, DUPLICATE));
    await handleAssistantPrivate(message("пришли уроки") as never, { id: agent, fullName: "Тест" });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sentTexts()).toEqual([]);
    const history = await storedHistory();
    expect(history.at(-1)).toMatchObject({ role: "assistant", content: expect.stringContaining("Отправила сюда же") });
  });

  it("таджикский ход — так же тихо", async () => {
    runner.mockImplementation(turnWith("send_academy_link", delivered, "Пайванди Академияро ба паёмҳои шахсиатон фиристодам!"));
    await handleAssistantPrivate(message("дарсҳоро фиристед") as never, { id: agent, fullName: "Тест" });
    expect(sentTexts()).toEqual([]);
  });

  it("ссылка ушла НЕ сюда (из CRM в личку) — короткая фраза модели остаётся", async () => {
    const toDm = { ok: true, done: true, sent: "ссылка на Академию", to: "личка", deliveredHere: false };
    runner.mockImplementation(turnWith("send_academy_link", toDm, "Отправила вам в личные."));
    await handleAssistantPrivate(message("скинь ссылку на уроки") as never, { id: agent, fullName: "Тест" });
    expect(sentTexts()).toContain("Отправила вам в личные.");
  });

  it("инструмент отказал (уже отправлена минуту назад) — объяснение модели уходит", async () => {
    runner.mockImplementation(turnWith("send_academy_link", { error: "Ссылка уже отправлена" }, "Ссылку я уже прислала выше."));
    await handleAssistantPrivate(message("ещё раз пришли уроки") as never, { id: agent, fullName: "Тест" });
    expect(sentTexts()).toContain("Ссылку я уже прислала выше.");
  });

  it("ревью #556: содержательная часть ответа остаётся, пересказ отправки — нет", async () => {
    runner.mockImplementation(turnWith("send_academy_link", delivered,
      "Ссылка на Академию отправлена вам в личные сообщения! Чтобы сменить пароль, откройте Профиль и нажмите «Сменить пароль»."));
    await handleAssistantPrivate(message("пришли уроки и скажи, как сменить пароль") as never, { id: agent, fullName: "Тест" });
    expect(sentTexts()).toEqual(["Чтобы сменить пароль, откройте Профиль и нажмите «Сменить пароль»."]);
  });

  it("в том же ходе был и другой инструмент — ответ модели не глушится", async () => {
    runner.mockImplementation(async (_m: unknown, _a: unknown, options: { onToolResult?: (n: string, r: unknown) => void }) => {
      options.onToolResult?.("send_academy_link", delivered);
      options.onToolResult?.("get_my_day", { items: [] });
      return { ok: true, reply: "Сегодня встреч нет." };
    });
    await handleAssistantPrivate(message("пришли уроки и что у меня сегодня") as never, { id: agent, fullName: "Тест" });
    expect(sentTexts()).toContain("Сегодня встреч нет.");
  });
});

describe("C: «удали не надо» — отмена, а не удаление", () => {
  it.each([
    ["удали не надо", "Хорошо, не удаляю."],
    ["не удаляй", "Хорошо, не удаляю."],
    ["нест накунед", "Хуб, нест намекунам."],
    ["ҳоҷат нест, нест накун", "Хуб, нест намекунам."],
  ])("«%s» → «%s», модель не зовётся", async (text, answer) => {
    await handleAssistantPrivate(message(text) as never, { id: agent, fullName: "Тест" });
    expect(runner).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([answer]);
    expect((await storedHistory()).slice(-2)).toEqual([{ role: "user", content: text }, { role: "assistant", content: answer }]);
  });

  it.each(["удали сообщения не надо", "сообщения удалять не надо"])(
    "«%s» не стирает переписку (раньше — стирало как «удали присланное»); с предметом — ход модели", async (text) => {
      runner.mockResolvedValue({ ok: true, reply: "Хорошо, не удаляю." });
      await handleAssistantPrivate(message(text) as never, { id: agent, fullName: "Тест" });
      expect(runner).toHaveBeenCalledTimes(1);
      expect(sentTexts().some((t) => /Удалила|Удалять нечего/u.test(t))).toBe(false);
    });

  it.each(["не удаляй клиента, а перенеси показ на завтра", "не удаляй, сними с продажи", "не удаляй его, поставь задачу на завтра"])(
    "ревью #556: «%s» — вторая просьба не теряется, это ход модели", async (text) => {
      runner.mockResolvedValue({ ok: true, reply: "Хорошо, не удаляю. Сделала." });
      await handleAssistantPrivate(message(text) as never, { id: agent, fullName: "Тест" });
      expect(runner).toHaveBeenCalledTimes(1);
    });

  it("«Не, удали его» — это «нет, удали»: ход модели, не ответ «не удаляю»", async () => {
    runner.mockResolvedValue({ ok: true, reply: "Какого клиента удалить?" });
    await handleAssistantPrivate(message("Не, удали его") as never, { id: agent, fullName: "Тест" });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sentTexts()).not.toContain("Хорошо, не удаляю.");
  });

  it("ревью #556 (второе): висящую карточку удаления не трогаем — у неё своя «Отмена», ответ без обещаний", async () => {
    const card = await prisma.assistantAction.create({ data: {
      agentId: agent, channel: "telegram", tool: "delete_client", args: { clientId: "00000000-0000-4000-8000-000000000001" },
      argsHash: `t-${runId}`, preview: {}, snapshotBefore: {}, expiresAt: new Date(Date.now() + 10 * 60_000),
    } });
    try {
      await handleAssistantPrivate(message("удали не надо") as never, { id: agent, fullName: "Тест" });
      expect(sentTexts()).toEqual(["Хорошо, не удаляю."]);
      expect((await prisma.assistantAction.findUniqueOrThrow({ where: { id: card.id } })).status).toBe("PENDING");
    } finally {
      await prisma.assistantAction.deleteMany({ where: { id: card.id } });
    }
  });

  it.each(["не нужно удали его", "удали это не нужно"])("сомнительное «%s» — ход модели, не готовый ответ", async (text) => {
    runner.mockResolvedValue({ ok: true, reply: "Уточните, удалить или нет?" });
    await handleAssistantPrivate(message(text) as never, { id: agent, fullName: "Тест" });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(sentTexts()).not.toContain("Хорошо, не удаляю.");
  });
});
