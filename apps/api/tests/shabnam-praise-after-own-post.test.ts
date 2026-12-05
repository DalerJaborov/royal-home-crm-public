import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as gemini from "../src/ai/geminiClient.js";
import { considerLiveChime, looksLikePraise, previousIsHers, recentGroupWindow, resetLiveStreaksForTests } from "../src/telegram/assistantGroupLive.js";
import { captureOwnGroupMessage, cleanupAssistantTelegramContext, noteOwnVoiceTranscript } from "../src/telegram/assistantGroupContext.js";
import { noteSentResult, setSentGroupMessageListener } from "../src/telegram/sentMessageLog.js";
import { readFileSync } from "node:fs";
import { addressedToBot } from "../src/telegram/assistantBot.js";
import { humanizeAssistantText, moveTrailingEmoji } from "../src/telegram/assistantHumanText.js";
import type { TelegramIncomingMessage } from "../src/telegram/api.js";

// Разбор 29.11.2026, группа Royal Home: её карусель (14 фото альбомами, подписи на первых) ушла в группу, через минуту
// агент написал «Ахир хисоб карди. Молодец.», она промолчала. Таджикские фразы теста — показать носителю (?). Причины: её сообщений не было в памяти группы, и
// «Молодец» без ответа-цитаты живая беседа не связывала с ней.

vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: vi.fn(),
}));

const unique = randomInt(100_000, 900_000);
const chatId = String(-960_000_000 - unique);
const now = new Date("2026-11-29T14:50:00Z"); // 19:50 Душанбе
const botId = "7000123456";
let agentId = "";
let settingsBefore: Record<string, boolean> | null = null;
const callGemini = vi.mocked(gemini.callGemini);
const tokenBefore = process.env.TELEGRAM_BOT_TOKEN;

beforeAll(async () => {
  process.env.TELEGRAM_BOT_TOKEN = `${botId}:test-token`;
  agentId = (await prisma.agent.create({ data: { fullName: "Агент тест", phone: `+992960${unique}` } })).id;
  settingsBefore = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamGroupLiveEnabled: true, shabnamGroupLiveShadowEnabled: true, shabnamGroupUnaddressedEnabled: true, shabnamGroupMentionReplyEnabled: true } });
});

beforeEach(async () => {
  resetLiveStreaksForTests();
  callGemini.mockReset();
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupLiveEnabled: true, shabnamGroupLiveShadowEnabled: false, shabnamGroupUnaddressedEnabled: true, shabnamGroupMentionReplyEnabled: true } });
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date(0) } });
});

afterAll(async () => {
  process.env.TELEGRAM_BOT_TOKEN = tokenBefore;
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  if (settingsBefore) await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

const album = (id: number, caption?: string) => ({ message_id: id, date: Math.floor(now.getTime() / 1000) - 60, chat: { id: Number(chatId), type: "supergroup" }, photo: [{ file_id: `p${id}` }], ...(caption ? { caption } : {}) });

describe("её сообщения в группе — в её памяти", () => {
  it("альбом: каждое фото записано как её сообщение, в беседе подписано «Шабнам (ты)»", async () => {
    expect(await captureOwnGroupMessage(chatId, album(1137, "Рынок за неделю: двушки в Сино"), now)).toBe(true);
    for (let id = 1138; id <= 1143; id++) await captureOwnGroupMessage(chatId, album(id), now);
    const rows = await prisma.assistantTelegramContext.count({ where: { groupChatId: chatId, authorTelegramId: botId } });
    expect(rows).toBe(7);
    const window = await recentGroupWindow(chatId, undefined, now);
    expect(window.some((line) => line.startsWith("Шабнам (ты): Рынок за неделю"))).toBe(true);
  });
  it("чужая группа без памяти — не пишется", async () => {
    expect(await captureOwnGroupMessage("-100999", album(5), now)).toBe(false);
  });
});

describe("«Ахир хисоб карди. Молодец.» после её поста — живой ответ", () => {
  it("похвала узнаётся (рус./тадж.), «Алло» и длинный текст — нет", () => {
    expect(looksLikePraise("Ахир хисоб карди. Молодец.")).toBe(true);
    expect(looksLikePraise("Офарин!")).toBe(true);
    expect(looksLikePraise("Рахмат")).toBe(true);
    expect(looksLikePraise("Ало, кто на связи?")).toBe(false);
  });

  it("сразу после её сообщения она отвечает (заметка «похвала тебе» в запросе), реплика уходит", async () => {
    await captureOwnGroupMessage(chatId, album(1144, "Нархи бозор"), now);
    await prisma.assistantTelegramContext.create({ data: { groupChatId: chatId, messageId: 1151, occurredAt: now, sourceVersion: now, sourceUpdateId: BigInt(1151), expiresAt: new Date(now.getTime() + 86_400_000), text: "Ахир хисоб карди. Молодец.", authorAgentId: agentId, propertyRefs: [] } });
    callGemini.mockResolvedValue({ join: true, reply: "Ташаккур, кӯшиш кардам" });
    const sent: string[] = [];
    const out = await considerLiveChime({ chatId, messageId: 1151, text: "Ахир хисоб карди. Молодец.", fromTelegramId: 788_889_632, isBot: false, isForwarded: false, senderIsChat: false }, async (r) => { sent.push(r); return true; }, now);
    expect(out.kind).toBe("send");
    expect(sent).toEqual(["Ташаккур, кӯшиш кардам"]);
    const call = callGemini.mock.calls[0]![0] as { user: string };
    expect(call.user).toContain("похвала или благодарность ТЕБЕ");
    expect(call.user).toContain("Шабнам (ты)");
  });

  it("та же фраза не после её сообщения — обычное живое решение без заметки", async () => {
    await prisma.assistantTelegramContext.create({ data: { groupChatId: chatId, messageId: 2000, occurredAt: now, sourceVersion: now, sourceUpdateId: BigInt(2000), expiresAt: new Date(now.getTime() + 86_400_000), text: "Сегодня два показа", authorAgentId: agentId, propertyRefs: [] } });
    callGemini.mockResolvedValue({ join: false, reply: "" });
    await considerLiveChime({ chatId, messageId: 2001, text: "Молодец", fromTelegramId: 788_889_632, isBot: false, isForwarded: false, senderIsChat: false }, async () => true, now);
    const call = callGemini.mock.calls[0]![0] as { user: string };
    expect(call.user).not.toContain("похвала или благодарность ТЕБЕ");
  });

  it("ответ-цитата на фото из её альбома — это обращение к ней", () => {
    const msg = { message_id: 1151, chat: { id: Number(chatId), type: "supergroup" }, date: 1, text: "Ахир хисоб карди. Молодец.",
      reply_to_message: { message_id: 1140, from: { id: Number(botId), is_bot: true, username: "RoyalHomeShabnamBot" }, chat: { id: Number(chatId) }, media_group_id: "g1", photo: [] } } as unknown as TelegramIncomingMessage;
    expect(addressedToBot(msg, "RoyalHomeShabnamBot").addressed).toBe(true);
  });
});

describe("цепочка ответов: её голосовое → человек → она → человек → она", () => {
  const human = (id: number, text: string, replyToId: number) => ({
    message_id: id, chat: { id: Number(chatId), type: "supergroup" }, date: 1, text,
    // Ответ по номеру бота, без имени бота (сообщение ушло мимо её пути): узнаётся по from.id.
    reply_to_message: { message_id: replyToId, from: { id: Number(botId), is_bot: true }, chat: { id: Number(chatId) } },
  }) as unknown as TelegramIncomingMessage;

  it("каждый ответ на её сообщение — обращение к ней; её голос и реплики видны в беседе", async () => {
    // Её голосовое 1152 (ответом на 1151): пишут и слушатель отправки, и озвучка — расшифровка остаётся одна.
    await captureOwnGroupMessage(chatId, { message_id: 1152, date: Math.floor(now.getTime() / 1000), chat: { id: Number(chatId), type: "supergroup" }, voice: { file_id: "v" } }, now);
    await noteOwnVoiceTranscript(chatId, 1152, "Ташаккур, Фаридун-ҷон, кӯшиш кардам", now);
    expect(addressedToBot(human(1153, "Ҳа, хуб баромад", 1152), "OtherName").addressed).toBe(true);
    await captureOwnGroupMessage(chatId, { message_id: 1154, date: Math.floor(now.getTime() / 1000) + 30, chat: { id: Number(chatId), type: "supergroup" }, text: "Рахмат! Ҳафтаи оянда боз мефиристам" }, now);
    expect(addressedToBot(human(1155, "Ана ин гап", 1154), "OtherName").addressed).toBe(true);
    await captureOwnGroupMessage(chatId, { message_id: 1156, date: Math.floor(now.getTime() / 1000) + 60, chat: { id: Number(chatId), type: "supergroup" }, text: "Дустон, бо шумо кор кардан хуш аст" }, now);
    const window = await recentGroupWindow(chatId, undefined, new Date(now.getTime() + 120_000));
    expect(window.filter((l) => l.startsWith("Шабнам (ты)"))).toEqual([
      "Шабнам (ты): [голосом] Ташаккур, Фаридун-ҷон, кӯшиш кардам",
      "Шабнам (ты): Рахмат! Ҳафтаи оянда боз мефиристам",
      "Шабнам (ты): Дустон, бо шумо кор кардан хуш аст",
    ]);
  });

  it("ответ на сообщение другого бота — не к ней", () => {
    const other = { ...human(1157, "ок", 1156), reply_to_message: { message_id: 1, from: { id: 42, is_bot: true, username: "OtherBot" }, chat: { id: Number(chatId) } } } as unknown as TelegramIncomingMessage;
    expect(addressedToBot(other, "RoyalHomeShabnamBot").addressed).toBe(false);
  });
});

describe("смайлик не в конце (владелец 29.11.2026)", () => {
  it("в конце предложения или строки — переезжает в начало", () => {
    expect(moveTrailingEmoji("Молодцы все 🎉")).toBe("🎉 Молодцы все");
    expect(moveTrailingEmoji("Отличная неделя 🔥. Дальше больше")).toBe("🔥 Отличная неделя. Дальше больше");
    expect(moveTrailingEmoji("• Цена ниже рынка ✅")).toBe("• ✅ Цена ниже рынка");
    expect(humanizeAssistantText("Рада, что пригодилось 😊")).toBe("Рада, что пригодилось 😊"); // короткая живая реплика: в конец (30.11.2026)
  });
  it("в начале и середине — не трогаем; строка из одних смайликов — тоже", () => {
    expect(moveTrailingEmoji("🎉 Молодцы все")).toBe("🎉 Молодцы все");
    expect(moveTrailingEmoji("Сегодня 🔥 три показа")).toBe("Сегодня 🔥 три показа");
    expect(moveTrailingEmoji("👍")).toBe("👍");
  });
});

describe("ревью 29.11: поздравление коллеге — не похвала ей; темы; чистка; проводка отправки", () => {
  it("после её поздравления «Молодец, Фаридун!» — коллеге: без заметки «похвала тебе»", async () => {
    await captureOwnGroupMessage(chatId, { message_id: 3000, date: Math.floor(now.getTime() / 1000) - 30, chat: { id: Number(chatId), type: "supergroup" }, text: "Поздравляем Фаридуна со сделкой!" }, now);
    await prisma.shabnamGroupPost.create({ data: { chatId, kind: "deal", dedupKey: `deal:test-${unique}`, text: "Поздравляем Фаридуна со сделкой!", messageId: 3000 } });
    callGemini.mockResolvedValue({ join: false, reply: "" });
    await considerLiveChime({ chatId, messageId: 3001, text: "Молодец, Фаридун!", fromTelegramId: 788_889_632, isBot: false, isForwarded: false, senderIsChat: false }, async () => true, now);
    expect((callGemini.mock.calls[0]![0] as { user: string }).user).not.toContain("похвала или благодарность ТЕБЕ");
    await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  });

  it("похвала в другой теме форума — не ей; смайлик через 5 минут — уже не похвала", async () => {
    await captureOwnGroupMessage(chatId, { message_id: 3100, message_thread_id: 7, date: Math.floor(now.getTime() / 1000) - 60, chat: { id: Number(chatId), type: "supergroup" }, text: "Разбор рынка Сино" }, now);
    // Другая тема форума — не ей; сообщение без темы (обычная группа, ответ без цитаты) — тема не сверяется.
    expect(await previousIsHers(chatId, 3101, now, 8, "Молодец")).toBe(false);
    expect(await previousIsHers(chatId, 3101, now, undefined, "Молодец")).toBe(true);
    expect(await previousIsHers(chatId, 3101, now, 7, "Молодец")).toBe(true);
    expect(await previousIsHers(chatId, 3101, new Date(now.getTime() + 5 * 60_000), 7, "👍")).toBe(false);
  });

  it("ночная чистка не стирает её сообщения в группе без записи непривязанных", async () => {
    await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { contextIncludeUnlinked: false } });
    await captureOwnGroupMessage(chatId, { message_id: 3200, date: Math.floor(now.getTime() / 1000), chat: { id: Number(chatId), type: "supergroup" }, text: "Моё сообщение" }, now);
    await cleanupAssistantTelegramContext(now);
    expect(await prisma.assistantTelegramContext.count({ where: { groupChatId: chatId, messageId: 3200 } })).toBe(1);
  });

  it("проводка: ответ Telegram на альбом через noteSentResult → строки в памяти; слушатель подключён в api и worker", async () => {
    setSentGroupMessageListener((c, m) => void captureOwnGroupMessage(c, m));
    noteSentResult("sendMediaGroup", chatId, [album(3300, "Альбом"), album(3301), album(3302)]);
    await new Promise((r) => setTimeout(r, 300));
    setSentGroupMessageListener(null);
    expect(await prisma.assistantTelegramContext.count({ where: { groupChatId: chatId, messageId: { in: [3300, 3301, 3302] } } })).toBe(3);
    for (const entry of ["../src/index.ts", "../src/worker.ts"]) {
      const source = readFileSync(new URL(entry, import.meta.url), "utf8");
      expect(source).toMatch(/setSentGroupMessageListener\([\s\S]{0,160}?captureOwnGroupMessage/u);
    }
  });

  it("знаки ©, ®, ™ — не смайлики", () => {
    expect(moveTrailingEmoji("Добро пожаловать в Royal Home®")).toBe("Добро пожаловать в Royal Home®");
  });
});

describe("второе ревью 29.11: серия поздравления, рабочие реплики, смайлик после знака", () => {
  it("поздравление + голос + стикер подряд: «Молодец, Фаридун!» и «👏» — не похвала ей", async () => {
    const at = Math.floor(now.getTime() / 1000) - 20;
    await captureOwnGroupMessage(chatId, { message_id: 4000, date: at, chat: { id: Number(chatId), type: "supergroup" }, text: "Поздравляем Фаридуна со сделкой!" }, now);
    await prisma.shabnamGroupPost.create({ data: { chatId, kind: "deal", dedupKey: `deal:series-${unique}`, text: "Поздравляем Фаридуна со сделкой!", messageId: 4000 } });
    await captureOwnGroupMessage(chatId, { message_id: 4001, date: at + 5, chat: { id: Number(chatId), type: "supergroup" }, voice: { file_id: "v" } }, now);
    await noteOwnVoiceTranscript(chatId, 4001, "Табрик, Фаридун-ҷон", now);
    await captureOwnGroupMessage(chatId, { message_id: 4002, date: at + 6, chat: { id: Number(chatId), type: "supergroup" }, sticker: { file_id: "s", emoji: "🎉" } }, now);
    expect(await previousIsHers(chatId, 4003, now, undefined, "Молодец, Фаридун!")).toBe(false);
    expect(await previousIsHers(chatId, 4003, now, undefined, "👏")).toBe(false);
    await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  });

  it("похвала с именем коллеги, рабочие реплики и 👍 — не похвала ей", () => {
    expect(looksLikePraise("Спасибо, Фаридун!")).toBe(false);
    expect(looksLikePraise("Отлично, тогда завтра в 10 показ")).toBe(false);
    expect(looksLikePraise("Супер, клиент отказался")).toBe(false);
    expect(looksLikePraise("👍")).toBe(false);
    expect(looksLikePraise("Ахир хисоб карди. Молодец.")).toBe(true);
  });

  it("смайлик после точки, несколько смайликов в конце, конец абзаца", () => {
    expect(moveTrailingEmoji("Спасибо! 😊")).toBe("😊 Спасибо!");
    expect(moveTrailingEmoji("Привет 👋 Как дела? 😊")).toBe("😊 Привет 👋 Как дела?");
    expect(moveTrailingEmoji("Сделка закрыта 🎉🎉🔥")).toBe("🎉🎉🔥 Сделка закрыта");
    expect(moveTrailingEmoji("Первый абзац 🏠\n\nВторой абзац. 📲")).toBe("🏠 Первый абзац\n\n📲 Второй абзац.");
    expect(moveTrailingEmoji("• Цена ниже рынка ✅")).toBe("• ✅ Цена ниже рынка");
  });
});

describe("мелочи ревью: флаг и смайлик перед закрывающим тегом", () => {
  it("флаг в конце и смайлик перед </b> — в начало", () => {
    expect(moveTrailingEmoji("Наврӯз муборак 🇹🇯")).toBe("🇹🇯 Наврӯз муборак");
    expect(moveTrailingEmoji("<b>Спасибо 😊</b>")).toBe("😊 <b>Спасибо</b>");
  });
});
