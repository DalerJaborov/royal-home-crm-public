import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ЯДРО ПОМОЩНИЦЫ (ai/assistant.ts), 29.11.2026:
 *  C) ход «удали не надо» / «отмена» / «нест накун»: удаляющие инструменты модели не объявляются, в промпте —
 *     «ничего не удаляй, коротко подтверди», а выдуманный вызов delete_* отказывает до исполнения
 *     (запрет боту = промпт + код);
 *  A) инструмент сам доставил карточку в этот чат (replyNotNeeded): пустой текст модели после него — не отказ
 *     «Не нашла, что ответить», а законное «добавить нечего».
 * Сеть к Google не идёт (geminiClient подменён), Telegram подменён.
 */
const { callGeminiTools, sendPhotoFromDisk, sendMessage } = vi.hoisted(() => ({
  callGeminiTools: vi.fn(),
  sendPhotoFromDisk: vi.fn(async (..._args: unknown[]) => ({ message_id: 4 })),
  sendMessage: vi.fn(async (..._args: unknown[]) => ({ message_id: 3 })),
}));
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  resolveGeminiKey: vi.fn(),
  callGemini: vi.fn(),
  callGeminiTools,
  callGeminiGrounded: vi.fn(),
}));
vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: async () => ({
    keys: ["fake-gemini-key"], model: "gemini-test", fallbackModels: [], transcribeModels: [], imageModel: "unused", liteModel: "", explicitCaching: false,
  }),
}));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendPhotoFromDisk,
  sendMessage,
}));

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";

const { prisma } = await import("../src/db.js");
const { runAssistantDetailed, runAuditedTool } = await import("../src/ai/assistant.js");
const { resetAssistantRuntimeCache } = await import("../src/ai/assistant/runtime.js");
const { loadAgentAccess } = await import("../src/auth/middleware.js");
const { actorFromAccess } = await import("../src/ai/assistant/actor.js");
const { listAssistantToolPlugins } = await import("../src/ai/assistant/tools/index.js");
const { isDestructiveAssistantTool, DELETION_REFUSED_INSTRUCTION } = await import("../src/ai/assistant/deletionRefusal.js");
const { resetAcademyLinkLimits } = await import("../src/ai/assistant/tools/lessonTools.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");

const runId = String(Date.now()).slice(-8);
const CHAT = `93${runId}`;
let directorId = "";

async function directorActor() {
  const access = await loadAgentAccess(directorId);
  if (!access) throw new Error("нет доступа");
  const actor = actorFromAccess(directorId, access, "telegram-private");
  actor.telegramChatId = CHAT;
  return actor;
}

const answer = (text: string) => ({ text, calls: [], modelParts: [{ text }], tokens: 3 });
const callTurn = (name: string, args: Record<string, unknown> = {}) => {
  const call = { name, args };
  return { text: "", calls: [call], modelParts: [{ functionCall: call }], tokens: 5 };
};
const declared = (i = 0) => (callGeminiTools.mock.calls[i]![0] as { tools: { name: string }[] }).tools.map((t) => t.name);
const systemOf = (i = 0) => (callGeminiTools.mock.calls[i]![0] as { system: string }).system;

beforeAll(async () => {
  directorId = await createTestAgent(`Директор отказа ${runId}`, "DIRECTOR");
  await prisma.agent.update({ where: { id: directorId }, data: { telegramChatId: CHAT } });
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  resetAssistantRuntimeCache();
});
afterAll(async () => {
  await deleteAgentsWithTraces([directorId]);
  await prisma.$disconnect();
});
beforeEach(() => {
  callGeminiTools.mockReset();
  sendPhotoFromDisk.mockClear();
  sendMessage.mockClear();
  resetAcademyLinkLimits();
});

const opts = { channel: "telegram" as const, confirmUi: true };

describe("C: ход отказа от удаления — инструменты удаления закрыты кодом", () => {
  it("обычная просьба: директору удаляющие инструменты объявлены (иначе проверка ниже ничего не доказывает)", async () => {
    callGeminiTools.mockResolvedValue(answer("Какого клиента удалить?"));
    await runAssistantDetailed([{ role: "user", content: "удали клиента" }], await directorActor(), opts);
    expect(declared().filter(isDestructiveAssistantTool).length).toBeGreaterThan(0);
    expect(systemOf()).not.toContain(DELETION_REFUSED_INSTRUCTION.trim());
  });

  it.each(["удали не надо", "не удаляй", "нест накун", "нест кардан лозим нест", "udali ne nado"])(
    "«%s»: ни одного удаляющего инструмента, в промпте — «ничего не удаляй»", async (text) => {
      callGeminiTools.mockResolvedValue(answer("Хорошо, не удаляю."));
      const out = await runAssistantDetailed([{ role: "user", content: text }], await directorActor(), opts);
      expect(out).toMatchObject({ ok: true, reply: "Хорошо, не удаляю." });
      expect(declared().filter(isDestructiveAssistantTool)).toEqual([]);
      expect(systemOf()).toContain("Ничего не удаляй");
    });

  it("ревью #556: голое «отменить» в ответ на «перенести или отменить показ?» — НЕ отказ, отмена показа объявлена", async () => {
    callGeminiTools.mockResolvedValue(answer("Отменила показ."));
    await runAssistantDetailed([
      { role: "user", content: "что с показом завтра" }, { role: "assistant", content: "Перенести или отменить показ?" }, { role: "user", content: "отменить" },
    ], await directorActor(), opts);
    expect(declared()).toContain("cancel_showing");
    expect(declared().filter(isDestructiveAssistantTool).length).toBeGreaterThan(0);
    expect(systemOf()).not.toContain("Ничего не удаляй");
  });

  it("голое «отмена» после «Удалить клиента?» — отказ: удаляющие закрыты, отмена показа остаётся", async () => {
    callGeminiTools.mockResolvedValue(answer("Хорошо, не удаляю."));
    await runAssistantDetailed([
      { role: "user", content: "удали клиента Ахмад" }, { role: "assistant", content: "Удалить клиента Ахмад? Нажмите «Подтвердить»." }, { role: "user", content: "отмена" },
    ], await directorActor(), opts);
    expect(declared().filter(isDestructiveAssistantTool)).toEqual([]);
    expect(declared()).toContain("cancel_showing");
    expect(systemOf()).toContain("Ничего не удаляй");
  });

  it("ревью #556 (второе): отказ решается по словам человека (ownRequest), а не по склейке со справкой", async () => {
    callGeminiTools.mockResolvedValue(answer("Хорошо, не удаляю."));
    await runAssistantDetailed([
      { role: "user", content: "удали клиента Ахмад" }, { role: "assistant", content: "Удалить клиента Ахмад?" },
      { role: "user", content: "Справка: открытые вопросы о показах …\nотмена" },
    ], await directorActor(), { ...opts, ownRequest: "отмена" });
    expect(declared().filter(isDestructiveAssistantTool)).toEqual([]);
    // Без ownRequest склейка «справка + отмена» голой отменой не узнаётся — вот зачем слова человека отдельно.
    callGeminiTools.mockClear();
    await runAssistantDetailed([
      { role: "user", content: "удали клиента Ахмад" }, { role: "assistant", content: "Удалить клиента Ахмад?" },
      { role: "user", content: "Справка: открытые вопросы о показах …\nотмена" },
    ], await directorActor(), opts);
    expect(declared().filter(isDestructiveAssistantTool).length).toBeGreaterThan(0);
  });

  it("decide_request объявлен (отклонить можно), а одобрение заявки на удаление в ходе отказа не исполняется", async () => {
    const actor = await directorActor();
    const hooks = { channel: "telegram" as const, confirmUi: true, writeBudget: { left: 5 }, deletionRefused: true };
    expect(await runAuditedTool({ name: "decide_request", args: { type: "client_delete", requestId: "x", decision: "approve" } }, actor, hooks))
      .toMatchObject({ code: "DELETION_REFUSED" });
    expect(await runAuditedTool({ name: "decide_request", args: { type: "client_delete", requestId: "x", decision: "reject", note: "нет" } }, actor, hooks))
      .not.toMatchObject({ code: "DELETION_REFUSED" });
  });

  it("модель всё же назвала delete_client — отказ до исполнения, карточки удаления нет", async () => {
    callGeminiTools
      .mockResolvedValueOnce(callTurn("delete_client", { clientId: "x" }))
      .mockResolvedValueOnce(answer("Хорошо, не удаляю."));
    await runAssistantDetailed([{ role: "user", content: "удали не надо" }], await directorActor(), opts);
    const second = callGeminiTools.mock.calls[1]![0] as { contents: { parts: { functionResponse?: { response?: unknown } }[] }[] };
    const response = JSON.stringify(second.contents.at(-1));
    expect(response).toContain("DELETION_REFUSED");
    expect(await prisma.assistantAction.count({ where: { agentId: directorId, tool: "delete_client" } })).toBe(0);
  });

  it("одна дверь исполнения: runAuditedTool с флагом отказа не исполняет ни один удаляющий плагин", async () => {
    const actor = await directorActor();
    const destructive = listAssistantToolPlugins().map((p) => p.name).filter(isDestructiveAssistantTool);
    expect(destructive.length).toBeGreaterThan(3);
    for (const name of destructive) {
      const result = await runAuditedTool({ name, args: {} }, actor, { channel: "telegram", confirmUi: true, writeBudget: { left: 5 }, deletionRefused: true });
      expect(result).toMatchObject({ code: "DELETION_REFUSED" });
    }
  });

  it("сторож: каждый плагин, который по имени удаляет/отменяет/архивирует, классифицирован как удаляющий", () => {
    const looksDestructive = /(?:^|_)(?:delete|remove|archive|trash|purge|drop)(?:_|$)/u;
    // Глагол где угодно в имени («bulk_delete_x» тоже), кроме чтений: list_expense_archive — список, не действие.
    const readOnlyName = /^(?:list|get|find|search|explain|preview)_/u;
    const missed = listAssistantToolPlugins().map((p) => p.name)
      .filter((n) => looksDestructive.test(n) && !readOnlyName.test(n) && !isDestructiveAssistantTool(n));
    expect(missed).toEqual([]);
  });
});

describe("A: карточка Академии ушла в этот же чат", () => {
  it("результат говорит «уже здесь», пустой текст модели после него — не отказ", async () => {
    callGeminiTools
      .mockResolvedValueOnce(callTurn("send_academy_link", { target: "me" }))
      .mockResolvedValueOnce(answer(""));
    const out = await runAssistantDetailed([{ role: "user", content: "пришли уроки" }], await directorActor(), opts);
    expect(out).toEqual({ ok: true, reply: "" });
    expect(sendPhotoFromDisk).toHaveBeenCalledTimes(1);
    expect(sendPhotoFromDisk.mock.calls[0]![0]).toBe(CHAT);
    const second = callGeminiTools.mock.calls[1]![0] as { contents: unknown[] };
    const response = JSON.stringify(second.contents.at(-1));
    expect(response).toContain("replyNotNeeded");
    expect(response).toContain("этот личный чат");
    expect(response).not.toContain("\"личка\"");
  });

  it("ревью #556: смешанный ход (самодоставка + обычный инструмент) и пустой текст — честный empty_reply", async () => {
    callGeminiTools
      .mockResolvedValueOnce({ text: "", calls: [{ name: "send_academy_link", args: {} }, { name: "list_my_tasks", args: {} }],
        modelParts: [{ functionCall: { name: "send_academy_link", args: {} } }, { functionCall: { name: "list_my_tasks", args: {} } }], tokens: 5 })
      .mockResolvedValueOnce(answer(""));
    const out = await runAssistantDetailed([{ role: "user", content: "пришли уроки и мои задачи" }], await directorActor(), opts);
    expect(out).toMatchObject({ ok: false, code: "empty_reply" });
  });

  it("пустой ответ без такого инструмента — по-прежнему отказ empty_reply", async () => {
    callGeminiTools.mockResolvedValue(answer(""));
    const out = await runAssistantDetailed([{ role: "user", content: "привет" }], await directorActor(), opts);
    expect(out).toMatchObject({ ok: false, code: "empty_reply" });
  });
});
