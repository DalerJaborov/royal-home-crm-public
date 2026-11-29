import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import * as gemini from "../src/ai/geminiClient.js";
import {
  LIVE_COOLDOWN_MS, LIVE_MAX_IN_A_ROW, LIVE_MAX_PER_DAY, claimLiveSlot, considerLiveChime, resetLiveStreaksForTests,
} from "../src/telegram/assistantGroupLive.js";

vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: vi.fn(),
}));

const unique = randomInt(100_000, 900_000);
const chatId = String(-970_000_000 - unique);
// 15:00 по Душанбе (10:00 UTC): рабочее время.
const noon = new Date("2026-11-25T10:00:00Z");
let agentId = "";
let settingsBefore: { shabnamGroupLiveEnabled: boolean; shabnamGroupLiveShadowEnabled: boolean; shabnamGroupUnaddressedEnabled: boolean } | null = null;
const callGemini = vi.mocked(gemini.callGemini);

const input = (text = "Всем доброе утро, коллеги!") => ({
  chatId, messageId: 5, text, fromTelegramId: 970_000_000 + unique, isBot: false, isForwarded: false, senderIsChat: false,
});

async function resetGroup(data: Record<string, unknown> = {}) {
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: agentId, contextEnabledAt: new Date(), ...data } });
}

beforeAll(async () => {
  agentId = (await prisma.agent.create({ data: { fullName: "Живая тест", phone: `+992970${unique}` } })).id;
  settingsBefore = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamGroupLiveEnabled: true, shabnamGroupLiveShadowEnabled: true, shabnamGroupUnaddressedEnabled: true } });
});

beforeEach(async () => {
  callGemini.mockReset();
  resetLiveStreaksForTests();
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupLiveEnabled: true, shabnamGroupLiveShadowEnabled: false, shabnamGroupUnaddressedEnabled: true } });
  await resetGroup();
});

afterAll(async () => {
  if (settingsBefore) await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await prisma.agent.delete({ where: { id: agentId } }).catch(() => {});
});

describe("живая беседа в группе", () => {
  // Владелец 28.11.2026: лимитов в час нет, только пауза против дубля и аварийный потолок в сутки.
  it("занимает место атомарно: перерыв против дубля, часового потолка нет", async () => {
    expect(await claimLiveSlot(chatId, noon)).toBe(true);
    expect(await claimLiveSlot(chatId, new Date(noon.getTime() + LIVE_COOLDOWN_MS - 1000))).toBe(false); // перерыв не прошёл
    let t = noon.getTime();
    for (let i = 0; i < 10; i++) {
      t += LIVE_COOLDOWN_MS + 1000;
      expect(await claimLiveSlot(chatId, new Date(t))).toBe(true);
    }
  });

  it("аварийный потолок в сутки по Душанбе: дальше нет, наутро снова можно", async () => {
    await resetGroup({ liveDayKey: "2026-11-25", liveDayCount: LIVE_MAX_PER_DAY - 1 });
    const evening = new Date("2026-11-25T15:00:00Z"); // 20:00 по Душанбе
    expect(await claimLiveSlot(chatId, evening)).toBe(true);
    expect(await claimLiveSlot(chatId, new Date(evening.getTime() + LIVE_COOLDOWN_MS + 1000))).toBe(false);
    expect(await claimLiveSlot(chatId, new Date("2026-11-25T19:10:00Z"))).toBe(true); // 00:10 следующих суток
  });

  it("ночью тоже отвечает: ночной тишины нет (владелец 28.11.2026)", async () => {
    callGemini.mockResolvedValue({ join: true, reply: "Доброй ночи!" });
    expect(await considerLiveChime(input("Всем доброй ночи"), vi.fn(async () => true), new Date("2026-11-25T18:00:00Z")))
      .toEqual({ kind: "send", reply: "Доброй ночи!" });
  });

  it("не больше трёх реплик подряд и один текст не повторяется", async () => {
    const deliver = vi.fn(async () => true);
    let t = noon.getTime();
    const replies = ["Отлично!", "Здорово!", "Молодцы!", "Супер!"];
    for (let i = 0; i < LIVE_MAX_IN_A_ROW; i++) {
      callGemini.mockResolvedValueOnce({ join: true, reply: replies[i] });
      expect((await considerLiveChime(input(`Сообщение ${i}`), deliver, new Date(t))).kind).toBe("send");
      t += LIVE_COOLDOWN_MS + 1000;
    }
    // В паузе «помолчи»-проверка (28.11) зовёт модель коротким вопросом; здесь никто не просит замолчать.
    callGemini.mockResolvedValue({ quiet: false, quietMinutes: 0 });
    expect(await considerLiveChime(input("Ещё одно"), deliver, new Date(t))).toEqual({ kind: "skip", reason: "in-a-row" });
    t += LIVE_COOLDOWN_MS + 1000;
    callGemini.mockResolvedValueOnce({ join: true, reply: "Отлично!" });
    expect(await considerLiveChime(input("И ещё"), deliver, new Date(t))).toEqual({ kind: "skip", reason: "repeat" });
    expect(deliver).toHaveBeenCalledTimes(LIVE_MAX_IN_A_ROW);
  });

  it("«помолчи» не даёт занять место", async () => {
    await resetGroup({ proactiveMutedUntil: new Date(noon.getTime() + 10 * 60_000) });
    expect(await claimLiveSlot(chatId, noon)).toBe(false);
  });

  it("модель решила вступить: реплика уходит один раз", async () => {
    callGemini.mockResolvedValue({ join: true, reply: "Доброе утро, хорошего дня!" });
    const deliver = vi.fn(async () => true);
    expect(await considerLiveChime(input(), deliver, noon)).toEqual({ kind: "send", reply: "Доброе утро, хорошего дня!" });
    expect(deliver).toHaveBeenCalledOnce();
    // Сразу следующее сообщение: перерыв, модель даже не зовётся.
    callGemini.mockClear();
    callGemini.mockResolvedValue({ quiet: false, quietMinutes: 0 });
    expect(await considerLiveChime(input("И вам!"), deliver, new Date(noon.getTime() + 30_000))).toEqual({ kind: "skip", reason: "cooldown" });
    // Решать о реплике модель не зовётся; допустима только короткая проверка «просят ли замолчать».
    expect(callGemini.mock.calls.every(([arg]) => (arg as { endpoint?: string }).endpoint === "assistant-group-quiet")).toBe(true);
  });

  it("режимы «помогает» и «слушает», запретная тема, выключатель: модель не зовётся", async () => {
    const deliver = vi.fn(async () => true);
    for (const chatMode of ["HELP", "LISTEN"]) {
      await resetGroup({ chatMode });
      expect(await considerLiveChime(input(), deliver, noon)).toEqual({ kind: "skip", reason: "mode" });
    }
    await resetGroup();
    expect(await considerLiveChime(input("Опять штраф, надоело"), deliver, noon)).toEqual({ kind: "skip", reason: "topic" });
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupLiveEnabled: false } });
    expect(await considerLiveChime(input(), deliver, noon)).toEqual({ kind: "skip", reason: "switch-off" });
    expect(callGemini).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("пробный режим: решение записано, в группу ничего не уходит и место не занято", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupLiveShadowEnabled: true } });
    callGemini.mockResolvedValue({ join: true, reply: "Доброе утро!" });
    const deliver = vi.fn(async () => true);
    expect(await considerLiveChime(input(), deliver, noon)).toEqual({ kind: "shadow", reply: "Доброе утро!" });
    expect(deliver).not.toHaveBeenCalled();
    expect((await prisma.assistantTelegramGroup.findUniqueOrThrow({ where: { chatId } })).liveWindowCount).toBe(0);
  });

  it("группа без памяти: молчит, модель не зовётся", async () => {
    await resetGroup({ contextEnabledAt: null });
    expect(await considerLiveChime(input(), vi.fn(async () => true), noon)).toEqual({ kind: "skip", reason: "no-memory" });
    expect(callGemini).not.toHaveBeenCalled();
  });

  it("недавний спор в окне: «хорошего вечера» не получает ответа", async () => {
    await prisma.assistantTelegramContext.create({ data: {
      groupChatId: chatId, messageId: 1, text: "Опять штраф за опоздание, надоело", occurredAt: new Date(noon.getTime() - 60_000),
      expiresAt: new Date(noon.getTime() + 86_400_000), authorTelegramId: "1", authorAgentId: null,
      sourceVersion: noon, sourceUpdateId: BigInt(unique), propertyRefs: [],
    } });
    callGemini.mockResolvedValue({ join: true, reply: "Хорошего вечера!" });
    const outcome = await considerLiveChime(input("Всем хорошего вечера"), vi.fn(async () => true), noon);
    expect(outcome).toEqual({ kind: "skip", reason: "topic-window" });
    expect(callGemini).not.toHaveBeenCalled();
    await prisma.assistantTelegramContext.deleteMany({ where: { groupChatId: chatId } });
  });

  // Ревью 26.11.2026: рубильник «отвечает без обращения» выключен — живая реплика тоже молчит.
  it("рубильник «отвечает без обращения» выключен: живая беседа молчит, модель не зовётся", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupUnaddressedEnabled: false } });
    const deliver = vi.fn(async () => true);
    expect(await considerLiveChime(input(), deliver, noon)).toEqual({ kind: "skip", reason: "unaddressed-off" });
    expect(callGemini).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("ответ человека человеку: живая реплика не вмешивается", async () => {
    callGemini.mockResolvedValue({ join: true, reply: "Доброе утро!" });
    const deliver = vi.fn(async () => true);
    expect(await considerLiveChime({ ...input(), replyToOtherHuman: true }, deliver, noon)).toEqual({ kind: "skip", reason: "reply-to-human" });
    expect(callGemini).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("не человек, пересланное, команда: пропуск без модели", async () => {
    const deliver = vi.fn(async () => true);
    expect(await considerLiveChime({ ...input(), isBot: true }, deliver, noon)).toMatchObject({ kind: "skip" });
    expect(await considerLiveChime({ ...input(), isForwarded: true }, deliver, noon)).toMatchObject({ kind: "skip" });
    expect(await considerLiveChime(input("/start"), deliver, noon)).toMatchObject({ kind: "skip" });
    expect(callGemini).not.toHaveBeenCalled();
  });
});
