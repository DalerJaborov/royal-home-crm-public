import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramIncomingMessage } from "../src/telegram/api.js";
import { enterChatSeries, resetPacingForTests } from "../src/lib/shabnamPacing.js";
import { assistantGroupFixture } from "./helpers/assistantGroupFixture.js";

// Ревью 30.11.2026, блокер B1: «спасибо» в группе ждало реакцию 2–10 с ВНУТРИ разбора сообщения (цепочка чата), и
// всё следующее в этой группе — «стоп», «помолчи», рабочие вопросы — стояло за ним (в поллере — все чаты пачки).
// Здесь настоящий адаптер группы и НАСТОЯЩИЙ таймер реакции (pacingTimerStub), время — fake timers: разбор
// сообщения обязан закончиться, не сдвинув часы ни на миллисекунду.

const botReply: TelegramIncomingMessage = {
  chat: { id: -100, type: "supergroup" }, message_id: 8,
  from: { id: 99, is_bot: true, username: "fixture_bot" },
  voice: { file_id: "bot-answer", duration: 13 },
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  resetPacingForTests();
});
afterEach(() => {
  resetPacingForTests();
  vi.useRealTimers();
});

describe("B1: реакция в группе не держит очередь", () => {
  it("«Раҳмат!» разобрано сразу, реакция уходит таймером через 2–10 с", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    expect(await f.send("Раҳмат!", { reply_to_message: botReply })).toBe(true);
    // Разбор закончился, часы не двигались: реакция ещё ждёт.
    expect(f.reaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.reaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8_001);
    expect(f.reaction).toHaveBeenCalledExactlyOnceWith("-100", 10, "👍");
  });

  it("пять «спасибо» подряд не задерживают шестое сообщение: оно разбирается сразу", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    for (let id = 20; id < 25; id++) {
      expect(await f.send("Спасибо большое! 🙏", { reply_to_message: botReply, message_id: id })).toBe(true);
    }
    expect(await f.send("/assistant_quiet", { message_id: 30 })).toBe(true);
    expect(f.reaction).not.toHaveBeenCalled();
  });

  it("«помолчи» после «спасибо»: ждущая реакция снимается и не уходит", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    await f.send("Раҳмат!", { reply_to_message: botReply });
    await f.send("/assistant_quiet", { message_id: 31 });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(f.reaction).not.toHaveBeenCalled();
  });

  it("Telegram отказал в реакции («unavailable»): словесный ответ приходит из таймера, а не держит разбор", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    f.reaction.mockResolvedValue("unavailable");
    await f.send("Раҳмат!", { reply_to_message: botReply });
    expect(f.plain).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.plain.mock.calls).toEqual([["-100", "марҳамат 🙂", 10]]);
  });

  it.each([["Раҳмат!", "Ҳар вақт 🙂"], ["Спасибо!", "Обращайтесь 🙂"]])(
    "переписка выключена: ответ вместо реакции прежний (%s)", async (words, expected) => {
      const f = assistantGroupFixture({ timerReactions: true });
      f.setSwitch("shabnamCasualChatEnabled", false);
      f.reaction.mockResolvedValue("unavailable");
      await f.send(words, { reply_to_message: botReply });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.plain.mock.calls).toEqual([["-100", expected, 10]]);
    });

  it("«uncertain» — без словесного ответа (как раньше)", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    f.reaction.mockResolvedValue("uncertain");
    await f.send("Спасибо!", { reply_to_message: botReply });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.reaction).toHaveBeenCalledOnce();
    expect(f.plain).not.toHaveBeenCalled();
  });
});

// Повторное ревью 30.11.2026, N-B1: автоответ по объекту («ОБ-1234 сколько?» без обращения) идёт В ОЧЕРЕДИ группы.
// С темпом он входил в очередь серий чата и ждал чужую серию до 120 с — вместе с ним стояла вся группа, и «стоп» тоже.
// Здесь очередь серий НАСТОЯЩАЯ (pacingSeriesStub), чужая серия держит чат, часы почти не двигаются.
describe("N-B1: одиночный автоответ по объекту не ждёт чужую серию", () => {
  it("серия чата занята — ответ по объекту уходит сразу, разбор не стоит", async () => {
    const leave = await enterChatSeries("-100");
    try {
      const f = assistantGroupFixture({ liveSeries: true });
      let handled: boolean | undefined;
      void f.send("Какая цена у ОБ-123?").then((value) => { handled = value; });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(handled).toBe(true);
      expect(f.html).toHaveBeenCalledOnce();
    } finally {
      leave();
    }
  });
});

// N22: реакция на ответ мозга (sendTurnResult) ставится таймером 2–10 с и не идёт раньше текста ответа.
describe("N22: реакция на ответ мозга — таймером, не сразу", () => {
  it("ответ с [реакция: 👍] — текст уходит, реакция ждёт 2–10 с", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    f.run.mockResolvedValue({ ok: true, reply: "[реакция: 👍] Готово, записала." });
    expect(await f.send("@fixture_bot запиши, что показ перенесли")).toBe(true);
    expect(f.html.mock.calls.length + f.plain.mock.calls.length).toBeGreaterThan(0);
    expect(f.reaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.reaction).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8_001);
    expect(f.reaction).toHaveBeenCalledExactlyOnceWith("-100", 10, "👍");
  });
});

// N18: фоновая реакция («спасибо» без обращения) перепроверяет тишину перед отправкой: группа замолчала в базе
// (другой процесс), пока реакция ждала 2–10 с, — реакция не уходит.
describe("N18: фоновая реакция отменяется тишиной, наступившей за время ожидания", () => {
  it("без тишины фоновая 👍 уходит по таймеру", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    f.setContext(true);
    expect(await f.send("Спасибо!")).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.reaction).toHaveBeenCalledExactlyOnceWith("-100", 10, "👍");
  });
  it("тишина записана в базу, пока реакция ждала, — реакция не уходит", async () => {
    const f = assistantGroupFixture({ timerReactions: true });
    f.setContext(true);
    expect(await f.send("Спасибо!")).toBe(true);
    f.muteInDb(30 * 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.reaction).not.toHaveBeenCalled();
  });
});
