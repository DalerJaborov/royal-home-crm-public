import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as gemini from "../src/ai/geminiClient.js";
import * as embeddings from "../src/ai/embeddings.js";
import * as tg from "../src/telegram/api.js";
import { knownFirstNames, runLifeTick } from "../src/lib/shabnamLife/wake.js";
import { buildLifeFeed } from "../src/lib/shabnamLife/feed.js";

// Баг 30.11.2026, 10:50 (скрины владельца): самостоятельное сообщение «жизни» ответило на просьбу владельца
// двухдневной давности: «Далер ака, дуруст. Отправила в рабочий чат напоминание и 10-й урок по CRM», хотя ничего
// не отправляла; затем пересказало урок и напоминание коллеги Нозы. Тут тот же сценарий на базе: модель подменена,
// ответ — фраза со скрина; ничего не должно уйти в группу, причина — в журнале порывов.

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
const chatId = String(-970_000_000 - unique);
const noon = new Date("2026-11-30T07:00:00Z"); // 12:00 Душанбе
const awake = () => 0;
let ownerId = "";
let nozaId = "";
let before: Record<string, unknown> | null = null;
const callGemini = vi.mocked(gemini.callGemini);
const embedText = vi.mocked(embeddings.embedText);
const send = vi.mocked(tg.sendHtmlMessage);

const say = (text: string, extra: Record<string, unknown> = {}) =>
  ({ action: "say", form: "text", text, topic: "тест", mood: "бодрая", why: "проверка", ...extra });

async function groupMessage(messageId: number, text: string, minutesAgo: number, agentId: string) {
  const at = new Date(noon.getTime() - minutesAgo * 60_000);
  await prisma.assistantTelegramContext.create({
    data: { groupChatId: chatId, messageId, occurredAt: at, sourceVersion: at, sourceUpdateId: BigInt(messageId), expiresAt: new Date(noon.getTime() + 86_400_000), text, authorAgentId: agentId, propertyRefs: [] },
  });
}

beforeAll(async () => {
  ownerId = (await prisma.agent.create({ data: { fullName: "Далер Тест", phone: `+992970${unique}` } })).id;
  nozaId = (await prisma.agent.create({ data: { fullName: "Ноза Тест", phone: `+992971${unique}` } })).id;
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
  await prisma.agent.deleteMany({ where: { id: { in: [ownerId, nozaId] } } });
});

beforeEach(async () => {
  callGemini.mockReset();
  embedText.mockReset();
  embedText.mockResolvedValue(null);
  send.mockClear();
  await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamImpulse.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: ownerId, contextEnabledAt: new Date(0) } });
  // Просьба владельца 38 часов назад (28.11, 20:47 Душанбе) и свежее напоминание Нозы (09:34 — это ~3 часа до порыва).
  await groupMessage(1092, "Шабнам, уроки отправишь, где сказано про обложки", 38 * 60, ownerId);
  await groupMessage(1093, "Можно урок 10 отправить. И расскажи, как выбирается обложка", 38 * 60 - 3, ownerId);
  await groupMessage(1200, "Напоминание по CRM: первое фото объекта загружается на сайт и становится обложкой, система автоматически берёт самое первое фото из карточки. Перед сохранением перетащите лучшее фото фасада или гостиной на первое место.", 200, nozaId);
});

describe("баг 30.11: порыв на старой просьбе", () => {
  it("лента помечает старые сообщения «[давно]», свежие — нет, и говорит, что просьбы уже обработаны", async () => {
    const feed = await buildLifeFeed(chatId, noon);
    const stale = feed.text.split("\n").find((l) => l.includes("#1092"))!;
    const noza = feed.text.split("\n").find((l) => l.includes("#1200"))!;
    expect(stale).toContain("[давно]");
    expect(noza).toContain("[давно]"); // 200 минут
    // Порог 45 минут (охота 22.12.2026): час назад — уже «давно», полчаса — ещё нет.
    await groupMessage(1300, "Коллеги, кто сегодня на показах", 60, nozaId);
    await groupMessage(1301, "Я на показе в Сино", 30, nozaId);
    const lines = (await buildLifeFeed(chatId, noon)).text.split("\n");
    expect(lines.find((l) => l.includes("#1300"))).toContain("[давно]");
    expect(lines.find((l) => l.includes("#1301"))).not.toContain("[давно]");
    expect(feed.text).toContain("просьбы в ленте уже обработаны");
    expect(feed.othersTexts.some((t) => t.includes("Напоминание по CRM"))).toBe(true);
    expect(feed.freshAuthorNames).toEqual([]);
  });

  it("фраза со скрина («Далер ака, дуруст. Отправила… урок») не уходит в группу и пишется в журнал причиной", async () => {
    callGemini.mockResolvedValue(say("Далер ака, дуруст. Отправила в рабочий чат напоминание и 10-й урок по CRM."));
    const out = await runLifeTick(noon, awake);
    expect(out).toMatchObject({ kind: "blocked" });
    expect((out as { reason?: string }).reason).toMatch(/^action-claim/u);
    expect(send).not.toHaveBeenCalled();
    expect(await prisma.shabnamImpulse.count({ where: { chatId, action: "say" } })).toBe(0);
  });

  it("пересказ напоминания Нозы (вторая фраза со скрина) не уходит: «copies-others»", async () => {
    callGemini.mockResolvedValue(say("Друзья, первой фотографией объект загружается на сайт и в обложку, поэтому система автоматически берет самую первую снимку из карточки. 👍 Напоминаю: перед сохранением всегда перетаскивайте лучшее фото фасада или гостиной на первое место"));
    expect(await runLifeTick(noon, awake)).toMatchObject({ kind: "blocked", reason: "copies-others" });
    expect(send).not.toHaveBeenCalled();
  });

  it("ответ-обращение «Далер, хорошо» тому, кто сейчас не писал, не уходит", async () => {
    callGemini.mockResolvedValue(say("Далер, хорошо, сейчас напишу всем про урок"));
    const out = await runLifeTick(noon, awake);
    expect(out.kind).toBe("blocked");
    expect(send).not.toHaveBeenCalled();
  });

  it("служебное «Почему:» в тексте не публикуется", async () => {
    callGemini.mockResolvedValue(say("Всем отличного дня!\n\nПочему: хочу порадовать команду"));
    expect(await runLifeTick(noon, awake)).toMatchObject({ kind: "blocked", reason: "service-text" });
    expect(send).not.toHaveBeenCalled();
  });

  it("обычная свежая реплика без обращения к отсутствующему — уходит, как раньше", async () => {
    callGemini.mockResolvedValue(say("Дустон, на улице солнце, пусть и у вас день будет светлым 🙂"));
    expect((await runLifeTick(noon, awake)).kind).toBe("said");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("инструкция модели содержит запрет ответов и «сделала»; в запрос уходит лента с пометками", async () => {
    callGemini.mockResolvedValue(say("", { action: "silent" }));
    await runLifeTick(noon, awake);
    const call = callGemini.mock.calls[0]![0] as { system: string; user: string };
    expect(call.system).toContain("Просьбы в ленте уже обработаны");
    expect(call.system).toContain("никогда не пиши, что ты что-то сделала");
    expect(call.user).toContain("[давно]");
  });

  it("ревью 30.11 (M17): ложное «отправила» в ДОПОЛНИТЕЛЬНОМ сообщении серии не уходит, хорошее основное — уходит", async () => {
    callGemini.mockResolvedValue(say("Дустон, на улице солнце, пусть и у вас день будет светлым 🙂", {
      followups: [{ form: "text", text: "Отправила всем напоминание про урок", sticker_emoji: "", gif_query: "" }],
    }));
    expect((await runLifeTick(noon, awake)).kind).toBe("said");
    const texts = send.mock.calls.map((c) => String(c[1]));
    expect(texts).toHaveLength(1);
    expect(texts.join(" ")).not.toContain("Отправила");
  });
});

describe("ревью 30.11: опечатки /s+/ вместо /\s+/", () => {
  it("лента «жизни»: латиница в чужих словах не портится (проверка пересказа сравнивает настоящий текст)", async () => {
    await groupMessage(1300, "Boss says: sales success, pass   the  news", 5, nozaId);
    const feed = await buildLifeFeed(chatId, noon);
    expect(feed.othersTexts).toContain("Boss says: sales success, pass the news");
  });
  it("имена для проверки обращения — первое слово ФИО, а не ФИО целиком", async () => {
    const names = await knownFirstNames();
    expect(names).toContain("Далер");
    expect(names).toContain("Ноза");
    expect(names).not.toContain("Далер Тест");
  });
});
