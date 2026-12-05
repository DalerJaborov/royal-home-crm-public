import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as tg from "../src/telegram/api.js";
import { FUN_MEDIA_PER_MINUTE, resetFunMediaRateForTests, sendFunMediaTool } from "../src/ai/assistant/tools/funMediaTool.js";
import { pickAnyStickerFrom } from "../src/lib/shabnamLife/stickerPick.js";
import * as giphy from "../src/lib/shabnamLife/giphy.js";
import { findAssistantToolPlugin } from "../src/ai/assistant/tools/index.js";
import { lessonsGuideFor } from "../src/ai/assistant.js";
import type { AssistantActor } from "../src/ai/assistant/actor.js";

// Стикер, гифка и мем по просьбе (30.11.2026): владелец спрашивал «могу ли я попросить её отправить?», а она отвечала
// «Стикеры я тоже пока отправлять не умею». Права, выбор из своих и общих, честные ответы, отправка через модуль темпа.

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendStickerById: vi.fn(async () => ({ message_id: 1 })),
  sendAnimationByUrl: vi.fn(async () => ({ message_id: 2 })),
  sendPhotoBuffer: vi.fn(async () => ({ message_id: 3 })),
  sendChatAction: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/shabnamLife/giphy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/shabnamLife/giphy.js")>()),
  giphyKey: vi.fn(async () => "KEY"),
  searchGifsOutcome: vi.fn(async () => ({ gifs: [{ url: "https://media.giphy.com/a.mp4", title: "Dance" }], unavailable: false })),
}));
vi.mock("../src/lib/shabnamLife/meme.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/shabnamLife/meme.js")>()),
  renderMeme: vi.fn(async () => Buffer.from("png")),
}));

const unique = randomInt(100_000, 900_000);
const teamChat = String(-950_000_000 - unique);
const otherGroup = String(-940_000_000 - unique);
const privateChat = String(940_000_000 + unique);
const stickerId = `STK_COMMON_${unique}`;
let before: Record<string, unknown> | null = null;
const agents: Record<string, string> = {};

const actor = (role: string, over: Partial<AssistantActor> = {}): AssistantActor => ({
  id: agents[role] ?? agents.DIRECTOR!, role, surface: "telegram-private", telegramChatId: privateChat,
  canViewAllClients: false, canViewPhone: false, canViewReports: false, canViewFinance: false, canViewAllDeals: false, canAssignClients: false,
  canEditForeignProperties: false, canModerate: false, canRequestChange: false, ...over,
}) as AssistantActor;
const run = (a: AssistantActor, args: Record<string, unknown>) => sendFunMediaTool.run(args, { actor: a }) as Promise<Record<string, unknown>>;

beforeAll(async () => {
  for (const role of ["DIRECTOR", "AGENT", "HEAD_OF_SALES"]) {
    agents[role] = (await prisma.agent.create({ data: { fullName: `Медиа ${role}`, phone: `+9929${randomInt(10_000_000, 99_999_999)}`, role: role as never, telegramChatId: `${randomInt(100_000_000, 900_000_000)}` } })).id;
  }
  before = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true } });
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: teamChat } });
});
afterAll(async () => {
  await prisma.shabnamSticker.deleteMany({ where: { fileId: stickerId } });
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  await prisma.agent.deleteMany({ where: { id: { in: Object.values(agents) } } });
});
beforeEach(() => { resetFunMediaRateForTests(); vi.mocked(giphy.searchGifsOutcome).mockClear(); vi.mocked(tg.sendStickerById).mockClear(); vi.mocked(tg.sendAnimationByUrl).mockClear(); vi.mocked(tg.sendPhotoBuffer).mockClear(); });

describe("инструмент send_fun_media", () => {
  it("зарегистрирован, объявляется сотруднику, и подсказка Шабнам знает, что умеет (больше нет «стикеры не умею»)", async () => {
    expect(findAssistantToolPlugin("send_fun_media")).toBeDefined();
    const guide = await lessonsGuideFor([{ name: "send_fun_media", description: "x" }]);
    expect(guide).toContain("Не говори «стикеры я пока не умею»");
    for (const word of ["реакции", "стикеры", "гифки", "мемы", "фото", "видеоуроки", "карточки"]) expect(guide).toContain(word);
    expect(await lessonsGuideFor([])).not.toContain("стикеры я пока не умею");
  });

  it("директор в личке: стикер уходит, общий набор честно называется, текст модели не нужен", async () => {
    await prisma.shabnamSticker.create({ data: { fileId: stickerId, emoji: "😂", source: "set" } });
    const out = await run(actor("DIRECTOR"), { kind: "sticker", about: "радость, пятница", emoji: "😂" });
    expect(out).toMatchObject({ ok: true, sent: "sticker", deliveredHere: true, replyNotNeeded: true });
    expect(tg.sendStickerById).toHaveBeenCalledTimes(1);
    expect(vi.mocked(tg.sendStickerById).mock.calls[0]![0]).toBe(privateChat);
  });

  it("гифка по запросу и мем с подписями уходят", async () => {
    expect(await run(actor("HEAD_OF_SALES"), { kind: "gif", about: "happy dance" })).toMatchObject({ ok: true, sent: "gif" });
    expect(vi.mocked(tg.sendAnimationByUrl).mock.calls[0]!.slice(0, 2)).toEqual([privateChat, "https://media.giphy.com/a.mp4"]);
    expect(await run(actor("DIRECTOR"), { kind: "meme", top: "Клиент сказал беру", bottom: "А это был понедельник", emoji: "😂" })).toMatchObject({ ok: true, sent: "meme" });
    expect(tg.sendPhotoBuffer).toHaveBeenCalledTimes(1);
  });

  it("обычный сотрудник в личке — отказ с честным текстом; в группе команды — можно; в чужой группе — нет", async () => {
    const refused = await run(actor("AGENT"), { kind: "gif", about: "party" });
    expect(String(refused.error)).toContain("руководству и в группе команды");
    expect(tg.sendAnimationByUrl).not.toHaveBeenCalled();
    const inTeam = actor("AGENT", { surface: "telegram-group", groupChat: { chatId: teamChat, registeredAt: 1 } });
    expect(await run(inTeam, { kind: "gif", about: "party" })).toMatchObject({ ok: true });
    const inOther = actor("AGENT", { surface: "telegram-group", groupChat: { chatId: otherGroup, registeredAt: 1 } });
    expect(String((await run(inOther, { kind: "gif", about: "party" })).error)).toContain("Здесь не могу");
  });

  it("запрос гифки про политику не ищется; пустой мем — ошибка; нет стикеров — честный ответ", async () => {
    expect(String((await run(actor("DIRECTOR"), { kind: "gif", about: "president speech" })).error)).toContain("не подходит");
    expect(String((await run(actor("DIRECTOR"), { kind: "meme" })).error)).toContain("подпись");
    await prisma.shabnamSticker.deleteMany({});
    const none = await run(actor("DIRECTOR"), { kind: "sticker", about: "радость" });
    expect(String(none.error)).toContain("Стикеров пока нет");
    expect(tg.sendStickerById).not.toHaveBeenCalled();
  });

  it("06.12: «стикер отправь» без темы — уходит свой, даже если общий пул пуст и все свои недавние", async () => {
    const own = `STK_OWN_${unique}`;
    await prisma.shabnamSticker.deleteMany({});
    await prisma.shabnamSticker.create({ data: { fileId: own, emoji: "🙂", source: "set:rh_static1" } });
    await prisma.shabnamStickerMeaning.create({ data: { setName: `rh_test_${unique}`, file: "a.webp", fileId: own, caption: "Привет", audience: "team", tone: "warm" } });
    const inTeam = actor("DIRECTOR", { surface: "telegram-group", groupChat: { chatId: teamChat, registeredAt: 1 } });
    for (let i = 0; i < 2; i++) expect(await run(inTeam, { kind: "sticker" })).toMatchObject({ ok: true, source: "own" });
    expect(vi.mocked(tg.sendStickerById).mock.calls.map((c) => c[1])).toEqual([own, own]);
    // Командный стикер в личку (аудитория client) не уходит, но и «стикеров нет» не говорим.
    const refused = await run(actor("DIRECTOR"), { kind: "sticker" });
    expect(String(refused.error)).toContain("Фирменные стикеры загружены");
    expect(String(refused.error)).not.toContain("Стикеров пока нет");
    await prisma.shabnamStickerUse.deleteMany({ where: { fileId: own } });
    await prisma.shabnamStickerMeaning.deleteMany({ where: { setName: `rh_test_${unique}` } });
    await prisma.shabnamSticker.deleteMany({ where: { fileId: own } });
  });

  it("ревью 06.12: названа тема, а по ней ничего нет — случайный не уходит, модели сказано topicMatched:false", async () => {
    const own = `STK_TOPIC_${unique}`;
    await prisma.shabnamSticker.deleteMany({});
    await prisma.shabnamSticker.create({ data: { fileId: own, emoji: "🙂", source: "set:rh_static1" } });
    await prisma.shabnamStickerMeaning.create({ data: { setName: `rh_topic_${unique}`, file: "a.webp", fileId: own, caption: "Привет", audience: "all", tone: "warm" } });
    const result = await run(actor("DIRECTOR"), { kind: "sticker", about: "день рождения крокодила" });
    expect(result).toMatchObject({ topicMatched: false });
    expect(result.ok).toBeUndefined();
    expect(result.replyNotNeeded).toBeUndefined();
    expect(tg.sendStickerById).not.toHaveBeenCalled();
    expect(await run(actor("DIRECTOR"), { kind: "sticker", about: "любой стикер" })).toMatchObject({ ok: true, source: "own" });
    await prisma.shabnamStickerUse.deleteMany({ where: { fileId: own } });
    await prisma.shabnamStickerMeaning.deleteMany({ where: { setName: `rh_topic_${unique}` } });
    await prisma.shabnamSticker.deleteMany({ where: { fileId: own } });
  });

  it("06.12: наугад — аудитория соблюдается, сначала не из недавних, потом самый давний, сарказм не берётся", () => {
    const c = (fileId: string, audience = "all", tone = "warm") => ({ fileId, caption: fileId, emoji: [], tagsRu: [], tagsTj: [], tone, rarity: 1, audience });
    const all = [c("a"), c("b"), c("team", "team"), c("sarc", "all", "sarcasm")];
    const pick = (audience: "team" | "client", used: string[]) =>
      pickAnyStickerFrom(all, { audience, recentUsed: used.map((fileId) => ({ fileId })), rand: () => 0 })?.fileId;
    expect(pick("client", ["a"])).toBe("b");
    expect(pick("client", ["b", "a"])).toBe("a");
    expect(pick("team", ["a", "b"])).toBe("team");
    expect(pickAnyStickerFrom([c("team", "team")], { audience: "client", recentUsed: [] })).toBeNull();
  });

  it("ревью 30.11: своя частота — не больше трёх в минуту на человека, потом мягкий отказ без вызова GIPHY", async () => {
    const director = actor("DIRECTOR");
    for (let i = 0; i < FUN_MEDIA_PER_MINUTE; i++) expect(await run(director, { kind: "gif", about: "happy dance" })).toMatchObject({ ok: true });
    const refused = await run(director, { kind: "gif", about: "happy dance" });
    expect(String(refused.error)).toContain("Слишком часто");
    expect(giphy.searchGifsOutcome).toHaveBeenCalledTimes(FUN_MEDIA_PER_MINUTE);
    // Другой человек не страдает от чужой частоты.
    expect(await run(actor("HEAD_OF_SALES"), { kind: "gif", about: "happy dance" })).toMatchObject({ ok: true });
  });

  it("ревью 30.11: лимит или сбой GIPHY — честное «временно недоступны», а не «ничего не нашлось»", async () => {
    vi.mocked(giphy.searchGifsOutcome).mockResolvedValueOnce({ gifs: [], unavailable: true });
    expect(String((await run(actor("DIRECTOR"), { kind: "gif", about: "happy dance" })).error)).toContain("не отвечает");
    vi.mocked(giphy.searchGifsOutcome).mockResolvedValueOnce({ gifs: [], unavailable: false });
    expect(String((await run(actor("DIRECTOR"), { kind: "gif", about: "happy dance" })).error)).toContain("не нашлось");
  });

  it("ревью 30.11: запрос гифки уходит в GIPHY без цифр и номеров", async () => {
    await run(actor("DIRECTOR"), { kind: "gif", about: "дача 777 +992 900 12 34 56 party" });
    const query = String(vi.mocked(giphy.searchGifsOutcome).mock.calls[0]![0]);
    expect(query).not.toMatch(/\d/u);
    expect(query).toContain("party");
  });

  it("ревью 30.11: в группе с темами стикер и гифка уходят в ту же тему, а не в «Общее»", async () => {
    await prisma.shabnamSticker.upsert({ where: { fileId: stickerId }, create: { fileId: stickerId, emoji: "😂", source: "set" }, update: {} });
    const inTopic = actor("AGENT", { surface: "telegram-group", groupChat: { chatId: teamChat, registeredAt: 1, threadId: 77 } });
    expect(await run(inTopic, { kind: "gif", about: "party" })).toMatchObject({ ok: true });
    expect(vi.mocked(tg.sendAnimationByUrl).mock.calls[0]).toEqual([teamChat, "https://media.giphy.com/a.mp4", undefined, 77]);
    expect(await run(inTopic, { kind: "sticker", about: "радость", emoji: "😂" })).toMatchObject({ ok: true });
    expect(vi.mocked(tg.sendStickerById).mock.calls[0]).toEqual([teamChat, stickerId, 77]);
  });
});

// Второе ревью 30.11.2026, N14: второй слой фильтра — рейтинг в ответе GIPHY (первый — `rating=pg` в запросе).
describe("GIPHY: ответ с рейтингом выше pg отбрасывается", () => {
  const gif = (rating: string | undefined) => ({ title: "Dance", ...(rating === undefined ? {} : { rating }), images: { original: { mp4: `https://media.giphy.com/${rating ?? "none"}.mp4` } } });
  // Пред-релизное ревью 06.12.2026: без рейтинга или с неизвестным — не берём (защита по умолчанию), регистр не важен.
  it("только g и pg проходят; без рейтинга, пустой, pg-13, r, неизвестный — нет", () => {
    const urls = giphy.parseGiphy({ data: [gif("g"), gif("PG"), gif(undefined), gif(""), gif("pg-13"), gif("r"), gif("y")] }).map((g) => g.url);
    expect(urls).toEqual(["https://media.giphy.com/g.mp4", "https://media.giphy.com/PG.mp4"]);
  });
  it("стоп-слова ищутся и в slug гифки, не только в названии", () => {
    const item = (title: string, slug: string) => ({ title, slug, rating: "g", images: { original: { mp4: `https://media.giphy.com/${slug}.mp4` } } });
    const urls = giphy.parseGiphy({ data: [item("Dance GIF", "twerk-dance-abc1"), item("Happy GIF", "happy-friday-abc2")] }).map((g) => g.url);
    expect(urls).toEqual(["https://media.giphy.com/happy-friday-abc2.mp4"]);
  });
});

// Пред-релизное ревью 06.12.2026: неприличное не уходит в рабочую группу ни запросом, ни ответом GIPHY.
describe("GIPHY: откровенное, мат, азарт — не ищем", () => {
  it.each(["twerk", "booty dance", "sexy girl", "porn", "kiss", "bikini", "бикини", "поцелуй", "стриптиз", "casino", "fuck you", "кальян"])("«%s» — запрос не уходит", (q) => {
    expect(giphy.gifQueryAllowed(q)).toBe(false);
  });
  it.each(["happy dance", "ура пятница", "thank you", "coffee break", "молодец", "classic party"])("«%s» — можно", (q) => {
    expect(giphy.gifQueryAllowed(q)).toBe(true);
  });
  it("инструмент в группе команды: неприличный запрос — честный отказ, GIPHY не зовётся, в группу ничего не уходит", async () => {
    resetFunMediaRateForTests();
    vi.mocked(giphy.searchGifsOutcome).mockClear();
    vi.mocked(tg.sendAnimationByUrl).mockClear();
    const inTeam = actor("AGENT", { surface: "telegram-group", groupChat: { chatId: teamChat, registeredAt: 1 } });
    expect(String((await run(inTeam, { kind: "gif", about: "twerk" })).error)).toContain("не подходит");
    expect(giphy.searchGifsOutcome).not.toHaveBeenCalled();
    expect(tg.sendAnimationByUrl).not.toHaveBeenCalled();
  });
});
