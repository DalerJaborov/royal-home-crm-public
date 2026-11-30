import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import { randomUUID } from "node:crypto";

/**
 * 30.11.2026, владелец: «по умолчанию без карточки выбора», «Шабнам сама придумывает текст», «озвучка на любую тему».
 * Рубильник freeNarrationAutoVoice включён (по умолчанию): «озвучь» сразу присылает файл последним выбранным голосом,
 * текст в подписи, под файлом одна строка «Другой голос» / «Переписать текст». База настоящая; Telegram, Gemini и
 * ElevenLabs подменены: ни одного платного вызова.
 */
const tg = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => ({ message_id: 1 })),
  sendMessageWithButtons: vi.fn(async () => ({ message_id: 2 })),
  answerCallbackQuery: vi.fn(async () => ({})),
  sendDocumentFile: vi.fn(async () => ({ message_id: 3 })),
  editMessageText: vi.fn(async () => undefined),
  sendChatAction: vi.fn(async () => undefined),
  sendAudioCard: vi.fn(async () => ({ message_id: 7, audio: { file_id: "fid-1" } })),
  editAudioCard: vi.fn(async () => ({ message_id: 5, audio: { file_id: "fid-2" } })),
  deletePrivateMessage: vi.fn(async () => true),
  editMessageReplyMarkup: vi.fn(async () => undefined),
}));
const gen = vi.hoisted(() => ({ ad: [] as Array<Record<string, unknown>>, topic: [] as Array<Record<string, unknown>> }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendMessage: tg.sendMessage, sendMessageWithButtons: tg.sendMessageWithButtons, answerCallbackQuery: tg.answerCallbackQuery,
  sendDocumentFile: tg.sendDocumentFile, editMessageText: tg.editMessageText, sendChatAction: tg.sendChatAction, isTelegramEnabled: () => true,
  sendAudioCard: tg.sendAudioCard, editAudioCard: tg.editAudioCard, deletePrivateMessage: tg.deletePrivateMessage, editMessageReplyMarkup: tg.editMessageReplyMarkup,
}));
vi.mock("../src/lib/narrationGeneration.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/narrationGeneration.js")>();
  // Образцов нет: «Другой голос» открывает прежний список кнопок (быстрее и без файлов).
  return { ...real, readyVoiceSamples: async () => [] };
});
vi.mock("../src/ai/assistant.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/ai/assistant.js")>(), isAiAssistantEnabled: async () => true }));
vi.mock("../src/ai/liveVoiceProvider.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../src/ai/liveVoiceProvider.js")>(), resolveElevenLabsKey: () => "test-key" }));
vi.mock("../src/ai/assistant/adScript.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/ai/assistant/adScript.js")>();
  return {
    ...real,
    generateAdScript: vi.fn(async (input: Record<string, unknown>) => { gen.ad.push(input); return { status: "OK", script: "Рудаки Тауэр в районе Рудаки. Цена от 6500 сомони за метр. Звоните, расскажем подробнее.", lang: "ru" }; }),
    generateTopicScript: vi.fn(async (input: Record<string, unknown>) => {
      gen.topic.push(input);
      return { status: "OK", script: gen.topic.length > 1 ? "Дорогие коллеги, с праздником весны! Пусть в каждом доме будет тепло и достаток." : "Дорогие коллеги, поздравляем вас с Наврузом! Пусть весна принесёт мир, здоровье и радость вашим семьям.", lang: "ru" };
    }),
  };
});

const { waitFor } = await import("./helpers/waitFor.js");
const { prisma } = await import("../src/db.js");
const { handleFreeNarrationMessage, handleFreeNarrationCallback, handleAdTextRequest, parseTopicNarrationRequest, looksLikeTopic } = await import("../src/telegram/assistantFreeNarration.js");

const runId = Date.now().toString(36);
const tail = String(Date.now()).slice(-6);
const voices = [{ id: `aA-${runId}`, name: "Мадина", gender: "female" as const }, { id: `aB-${runId}`, name: "Анна", gender: "female" as const }];
const baseConfig = { modelId: "eleven_v4", voices, defaultVoiceId: voices[1].id, dailyCharLimit: 1_000_000, dailyGenerationLimit: 1000, freeNarrationPerPersonDaily: 50, freeNarrationBudgetPercent: 100 };
let configBefore: unknown = null;
const agentIds: string[] = [];
let chatSeq = 0;

async function makeAgent() {
  const hash = await bcrypt.hash("testpass123", 4);
  const n = agentIds.length;
  const chat = 720_000_000 + Number(tail) * 10 + (chatSeq++);
  const agent = await prisma.agent.create({ data: { fullName: `Авто ${n}`, phone: `+99293${tail.slice(-4)}${String(n).padStart(3, "0")}`, role: "AGENT", passwordHash: hash, telegramChatId: String(chat) } });
  agentIds.push(agent.id);
  return { id: agent.id, chat };
}
const msg = (chat: number, text: string) => ({ message_id: 10, chat: { id: chat, type: "private" }, from: { id: chat }, text }) as any;
const click = (chat: number, data: string) => ({ id: `fa-${runId}-${randomUUID()}`, data, message: { chat: { id: chat, type: "private" }, message_id: 9, caption: "x" }, from: { id: chat } }) as any;
const audioFetch = () => vi.fn(async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg", "request-id": "r1" } }));
type DocCall = [string, unknown, string, string, number, boolean, Array<Array<{ text: string; callback_data: string }>>];
const docs = () => tg.sendDocumentFile.mock.calls as unknown as DocCall[];
const ttsText = (fetcher: ReturnType<typeof audioFetch>, call = 0) => JSON.parse(String((fetcher.mock.calls[call] as unknown as [string, RequestInit])[1].body)).text as string;
const ttsVoice = (fetcher: ReturnType<typeof audioFetch>, call = 0) => String((fetcher.mock.calls[call] as unknown as [string])[0]);

beforeAll(async () => {
  configBefore = (await prisma.settings.findUnique({ where: { id: "singleton" }, select: { propertyNarrationConfig: true } }))?.propertyNarrationConfig ?? {};
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton", propertyNarrationConfig: baseConfig }, update: { propertyNarrationConfig: baseConfig } });
});
beforeEach(() => { vi.clearAllMocks(); gen.ad.length = 0; gen.topic.length = 0; });
afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.freeNarration.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.telegramCallbackSeen.deleteMany({ where: { id: { startsWith: `fa-${runId}` } } });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { propertyNarrationConfig: configBefore as object } });
});

describe("разбор просьб (30.11.2026)", () => {
  it("тема для текста распознаётся, готовый текст и вопросы нет", () => {
    expect(parseTopicNarrationRequest("придумай поздравление с Наврузом и озвучь")).not.toBeNull();
    expect(parseTopicNarrationRequest("Шабнам, напиши объявление для команды про собрание и озвучь")).not.toBeNull();
    expect(parseTopicNarrationRequest("озвучь что-нибудь про весну")).not.toBeNull();
    expect(parseTopicNarrationRequest("мавзӯи Наврӯз матн навис ва овоз кун")).not.toBeNull();
    expect(parseTopicNarrationRequest("придумай поздравление с Наврузом")).toBeNull(); // без просьбы озвучить это обычный разговор
    expect(parseTopicNarrationRequest("почему озвучка не пришла?")).toBeNull();
    expect(looksLikeTopic("про Навруз")).toBe(true);
    expect(looksLikeTopic("Поздравление коллегам с Новым годом")).toBe(true);
    expect(looksLikeTopic("Добро пожаловать в Royal Home, квартира в Сино свободна.")).toBe(false);
  });
});

describe("сразу результат без карточки выбора", () => {
  it("«озвучь: текст» → текст как есть, голос по умолчанию, файл с текстом и двумя кнопками; ElevenLabs ровно один раз", async () => {
    const user = await makeAgent();
    const fetcher = audioFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      expect(await handleFreeNarrationMessage(msg(user.chat, "озвучь: Добро пожаловать в Royal Home"), user)).toBe(true);
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 1);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(ttsText(fetcher)).toContain("Добро пожаловать в Royal Home");
      expect(ttsVoice(fetcher)).toContain(voices[1].id); // голос по умолчанию: Анна
      const [, , filename, caption, , , buttons] = docs()[0]!;
      expect(filename).toMatch(/\.mp3$/u);
      expect(caption).toBe("Добро пожаловать в Royal Home\n\n🎙 Анна");
      expect(buttons).toHaveLength(1);
      expect(buttons[0]!.map((b) => b.text)).toEqual(["🎙 Другой голос", "✏️ Переписать текст"]);
      // Карточки выбора голоса не было: ни одной кнопки fnr:p до результата.
      const shown = (tg.sendMessageWithButtons.mock.calls as unknown as Array<[string, string, Array<Array<{ callback_data?: string }>>]>).flatMap((c) => c[2].flat());
      expect(shown.some((b) => b.callback_data?.startsWith("fnr:p:"))).toBe(false);
      // Строка «Озвучиваю…» убрана, когда файл пришёл.
      await waitFor(() => tg.deletePrivateMessage.mock.calls.length === 1);
      const row = await prisma.freeNarration.findFirst({ where: { agentId: user.id, status: "READY" } });
      expect(row?.voiceId).toBe(voices[1].id);
    } finally { vi.unstubAllGlobals(); }
  });

  it("«Другой голос» открывает выбор, выбранный голос озвучивает тот же текст; следующий раз берётся он же", async () => {
    const user = await makeAgent();
    const fetcher = audioFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      await handleFreeNarrationMessage(msg(user.chat, "озвучь: Собрание в пятницу утром"), user);
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 1);
      const other = docs()[0]![6][0]![0]!.callback_data;
      expect(await handleFreeNarrationCallback(click(user.chat, other))).toBe(true);
      const list = (tg.sendMessageWithButtons.mock.calls.at(-1) as unknown as [string, string, Array<Array<{ text: string; callback_data: string }>>])[2];
      const madina = list.flat().find((b) => b.text.includes("Мадина"))!;
      expect(madina.callback_data).toMatch(/^fnr:p:/u);
      await handleFreeNarrationCallback(click(user.chat, madina.callback_data));
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 2);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(ttsVoice(fetcher, 1)).toContain(voices[0].id);
      expect(docs()[1]![3]).toBe("Собрание в пятницу утром\n\n🎙 Мадина");
      // Запомнен последний выбор: новая озвучка сразу Мадиной.
      await handleFreeNarrationMessage(msg(user.chat, "озвучь: Второе объявление"), user);
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 3);
      expect(ttsVoice(fetcher, 2)).toContain(voices[0].id);
      // Тот же результат повторным нажатием «Прислать файл» не оплачивается второй раз.
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllGlobals(); }
  });

  it("«придумай поздравление с Наврузом и озвучь» → текст написан, озвучка идёт без вопросов; «Переписать текст» даёт другой вариант тем же голосом", async () => {
    const user = await makeAgent();
    const fetcher = audioFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      expect(await handleAdTextRequest(String(user.chat), user.id, "придумай поздравление с Наврузом и озвучь", "ru")).toBe(true);
      expect(gen.topic).toHaveLength(1);
      expect(gen.topic[0]!.request).toBe("придумай поздравление с Наврузом и озвучь");
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 1);
      expect(ttsText(fetcher)).toContain("поздравляем вас с Наврузом");
      expect(docs()[0]![3]).toContain("поздравляем вас с Наврузом");
      expect(tg.sendMessage.mock.calls.some((c) => /О чём|Пришлите/u.test(String((c as unknown as [string, string])[1])))).toBe(false);
      const rewrite = docs()[0]![6][0]![1]!.callback_data;
      expect(rewrite).toMatch(/^fnr:w:/u);
      await handleFreeNarrationCallback(click(user.chat, rewrite));
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 2);
      expect(gen.topic).toHaveLength(2);
      expect(gen.topic[1]).toMatchObject({ variant: 1, avoid: expect.stringContaining("поздравляем вас с Наврузом") });
      expect(docs()[1]![3]).toContain("с праздником весны");
      expect(ttsVoice(fetcher, 1)).toBe(ttsVoice(fetcher, 0));
    } finally { vi.unstubAllGlobals(); }
  });

  it("«озвучь текст» без темы и фактов → короткий вопрос «О чём текст?»; ответ темой пишется Шабнам, а не читается дословно", async () => {
    const user = await makeAgent();
    const fetcher = audioFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      expect(await handleFreeNarrationMessage(msg(user.chat, "озвучь текст"), user)).toBe(true);
      expect(String(tg.sendMessage.mock.calls.at(-1)?.[1])).toBe("О чём текст? Пришлите готовый текст или просто тему, остальное сделаю сама.");
      expect(fetcher).not.toHaveBeenCalled();
      expect(await handleFreeNarrationMessage(msg(user.chat, "про Навруз для команды"), user)).toBe(true);
      expect(gen.topic).toHaveLength(1);
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 1);
      expect(ttsText(fetcher)).not.toContain("про Навруз для команды");
    } finally { vi.unstubAllGlobals(); }
  });

  it("«сделай рекламный текст и озвучь» + факты объекта → текст из фактов и озвучка без черновика и без вопроса", async () => {
    const user = await makeAgent();
    const fetcher = audioFetch();
    vi.stubGlobal("fetch", fetcher);
    try {
      const facts = "Рудаки Тауэр, район Рудаки, цена от 6500 сомони за метр, парковка, детский двор";
      expect(await handleAdTextRequest(String(user.chat), user.id, `сделай рекламный текст и озвучь: ${facts}`, "ru")).toBe(true);
      expect(gen.ad).toHaveLength(1);
      expect(gen.ad[0]!.facts).toBe(facts);
      await waitFor(() => tg.sendDocumentFile.mock.calls.length === 1);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(docs()[0]![3]).toContain("6500 сомони");
      const shown = (tg.sendMessageWithButtons.mock.calls as unknown as Array<[string, string, Array<Array<{ callback_data?: string }>>]>).flatMap((c) => c[2].flat());
      expect(shown.some((b) => b.callback_data?.startsWith("fnr:o:"))).toBe(false); // черновика «Озвучить» нет
    } finally { vi.unstubAllGlobals(); }
  });
});
