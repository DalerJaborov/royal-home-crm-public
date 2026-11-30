import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as tg from "../src/telegram/api.js";
import {
  DEFAULT_PACING, gapBetweenMs, isLiveSpeech, normalizePacing, pauseBeforeMs, reactPaced, reactionDelayMs,
  resetPacingForTests, runPacedSeries, splitLiveSpeech, splitVoiceSpeech, tidyPart, PACING_OFF,
} from "../src/lib/shabnamPacing.js";
import { sendAssistantReply } from "../src/telegram/assistantDelivery.js";

// Человеческий темп Шабнам (30.11.2026): диапазоны задержек, порядок, дедуп, разрезание, «печатает…».
// Время в тестах нулевое: сон подменяется параметром, таймеры реакций — fake timers.

vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: vi.fn(async () => ({ message_id: 1 })),
  sendMessage: vi.fn(async () => ({ message_id: 1 })),
  sendChatAction: vi.fn(async () => undefined),
  setMessageReaction: vi.fn(async () => "sent"),
}));

const html = vi.mocked(tg.sendHtmlMessage);
const action = vi.mocked(tg.sendChatAction);
const react = vi.mocked(tg.setMessageReaction);
const rands = (n: number) => Array.from({ length: n }, () => Math.random());

beforeEach(() => { html.mockClear(); action.mockClear(); react.mockClear(); resetPacingForTests(); });
afterEach(() => { vi.useRealTimers(); resetPacingForTests(); });

describe("диапазоны задержек", () => {
  it("реакция: от 2 до 10 секунд на любом случайном числе, пол 2 секунды не пробивается настройкой", () => {
    for (const r of rands(500)) {
      const ms = reactionDelayMs(DEFAULT_PACING, () => r);
      expect(ms).toBeGreaterThanOrEqual(2_000);
      expect(ms).toBeLessThanOrEqual(10_000);
    }
    expect(reactionDelayMs(DEFAULT_PACING, () => 0)).toBe(2_000);
    expect(reactionDelayMs(DEFAULT_PACING, () => 1)).toBe(10_000);
    // Поставили в настройках 0 секунд — всё равно не быстрее двух.
    expect(normalizePacing({ shabnamPacingReactionMinSec: 0, shabnamPacingReactionMaxSec: 0 }).reactionMinMs).toBe(2_000);
    expect(reactionDelayMs(normalizePacing({ shabnamPacingReactionMinSec: 0, shabnamPacingReactionMaxSec: 1 }), () => 0)).toBeGreaterThanOrEqual(2_000);
  });
  it("пауза между сообщениями: короткое предыдущее — 2–7 секунд, длинное — дольше, но до 9", () => {
    for (const r of rands(500)) {
      const short = pauseBeforeMs(DEFAULT_PACING, 40, () => r);
      expect(short).toBeGreaterThanOrEqual(2_000);
      expect(short).toBeLessThanOrEqual(7_000);
      const long = pauseBeforeMs(DEFAULT_PACING, 400, () => r);
      expect(long).toBeGreaterThanOrEqual(2_000);
      expect(long).toBeLessThanOrEqual(9_000);
    }
    expect(pauseBeforeMs(DEFAULT_PACING, 400, () => 0)).toBeGreaterThan(pauseBeforeMs(DEFAULT_PACING, 40, () => 0));
  });
  it("голос после голоса: 3–7 секунд; фото/видео/стикер/гифка перед текстом — обычные 2–7", () => {
    for (const r of rands(300)) {
      const v = gapBetweenMs(DEFAULT_PACING, "voice", "voice", 100, () => r);
      expect(v).toBeGreaterThanOrEqual(3_000);
      expect(v).toBeLessThanOrEqual(7_000);
      const m = gapBetweenMs(DEFAULT_PACING, "photo", "text", 0, () => r);
      expect(m).toBeGreaterThanOrEqual(2_000);
      expect(m).toBeLessThanOrEqual(7_000);
    }
  });
});

describe("серия: порядок, «печатает…», пауза", () => {
  const steps = (log: string[]) => (["text", "voice", "photo", "sticker", "gif", "video"] as const).map((kind) => ({
    kind, chars: 50, send: async () => { log.push(kind); return kind; },
  }));

  it("шаги идут по порядку; между ними пауза и «печатает…» нужного вида (голос — record_voice, фото — upload_photo)", async () => {
    const log: string[] = [];
    const sleeps: number[] = [];
    const out = await runPacedSeries(steps(log), { chatId: "-1", cfg: DEFAULT_PACING, rand: () => 0.5, sleep: async (ms) => { sleeps.push(ms); } });
    expect(out).toEqual(["text", "voice", "photo", "sticker", "gif", "video"]);
    expect(log).toEqual(out);
    // Перед первым — без задержки; перед каждым следующим — пауза 2–9 с (разбита на куски по 4 с для «печатает…»).
    const actions = action.mock.calls.map((c) => c[2]);
    expect(actions.slice(0, 2)).toEqual(["record_voice", "record_voice"]); // голос ждёт 4.5 с: два обновления
    expect(actions).toContain("upload_photo");
    expect(actions).toContain("choose_sticker");
    expect(actions).toContain("upload_video");
    expect(sleeps.length).toBeGreaterThanOrEqual(5);
    expect(sleeps.every((ms) => ms > 0 && ms <= 4_000)).toBe(true);
    // Сумма пауз: 5 промежутков по 2–7 с.
    const total = sleeps.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(5 * 2_000);
    expect(total).toBeLessThanOrEqual(5 * 7_000);
  });
  it("срочное и выключенный темп — без пауз и без «печатает…»", async () => {
    for (const opts of [{ urgent: true, cfg: DEFAULT_PACING }, { cfg: PACING_OFF }]) {
      const sleeps: number[] = [];
      await runPacedSeries(steps([]), { chatId: "-1", ...opts, sleep: async (ms) => { sleeps.push(ms); } });
      expect(sleeps).toEqual([]);
    }
    expect(action).not.toHaveBeenCalled();
  });
  it("самостоятельный пост: перед первым сообщением «печатает…» 2–4 секунды", async () => {
    const sleeps: number[] = [];
    await runPacedSeries([{ kind: "text", send: async () => 1 }], { chatId: "-1", cfg: DEFAULT_PACING, rand: () => 0.5, firstDelayMs: [2_000, 4_000], sleep: async (ms) => { sleeps.push(ms); } });
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(3_000);
    expect(action).toHaveBeenCalled();
  });
});

describe("реакции: через 2–10 секунд, не блокируя, без дублей", () => {
  it("не уходит раньше двух секунд, уходит до десяти; поток не ждёт", async () => {
    vi.useFakeTimers();
    const sent: Array<[string, number, string]> = [];
    const send = async (c: string, m: number, e: string) => { sent.push([c, m, e]); };
    const started = Date.now();
    const status = await reactPaced("-5", 10, "👍", { cfg: DEFAULT_PACING, rand: () => 0, send, now: () => started });
    expect(status).toBe("scheduled");
    await vi.advanceTimersByTimeAsync(1_900);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([["-5", 10, "👍"]]);
  });
  it("потолок десять секунд даже при максимальном случайном числе", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    await reactPaced("-6", 11, "🔥", { cfg: DEFAULT_PACING, rand: () => 1, send: async (_c, m) => { sent.push(m); } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toEqual([11]);
  });
  it("дубль: вторая реакция на то же сообщение, пока первая ждёт, заменяет эмодзи, уходит одна", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const send = async (_c: string, _m: number, e: string) => { sent.push(e); };
    expect(await reactPaced("-7", 12, "👍", { cfg: DEFAULT_PACING, rand: () => 0, send })).toBe("scheduled");
    expect(await reactPaced("-7", 12, "🔥", { cfg: DEFAULT_PACING, rand: () => 0, send })).toBe("duplicate");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sent).toEqual(["🔥"]);
  });
  it("порядок в одном чате сохраняется: вторая реакция не обгоняет первую", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const send = async (_c: string, m: number) => { sent.push(m); };
    const r = [1, 0]; // первой выпала долгая задержка, второй короткая
    await reactPaced("-8", 20, "👍", { cfg: DEFAULT_PACING, rand: () => r.shift()!, send });
    await reactPaced("-8", 21, "👍", { cfg: DEFAULT_PACING, rand: () => r.shift()!, send });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sent).toEqual([20, 21]);
  });
  it("выключенный темп и срочное — сразу; итог доставки приходит в onDelivered уже из таймера", async () => {
    const sent: number[] = [];
    const send = async (_c: string, m: number) => { sent.push(m); return "sent"; };
    expect(await reactPaced("-9", 30, "👍", { cfg: PACING_OFF, send })).toBe("immediate");
    expect(await reactPaced("-9", 31, "👍", { cfg: DEFAULT_PACING, urgent: true, send })).toBe("immediate");
    expect(sent).toEqual([30, 31]);
    vi.useFakeTimers();
    const results: unknown[] = [];
    expect(await reactPaced("-9", 32, "👍", { cfg: DEFAULT_PACING, rand: () => 0.5, send: async () => "unavailable", onDelivered: (d) => { results.push(d); } })).toBe("scheduled");
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_999);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(results).toEqual(["unavailable"]);
  });
});

const CHATTY = "Ой, дустон, какой сегодня насыщенный день получился. Утром столько всего навалилось, а к обеду всё как-то само собой встало на свои места, и это очень радует. Кажется, команда наконец поймала хороший ритм, и это видно по настроению в группе.\n\nА вечером, пожалуй, стоит всем вместе выдохнуть и отметить маленькие победы. 🎉";

describe("разрезание живой речи", () => {
  it("длинная живая речь режется на 2–5 коротких частей; слова целые; смайлик короткой части в конце без точки (30.11.2026); «—» нет", () => {
    const parts = splitLiveSpeech(`${CHATTY} Потрудились — молодцы 😊`);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.length).toBeLessThanOrEqual(5);
    const original = CHATTY.replace(/\s+/gu, " ");
    for (const part of parts) {
      expect(part).not.toContain("—");
      expect(/[.]\s*[\p{Extended_Pictographic}]$|[\p{Extended_Pictographic}]\s*[.]$/u.test(part)).toBe(false);
      for (const word of part.replace(/[\p{Extended_Pictographic}]/gu, "").split(/\s+/u).filter(Boolean)) {
        if (!word.includes(",")) expect(`${original} Потрудились молодцы`).toContain(word.replace(/[.,!?]+$/u, ""));
      }
    }
    expect(parts.some((p) => /[\p{Extended_Pictographic}]$/u.test(p))).toBe(true);
  });
  it("короткое сообщение не режется", () => {
    expect(splitLiveSpeech("Дустон, всем хорошего дня 🙂")).toEqual(["Дустон, всем хорошего дня 🙂"]);
  });
  it("НЕ режутся: список, таблица, код, ссылка, карточка с «метка: значение», markdown-ссылка", () => {
    const filler = "очень длинный пояснительный текст ".repeat(10);
    const samples = [
      `Итоги:\n- первое ${filler}\n- второе ${filler}`,
      `Список:\n1. раз ${filler}\n2. два ${filler}`,
      `| Агент | Показы |\n| Ноза | 5 |\n${filler}`,
      "```\nSELECT * FROM clients;\n```\n" + filler,
      `Смотрите https://example.com/page ${filler}`,
      `Квартира в Сино\nЦена: 50 000\nКомнат: 2\nЭтаж: 5\nПлощадь: 60 ${filler}`,
      `Вот [карточка](/properties/1) ${filler}`,
    ];
    for (const text of samples) {
      expect(isLiveSpeech(text)).toBe(false);
      expect(splitLiveSpeech(text)).toEqual([text]);
    }
  });
  it("tidyPart: в короткой части смайлик в конце, без точки", () => {
    expect(tidyPart("🎉 Всё получилось.")).toBe("Всё получилось 🎉");
    expect(tidyPart("Всё получилось 🎉")).toBe("Всё получилось 🎉");
  });
  it("длинный голосовой текст режется на 2–3 коротких, короткий — нет", () => {
    const long = "Сегодня мы закрыли три показа, и клиенты остались довольны. ".repeat(8).trim();
    const parts = splitVoiceSpeech(long);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.length).toBeLessThanOrEqual(3);
    expect(parts.join(" ").replace(/\s+/gu, " ")).toBe(long);
    expect(splitVoiceSpeech("Коротко: всё хорошо.")).toEqual(["Коротко: всё хорошо."]);
  });
});

describe("отправка ответа: общая дверь доставки", () => {
  const base = { scope: "group" as const, written: [] as string[], pacing: DEFAULT_PACING, pacingRand: () => 0.5 };

  it("длинный живой ответ уходит несколькими сообщениями, между ними пауза и «печатает…»", async () => {
    const sleeps: number[] = [];
    await sendAssistantReply("-100", CHATTY, { ...base, pacingSleep: async (ms) => { sleeps.push(ms); } });
    expect(html.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(html.mock.calls.length).toBeLessThanOrEqual(5);
    expect(sleeps.length).toBeGreaterThanOrEqual(html.mock.calls.length - 1);
    expect(action).toHaveBeenCalled();
    expect(action.mock.calls.every((c) => c[2] === "typing")).toBe(true);
  });
  it("структурный ответ, ответ со ссылкой-карточкой и срочное не режутся и идут без пауз", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); };
    await sendAssistantReply("-100", CHATTY, { ...base, structured: true, pacingSleep: sleep });
    expect(html).toHaveBeenCalledTimes(1);
    html.mockClear();
    await sendAssistantReply("-100", CHATTY, { ...base, urgent: true, pacingSleep: sleep });
    expect(html).toHaveBeenCalledTimes(1);
    html.mockClear();
    await sendAssistantReply("-100", `Вот объект [ОБ-5](/properties/abc) ${CHATTY}`, { ...base, pacingSleep: sleep });
    expect(html).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
  it("темп выключен — как раньше: один кусок и без пауз", async () => {
    const sleeps: number[] = [];
    await sendAssistantReply("-100", CHATTY, { ...base, pacing: PACING_OFF, pacingSleep: async (ms) => { sleeps.push(ms); } });
    expect(html).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});
