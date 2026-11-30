import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as gemini from "../src/ai/geminiClient.js";
import * as embeddings from "../src/ai/embeddings.js";
import * as tg from "../src/telegram/api.js";
import { runLifeTick } from "../src/lib/shabnamLife/wake.js";
import { liveTopicBlocked } from "../src/telegram/assistantGroupLive.js";

/**
 * ФОРМА «СТИКЕР» В «ЖИЗНИ» (30.11.2026, ревью стикерпака): проверка серьёзной темы в wake.ts, запасной путь по эмодзи.
 *  - тема из мысли модели серьёзная (спор, премия): стикера нет вообще, ни своего, ни по эмодзи, уходит текст;
 *  - свои стикеры есть, по смыслу ничего не подошло: старый выбор только при совпадении эмодзи, без «первого давнего»;
 *  - фирменный стикер (со смыслом и подписью) старый выбор не берёт никогда.
 */
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()), callGemini: vi.fn() }));
vi.mock("../src/ai/embeddings.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/embeddings.js")>()), embedText: vi.fn() }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: vi.fn(async () => ({ message_id: 9001 })),
  sendStickerById: vi.fn(async () => ({ message_id: 9002 })),
  setMessageReaction: vi.fn(async () => "sent"),
}));

const unique = randomInt(100_000, 900_000);
const chatId = String(-970_000_000 - unique);
const noon = new Date("2026-11-30T07:00:00Z"); // 12:00 Душанбе
const EMOJI = "🦩"; // редкий: другие тесты и данные его не используют
const files = { legacy: `fid-st-legacy-${unique}`, own: `fid-st-own-${unique}` };
const setName = `rh_st${unique}_by_bot`;
let agentId = "";
let before: Record<string, unknown> | null = null;
const callGemini = vi.mocked(gemini.callGemini);
const embedText = vi.mocked(embeddings.embedText);
const sendSticker = vi.mocked(tg.sendStickerById);
const send = vi.mocked(tg.sendHtmlMessage);

const decision = (extra: Record<string, unknown>) => ({ action: "say", form: "sticker", text: "", topic: "показ", mood: "бодрая", why: "проверка", sticker_emoji: EMOJI, ...extra });

async function groupMessage(messageId: number, text: string) {
  const at = new Date(noon.getTime() - 30 * 60_000);
  await prisma.assistantTelegramContext.create({
    data: { groupChatId: chatId, messageId, occurredAt: at, sourceVersion: at, sourceUpdateId: BigInt(messageId), expiresAt: new Date(noon.getTime() + 86_400_000), text, authorAgentId: agentId, propertyRefs: [] },
  });
}

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Стикер-форма тест", phone: `+992970${unique}` } })).id;
  before = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true, shabnamLifeEnabled: true, shabnamLifeRehearsalEnabled: true, shabnamLifeMemoryEnabled: true, shabnamLifeMatchmakerEnabled: true, shabnamLifeStickersEnabled: true, shabnamOwnStickersEnabled: true } });
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  await prisma.settings.update({
    where: { id: "singleton" },
    data: { shabnamTeamGroupChatId: chatId, shabnamLifeEnabled: true, shabnamLifeRehearsalEnabled: false, shabnamLifeMemoryEnabled: false, shabnamLifeMatchmakerEnabled: false, shabnamLifeStickersEnabled: true, shabnamOwnStickersEnabled: true },
  });
});

afterAll(async () => {
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.shabnamMind.deleteMany({ where: { chatId } });
  await prisma.shabnamStickerUse.deleteMany({ where: { chatId } });
  await prisma.shabnamStickerMeaning.deleteMany({ where: { setName } });
  await prisma.shabnamSticker.deleteMany({ where: { fileId: { in: Object.values(files) } } });
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});

beforeEach(async () => {
  callGemini.mockReset();
  embedText.mockReset();
  embedText.mockResolvedValue(null);
  send.mockClear();
  sendSticker.mockClear();
  await prisma.shabnamStickerMeaning.deleteMany({ where: { setName } });
  await prisma.shabnamSticker.deleteMany({ where: { fileId: { in: Object.values(files) } } });
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date(0) } });
  await groupMessage(21, "Показ у новенькой прошёл хорошо");
});

const addLegacy = () => prisma.shabnamSticker.create({ data: { fileId: files.legacy, emoji: EMOJI, source: "director" } });
const addBranded = async () => {
  await prisma.shabnamSticker.create({ data: { fileId: files.own, emoji: EMOJI, source: `set:${setName}` } });
  await prisma.shabnamStickerMeaning.create({
    data: { setName, file: "001.webp", fileId: files.own, fileUniqueId: `u-${files.own}`, caption: "Босс пьёт кофе", emoji: [EMOJI], tagsRu: ["квазарные-слова"], tone: "sarcasm", rarity: 1, audience: "any" },
  });
};

describe("форма «стикер»: серьёзная тема из мысли модели", () => {
  for (const topic of ["спор с клиентом", "премия будет", "бонус срезали", "уволили человека", "аз кор озод карданд"]) {
    it(`тема «${topic}»: стикер не уходит ни по смыслу, ни по эмодзи`, async () => {
      await addLegacy();
      await addBranded();
      callGemini.mockResolvedValue(decision({ topic, text: "Дустон, держимся вместе" }));
      const out = await runLifeTick(noon, () => 0);
      expect(out.kind).toBe("said");
      expect(sendSticker).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
    });
  }
});

describe("форма «стикер»: запасной путь по эмодзи", () => {
  it("свои стикеры есть, по смыслу не подошли, эмодзи у них совпало: фирменный с фразой не уходит, уходит текст", async () => {
    await addBranded();
    callGemini.mockResolvedValue(decision({ text: "Отличный показ!" }));
    const out = await runLifeTick(noon, () => 0);
    expect(out.kind).toBe("said");
    expect(sendSticker).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("свои стикеры есть, но эмодзи не совпало ни с одним обычным: стикера нет, вместо него текст", async () => {
    await addBranded();
    await prisma.shabnamSticker.create({ data: { fileId: files.legacy, emoji: "🐳", source: "director" } });
    callGemini.mockResolvedValue(decision({ text: "Отличный показ!" }));
    expect((await runLifeTick(noon, () => 0)).kind).toBe("said");
    expect(sendSticker).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("свои стикеры есть, обычный стикер с тем же эмодзи: уходит он", async () => {
    await addBranded();
    await addLegacy();
    callGemini.mockResolvedValue(decision({}));
    expect((await runLifeTick(noon, () => 0)).kind).toBe("said");
    expect(sendSticker).toHaveBeenCalledWith(chatId, files.legacy);
  });

  it("своих стикеров нет (наборы не созданы): прежний выбор не меняется, берётся и «первый давний» без совпадения эмодзи", async () => {
    await prisma.shabnamSticker.create({ data: { fileId: files.legacy, emoji: "🐳", source: "director" } });
    callGemini.mockResolvedValue(decision({}));
    expect((await runLifeTick(noon, () => 0)).kind).toBe("said");
    expect(sendSticker).toHaveBeenCalledTimes(1);
  });
});

describe("общий фильтр живых реплик группы (liveTopicBlocked) знает те же темы", () => {
  for (const text of ["спор с клиентом", "поругались", "конфликт с хозяином", "денег нет", "премия будет", "бонус срезали", "аз кор озод карданд", "его уволили"]) {
    it(`«${text}» — молчать`, () => expect(liveTopicBlocked(text)).toBe(true));
  }
  it("обычная фраза не блокируется", () => expect(liveTopicBlocked("показ прошёл отлично, спасибо команде")).toBe(false));
});
