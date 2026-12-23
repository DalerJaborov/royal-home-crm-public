import { randomInt } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as tg from "../src/telegram/api.js";
import * as voice from "../src/telegram/assistantVoice.js";
import { postToTeamGroup, reactInTeamGroup } from "../src/lib/shabnamRoles/groupDoor.js";
import { DEFAULT_PACING, PACING_OFF, pendingReactionCount, resetPacingForTests } from "../src/lib/shabnamPacing.js";
// Дверь группы молчит в тихие часы (22.12.2026): проверки двери — в рабочее время, не по часам машины.
const DAYTIME = new Date("2026-12-22T06:00:00Z");

// Человеческий темп на двери группы команды (30.11.2026): серия вперемешку (текст, голос, стикер, гифка), пауза и
// «печатает…» между ними, «печатает…» 2–4 с перед самостоятельным постом, реакция уходит таймером.

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: vi.fn(async () => ({ message_id: 501 })),
  sendStickerById: vi.fn(async () => ({ message_id: 502 })),
  sendAnimationByUrl: vi.fn(async () => ({ message_id: 503 })),
  sendPhotoBuffer: vi.fn(async () => ({ message_id: 504 })),
  sendChatAction: vi.fn(async () => undefined),
  setMessageReaction: vi.fn(async () => "sent"),
}));
vi.mock("../src/telegram/assistantVoice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/assistantVoice.js")>()),
  sendAssistantVoiceReply: vi.fn(async () => true),
}));

const unique = randomInt(100_000, 900_000);
const chatId = String(-960_000_000 - unique);
let agentId = "";
let before: Record<string, unknown> | null = null;
const calls: string[] = [];
const sleeps: number[] = [];
const sleep = async (ms: number) => { sleeps.push(ms); };

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Темп тест", phone: `+992960${unique}` } })).id;
  before = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamTeamGroupChatId: true } });
  await prisma.settings.upsert({ where: { id: "singleton" }, create: { id: "singleton" }, update: {} });
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date(0) } });
});
afterAll(async () => {
  await prisma.shabnamGroupPost.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  if (before) await prisma.settings.update({ where: { id: "singleton" }, data: before });
  await prisma.agent.deleteMany({ where: { id: agentId } });
});
beforeEach(() => {
  calls.length = 0; sleeps.length = 0;
  resetPacingForTests();
  vi.mocked(tg.sendHtmlMessage).mockImplementation(async () => { calls.push("text"); return { message_id: 501 }; });
  vi.mocked(tg.sendStickerById).mockImplementation(async () => { calls.push("sticker"); return { message_id: 502 }; });
  vi.mocked(tg.sendAnimationByUrl).mockImplementation(async () => { calls.push("gif"); return { message_id: 503 }; });
  vi.mocked(voice.sendAssistantVoiceReply).mockImplementation(async () => { calls.push("voice"); return true; });
  vi.mocked(tg.sendChatAction).mockClear();
});

describe("серия на двери группы", () => {
  it("текст, голос, стикер, гифка, текст вперемешку: порядок сохранён, между сообщениями пауза, «печатает…» нужного вида", async () => {
    const status = await postToTeamGroup({
      kind: "life_text", dedupKey: `pace:${unique}:1`, html: "Дустон, доброе утро 🙂", voiceText: "Доброе утро, дустон", stickerFileId: "STK1",
      followups: [{ kind: "gif", animationUrl: "https://media.giphy.com/x.mp4" }, { kind: "text", html: "А вечером чай?" }],
      pacing: DEFAULT_PACING, pacingRand: () => 0.5, pacingSleep: sleep,
    }, DAYTIME);
    expect(status).toBe("sent");
    expect(calls).toEqual(["text", "voice", "sticker", "gif", "text"]);
    // 2–4 секунды «печатает…» перед первым + 4 паузы между пятью сообщениями, каждая 2–7 секунд.
    const total = sleeps.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(3_000 + 4 * 2_000);
    expect(total).toBeLessThanOrEqual(3_000 + 4 * 9_000);
    const actions = vi.mocked(tg.sendChatAction).mock.calls.map((c) => c[2]);
    expect(actions).toContain("typing");
    expect(actions).toContain("record_voice");
    expect(actions).toContain("choose_sticker");
  });
  it("темп выключен — серия уходит сразу, без пауз", async () => {
    await postToTeamGroup({
      kind: "life_text", dedupKey: `pace:${unique}:2`, html: "Привет", stickerFileId: "STK1", followups: [{ kind: "text", html: "Ещё одно" }],
      pacing: PACING_OFF, pacingSleep: sleep,
    }, DAYTIME);
    expect(calls).toEqual(["text", "sticker", "text"]);
    expect(sleeps).toEqual([]);
  });
  it("телефон и ложное «отправила» в дополнительном сообщении серии блокируют всю серию: ничего не уходит", async () => {
    expect(await postToTeamGroup({ kind: "life_text", dedupKey: `pace:${unique}:3`, html: "Привет", followups: [{ kind: "text", html: "Звоните 93 123 45 67" }], pacing: PACING_OFF }, DAYTIME)).toBe("blocked");
    expect(await postToTeamGroup({ kind: "life_text", dedupKey: `pace:${unique}:4`, html: "Привет", followups: [{ kind: "text", html: "Всё отправила в чат" }], pacing: PACING_OFF }, DAYTIME)).toBe("blocked");
    expect(calls).toEqual([]);
  });
  it("реакция на двери: уходит не сразу, а таймером (в боевом режиме 2–10 с)", async () => {
    // В тестах темп по умолчанию выключен (tests/setup.ts), поэтому проверяем сам механизм прямым вызовом с темпом.
    const { reactPaced } = await import("../src/lib/shabnamPacing.js");
    vi.useFakeTimers();
    try {
      const send = vi.fn(async () => undefined);
      await reactPaced(chatId, 77, "🔥", { cfg: DEFAULT_PACING, rand: () => 0, send });
      expect(send).not.toHaveBeenCalled();
      expect(pendingReactionCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(send).toHaveBeenCalledWith(chatId, 77, "🔥");
    } finally { vi.useRealTimers(); }
    // Дверь с выключенным в тестах темпом отдаёт реакцию сразу и по-прежнему возвращает «sent».
    expect(await reactInTeamGroup(78, "👍")).toBe("sent");
    expect(tg.setMessageReaction).toHaveBeenCalledWith(chatId, 78, "👍");
  });

  describe("боевой режим: темп из настроек, как на сайте (ревью 30.11.2026, п. 5)", () => {
    // tests/setup.ts выключает темп для всех тестов (__rhPacingSleep). Здесь он снят: дверь читает настройки сама,
    // реакция живёт на настоящем таймере (fake timers), без параметров «cfg» и подмен модуля.
    let saved: typeof globalThis.__rhPacingSleep;
    // Таймер сработал — дальше настоящий запрос в базу (тишина группы): ждём его настоящим временем.
    const until = async (cond: () => boolean) => {
      const end = Date.now() + 5_000;
      while (!cond() && Date.now() < end) await new Promise((resolve) => setImmediate(resolve));
    };
    beforeEach(async () => {
      saved = globalThis.__rhPacingSleep;
      globalThis.__rhPacingSleep = undefined;
      await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamHumanPacingEnabled: true } });
      await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { proactiveMutedUntil: null } });
      vi.mocked(tg.setMessageReaction).mockClear();
      resetPacingForTests();
    });
    afterEach(async () => {
      vi.useRealTimers();
      globalThis.__rhPacingSleep = saved;
      resetPacingForTests();
      await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { proactiveMutedUntil: null } });
    });

    it("реакция «жизни»: не раньше 2 с, итог доставки приходит в журнал «жизни» (успех и отказ Telegram)", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const settled: string[] = [];
      expect(await reactInTeamGroup(90, "👍", new Date(), (r) => { settled.push(r); })).toBe("sent");
      expect(tg.setMessageReaction).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      await until(() => settled.length === 1);
      expect(tg.setMessageReaction).toHaveBeenCalledWith(chatId, 90, "👍");
      vi.mocked(tg.setMessageReaction).mockResolvedValueOnce("unavailable");
      await reactInTeamGroup(91, "👍", new Date(), (r) => { settled.push(r); });
      await vi.advanceTimersByTimeAsync(10_500);
      await until(() => settled.length === 2);
      expect(settled).toEqual(["sent", "failed"]);
    });

    it("группа замолчала, пока реакция ждала таймера: реакция не уходит, журнал узнаёт «muted»", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const settled: string[] = [];
      await reactInTeamGroup(92, "🔥", new Date(), (r) => { settled.push(r); });
      await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { proactiveMutedUntil: new Date(Date.now() + 30 * 60_000) } });
      await vi.advanceTimersByTimeAsync(10_500);
      await until(() => settled.length === 1);
      expect(tg.setMessageReaction).not.toHaveBeenCalled();
      expect(settled).toEqual(["muted"]);
    });
  });
});
