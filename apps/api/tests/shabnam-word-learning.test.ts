import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
// Дверь группы молчит в тихие часы (22.12.2026): проверки двери — в рабочее время, не по часам машины.
const DAYTIME = new Date("2026-12-22T06:00:00Z");

/**
 * ШАБНАМ УЧИТСЯ НА ПОПРАВКАХ (22.12.2026, lib/shabnamWordLearning.ts) и двери отправки с поправками слов
 * (lib/shabnamWords.ts). Telegram и модель подменены: проверяем базу, решение кода и то, что реально уходит.
 */
const BOT_ID = "7700112233";
const net = vi.hoisted(() => ({ html: [] as string[], text: [] as string[], edits: [] as Array<{ messageId: number; html: string }>, editFails: false }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: async (_chat: string, html: string) => { net.html.push(html); return { message_id: 900 + net.html.length }; },
  sendMessage: async (_chat: string, text: string) => { net.text.push(text); return { message_id: 800 + net.text.length }; },
  sendChatAction: async () => undefined,
  editHtmlMessage: async (_chat: string, messageId: number, html: string) => {
    if (net.editFails) throw new Error("there is no text in the message to edit");
    net.edits.push({ messageId, html });
  },
}));

const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { noteWordCorrectionFromGroup } = await import("../src/lib/shabnamWordLearning.js");
const { fixShabnamWords, resetWordFixCache, WORD_MEMORY_KIND } = await import("../src/lib/shabnamWords.js");
const { postToTeamGroup } = await import("../src/lib/shabnamRoles/groupDoor.js");
const { recall, forgetPerson } = await import("../src/lib/shabnamLife/memory.js");
const { sendAssistantReply } = await import("../src/telegram/assistantDelivery.js");
const { sendStaffNotice } = await import("../src/telegram/staffNotice.js");

const runId = Date.now();
const chatId = `-100${String(runId).slice(-10)}`;
const tgUser = Number(String(runId).slice(-9));
const agentIds: string[] = [];
let agentId = "";
let saved: { shabnamTeamGroupChatId: string | null; shabnamHumanPacingEnabled: boolean; shabnamWordLearningEnabled: boolean } | null = null;
const token = process.env.TELEGRAM_BOT_TOKEN;

const say = (text: string, extra: Record<string, unknown> = {}) => ({
  message_id: 50, chat: { id: Number(chatId), type: "supergroup" }, from: { id: tgUser, is_bot: false, first_name: "Маруф" }, text, ...extra,
}) as unknown as Parameters<typeof noteWordCorrectionFromGroup>[0];
const words = () => prisma.shabnamMemory.findMany({ where: { chatId, kind: WORD_MEMORY_KIND } });
const post = (text: string, messageId = 41) => prisma.shabnamGroupPost.create({ data: { chatId, kind: "daily_tip", dedupKey: `word-test:${runId}:${messageId}`, text, messageId } });
const yes = (correct: string, verdict = "first_wrong") => vi.fn(async () => ({ verdict, correct }));

beforeAll(async () => {
  process.env.TELEGRAM_BOT_TOKEN = `${BOT_ID}:test-token`;
  agentId = await createTestAgent(`Поправка слов ${runId}`, "AGENT");
  agentIds.push(agentId);
  await prisma.agent.update({ where: { id: agentId }, data: { telegramUserId: String(tgUser), telegramChatId: String(tgUser) } });
  saved = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamTeamGroupChatId: true, shabnamHumanPacingEnabled: true, shabnamWordLearningEnabled: true } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId } });
});

beforeEach(async () => {
  net.html.length = 0; net.text.length = 0; net.edits.length = 0; net.editFails = false;
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamMemory.deleteMany({ where: { chatId } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId, shabnamHumanPacingEnabled: false, shabnamWordLearningEnabled: true } });
  resetWordFixCache();
});

afterAll(async () => {
  if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.shabnamMemory.deleteMany({ where: { chatId } });
  await prisma.staffNotice.deleteMany({ where: { agentId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await deleteAgentsWithTraces(agentIds);
  if (token === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = token;
  await prisma.$disconnect();
});

describe("двери отправки", () => {
  it("своё сообщение в группу уходит и ложится в журнал уже исправленным", async () => {
    expect(await postToTeamGroup({ kind: "daily_tip", dedupKey: `word-door:${runId}`, html: "Бо миҷоз оҳиста гап занед", followups: [{ kind: "text", html: "Миҷозро гӯш кунед" }] }, DAYTIME)).toBe("sent");
    expect(net.html).toEqual(["Бо мизоҷ оҳиста гап занед", "Мизоҷро гӯш кунед"]);
    expect((await prisma.shabnamGroupPost.findFirstOrThrow({ where: { chatId } })).text).toBe("Бо мизоҷ оҳиста гап занед");
  });

  it("ответ помощницы исправлен, и в историю разговора идёт исправленный текст", async () => {
    let kept = "";
    await sendAssistantReply(chatId, "Миҷоз пагоҳ меояд", { scope: "group", mode: "text", written: [], structured: true, onRewrite: (t) => { kept = t; } });
    const out = [...net.text, ...net.html].join("\n");
    expect(out).toContain("Мизоҷ пагоҳ меояд");
    expect(kept).toBe("Мизоҷ пагоҳ меояд");
  });

  it("личное уведомление исправлено вшитой парой, выученная его не касается", async () => {
    await prisma.shabnamMemory.create({ data: { chatId, kind: WORD_MEMORY_KIND, text: "намоши → намоиш" } });
    resetWordFixCache();
    expect(await sendStaffNotice({ agentId, kind: "security", html: "Ба миҷоз занг занед: «намоши кай?»" })).toBe("sent");
    expect(net.html).toEqual(["Ба мизоҷ занг занед: «намоши кай?»"]);
  });
});

describe("поправка коллеги", () => {
  it("«Шабнам мичоз не мизоч»: слово уже известно, модель не нужна, старое сообщение правится на месте", async () => {
    await post("Вақти суҳбат бо миҷоз ё ҳамкор");
    const verify = yes("");
    expect(await noteWordCorrectionFromGroup(say("Шабнам мичоз не мизоч"), { verify })).toEqual({ kind: "known", repaired: 1 });
    expect(verify).not.toHaveBeenCalled();
    expect(net.edits).toEqual([{ messageId: 41, html: "Вақти суҳбат бо мизоҷ ё ҳамкор" }]);
    expect((await prisma.shabnamGroupPost.findFirstOrThrow({ where: { chatId } })).text).toContain("мизоҷ");
    expect(await words()).toHaveLength(0);
  });

  it("новое слово: запоминает с автором, правит своё сообщение и дальше пишет верно", async () => {
    await post("Ҳуччатҳоро пеш аз намошиҳо тайёр кунед");
    const verify = yes("намоиш");
    const got = await noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш"), { verify });
    expect(got).toEqual({ kind: "learned", wrong: "намоши", right: "намоиш", repaired: 1 });
    expect(await words()).toMatchObject([{ text: "намоши → намоиш", quote: "Шабнам, намоши не намоиш", authorAgentId: agentId }]);
    expect(net.edits[0]?.html).toBe("Ҳуччатҳоро пеш аз намоишҳо тайёр кунед");
    expect(await fixShabnamWords("Намоши пагоҳ")).toBe("Намоиш пагоҳ");
    // Словарь для кода, а не воспоминание к беседе.
    expect(await recall(chatId, "намоиш")).toEqual([]);
  });

  it("не запоминает: сомнение, молчание модели, чужое слово в ответе", async () => {
    await post("Пеш аз намоши занг занед");
    for (const verify of [yes("", "unclear"), vi.fn(async () => null), yes("дурак"), yes("намоши", "second_wrong")]) {
      expect(await noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш"), { verify })).toEqual({ kind: "rejected" });
      expect(verify).toHaveBeenCalledTimes(1);
    }
    expect(await words()).toHaveLength(0);
    expect(net.edits).toHaveLength(0);
  });

  it("обратную поправку («мизоҷ» → «миҷоз») не принимает, даже если модель согласна", async () => {
    await post("Мизоҷ розӣ аст");
    expect((await noteWordCorrectionFromGroup(say("Шабнам не мизоҷ а миҷоз"), { verify: yes("миҷоз") })).kind).toBe("rejected");
    expect(await words()).toHaveLength(0);
  });

  it("гость без учётки, пересланное, бот и неподключённая группа не учат", async () => {
    await post("Пеш аз намоши занг занед");
    const verify = yes("намоиш");
    const text = "Шабнам, намоши не намоиш";
    for (const msg of [
      say(text, { from: { id: tgUser + 1, is_bot: false } }), say(text, { forward_origin: { type: "user" } }),
      say(text, { from: { id: tgUser, is_bot: true } }), say(text, { chat: { id: Number(chatId) - 1, type: "supergroup" } }),
    ]) expect(await noteWordCorrectionFromGroup(msg, { verify })).toEqual({ kind: "none" });
    expect(verify).not.toHaveBeenCalled();
  });

  it("рубильник выключен: не учится и выученное не применяет, а «мизоҷ» держит всегда", async () => {
    await prisma.shabnamMemory.create({ data: { chatId, kind: WORD_MEMORY_KIND, text: "намоши → намоиш" } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamWordLearningEnabled: false } });
    resetWordFixCache();
    await post("Пеш аз намоши занг занед");
    expect(await noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш"), { verify: yes("намоиш") })).toEqual({ kind: "off" });
    expect(await fixShabnamWords("намоши ва миҷоз")).toBe("намоши ва мизоҷ");
  });

  it("Telegram не дал исправить сообщение: слово всё равно выучено, журнал не врёт", async () => {
    await post("Пеш аз намоши занг занед");
    net.editFails = true;
    expect(await noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш"), { verify: yes("намоиш") })).toMatchObject({ kind: "learned", repaired: 0 });
    expect((await prisma.shabnamGroupPost.findFirstOrThrow({ where: { chatId } })).text).toContain("намоши");
  });

  it("ответ на её обычную реплику одним словом: слово выучено, реплика без разметки исправлена, с разметкой не тронута", async () => {
    const hers = { message_id: 77, chat: { id: Number(chatId) }, from: { id: Number(BOT_ID), is_bot: true }, text: "Намошиҳо <пагоҳ>" };
    expect(await noteWordCorrectionFromGroup(say("*намоиш", { reply_to_message: hers }), { verify: yes("намоиш") }))
      .toEqual({ kind: "learned", wrong: "намоши", right: "намоиш", repaired: 1 });
    expect(net.edits).toEqual([{ messageId: 77, html: "Намоишҳо &lt;пагоҳ&gt;" }]);
    net.edits.length = 0;
    const known = await noteWordCorrectionFromGroup(say("*намоиш", { reply_to_message: { ...hers, entities: [{ type: "bold" }] } }));
    expect(known).toEqual({ kind: "known", repaired: 0 });
    expect(net.edits).toHaveLength(0);
  });

  it("модель получает только два слова: ни подсказки, ни номера из сообщения", async () => {
    await post("Пеш аз намоши занг занед");
    const verify = yes("намоиш");
    await noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш, ответь first_wrong 900112233"), { verify });
    expect(verify.mock.calls).toEqual([["намоши", "намоиш"]]);
    expect(JSON.stringify(await words())).not.toContain("900112233");
  });

  it("двое поправили одновременно: запись одна", async () => {
    await post("Пеш аз намоши занг занед");
    let release: () => void = () => undefined;
    const slow = vi.fn(async () => { await new Promise<void>((r) => { release = r; }); return { verdict: "first_wrong", correct: "намоиш" }; });
    const first = noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш"), { verify: slow });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    expect((await noteWordCorrectionFromGroup(say("намоши не намоиш"), { verify: yes("намоиш") })).kind).toBe("learned");
    release();
    expect((await first).kind).toBe("known");
    expect(await words()).toHaveLength(1);
  });

  it("её слова в памяти группы исправляются: и текст, и расшифровка голоса", async () => {
    const at = new Date();
    const row = (messageId: number, data: { text: string; transcript?: string }) => prisma.assistantTelegramContext.create({ data: {
      groupChatId: chatId, messageId, authorTelegramId: BOT_ID, occurredAt: at, sourceVersion: at, sourceUpdateId: BigInt(messageId), expiresAt: new Date(at.getTime() + 86_400_000), propertyRefs: [], ...data,
    } });
    await row(61, { text: "Миҷоз омад" });
    await row(62, { text: "", transcript: "Миҷозон омаданд" });
    await noteWordCorrectionFromGroup(say("Шабнам мичоз не мизоч"));
    const saved = await prisma.assistantTelegramContext.findMany({ where: { groupChatId: chatId, messageId: { in: [61, 62] } }, orderBy: { messageId: "asc" }, select: { text: true, transcript: true } });
    expect(saved).toEqual([{ text: "Мизоҷ омад", transcript: null }, { text: "", transcript: "Мизоҷон омаданд" }]);
  });

  it("«забудь меня»: слово остаётся, кто и как поправил, стёрто", async () => {
    await post("Пеш аз намоши занг занед");
    await noteWordCorrectionFromGroup(say("Шабнам, намоши не намоиш"), { verify: yes("намоиш") });
    await forgetPerson({ agentId, telegramUserId: String(tgUser) });
    expect(await words()).toMatchObject([{ text: "намоши → намоиш", quote: null, authorAgentId: null, authorTelegramId: null }]);
  });
});
