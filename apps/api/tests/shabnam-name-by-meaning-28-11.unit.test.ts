import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ИМЯ ПО СМЫСЛУ, А НЕ ПО ЗНАКАМ (владелец 28.11.2026, ночь: «запятые, точки и знаки не должны никак влиять — она
 * понимает контекст полностью»). telegram/assistantNameModel.ts + addressedByMeaning в telegram/assistantBot.ts.
 */
const gemini = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: gemini.call,
}));
vi.mock("../src/telegram/assistantGroupLive.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/assistantGroupLive.js")>()),
  recentGroupWindow: async () => ["Мадина: всем привет", "Умед: кто завтра на показ?"],
}));

import {
  assistantNameFastOther, assistantNameNeedsModel, classifyAssistantNameByModel, parseAssistantNameVerdict, stripAssistantName,
} from "../src/telegram/assistantNameModel.js";
import { assistantGroupFixture } from "./helpers/assistantGroupFixture.js";

/** Фразы из жизни группы: с пунктуацией. Пара — та же фраза без единого знака. */
const CORPUS = [
  "Шабнам, найди ОБ-12",
  "Где ролик, Шабнам?",
  "Шабнам уроки отправишь, где сказано про обложки?",
  "Бедная Шабнам, столько старается!",
  "Шабнам, бедная, столько старается.",
  "Шабнам опять тупит...",
  "Мадина, скажи Шабнам, что я приду.",
  "Клиентка Шабнам звонила, просила перезвонить.",
  "Салом, Шабнамҷон!",
  "Спасибо, Шабнам!",
  "Скажи, Шабнам, как выбираются обложки?",
];
const stripPunctuation = (text: string) => text.replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/gu, " ").trim();

describe("быстрый путь не решает по знакам", () => {
  it("без знаков препинания регулярный быстрый путь никогда не уводит в «не о ней»", () => {
    for (const phrase of CORPUS) expect(assistantNameFastOther(stripPunctuation(phrase)), phrase).toBe(false);
  });

  it("быстрое «не о ней» — только @ник, адрес и цитата в кавычках", () => {
    expect(assistantNameFastOther("Напиши @shabnam_bot")).toBe(true);
    expect(assistantNameFastOther("зайдите на shabnam.tj")).toBe(true);
    expect(assistantNameFastOther("Клиент пишет: «Шабнам, где ключи?»")).toBe(true);
    expect(assistantNameFastOther("Шабнам где ключи")).toBe(false);
  });

  it("любое не очевидное упоминание имени идёт в модель; очевидное — нет", () => {
    expect(assistantNameNeedsModel("Бедная Шабнам старается", false)).toBe(true);
    expect(assistantNameNeedsModel("Где ролик Шабнам", false)).toBe(true);
    expect(assistantNameNeedsModel("Шабнам, найди ОБ-12", true)).toBe(false);
    expect(assistantNameNeedsModel("Кто завтра на показ?", false)).toBe(false);
    expect(assistantNameNeedsModel("Клиент пишет: «Шабнам, где ключи?»", false)).toBe(false);
  });

  it("имя вырезается из просьбы с запятыми вокруг", () => {
    expect(stripAssistantName("Где ролик, Шабнам?")).toBe("Где ролик?");
    expect(stripAssistantName("Шабнам уроки отправишь")).toBe("уроки отправишь");
    expect(stripAssistantName("найди Шабнамҷон ОБ-12")).toBe("найди ОБ-12");
  });
});

describe("модель", () => {
  beforeEach(() => gemini.call.mockReset());

  it("подсказка прямо говорит, что знаки не значат ничего; модель видит беседу и кому ответили", async () => {
    gemini.call.mockResolvedValue({ verdict: "mention" });
    await expect(classifyAssistantNameByModel({ chatId: "-1", text: "Бедная Шабнам старается", replyToAuthor: "Умед", replyToText: "ну что там" }))
      .resolves.toBe("mention");
    const call = gemini.call.mock.calls[0]?.[0] as { system: string; user: string; simple: boolean };
    expect(call.system).toMatch(/Знаки препинания[^.]*НЕ имеют значения/u);
    expect(call.user).toContain("кто завтра на показ?");
    expect(call.user).toContain("ответ на сообщение (Умед)");
    expect(call.simple).toBe(true);
  });

  it("сбой модели — обращение (лучше ответить лишний раз, чем промолчать)", async () => {
    gemini.call.mockImplementationOnce(() => Promise.reject(new Error("timeout")));
    const verdict = await classifyAssistantNameByModel({ chatId: "-1", text: "Шабнам тупит" });
    expect(gemini.call).toHaveBeenCalledTimes(1);
    expect(verdict).toBe("address");
  });

  it("мусор вместо ответа — обращение", () => {
    expect(parseAssistantNameVerdict(null)).toBe("address");
    expect(parseAssistantNameVerdict({ verdict: "maybe" })).toBe("address");
    expect(parseAssistantNameVerdict({ verdict: "other" })).toBe("other");
  });
});

describe("адаптер группы: одна и та же фраза со знаками и без даёт один класс", () => {
  /** Модель «понимает смысл»: решает по словам, знаки ей не видны. */
  const meaning = (text: string): "address" | "mention" | "other" => {
    const t = stripPunctuation(text).toLowerCase();
    if (/скажи шабнам|клиентка шабнам/u.test(t)) return "other";
    if (/бедная|тупит/u.test(t)) return "mention";
    return "address";
  };
  const outcome = async (text: string) => {
    const f = assistantGroupFixture();
    f.nameModel.mockImplementation(async (input: { text: string }) => meaning(input.text));
    await f.send(text);
    // Ответила (полный ход, текст или реакция на «спасибо»/«салом») — к ней обратились.
    const answered = f.run.mock.calls.length + f.plain.mock.calls.length + f.html.mock.calls.length + f.reaction.mock.calls.length + f.voice.mock.calls.length;
    return answered ? "address" : f.liveChime.mock.calls.some((c) => (c[0] as { mentionedAssistant?: boolean }).mentionedAssistant) ? "mention" : "silent";
  };

  for (const phrase of CORPUS) {
    it(phrase, async () => {
      const withMarks = await outcome(phrase);
      const bare = await outcome(stripPunctuation(phrase));
      expect(bare).toBe(withMarks);
      expect(withMarks).toBe(meaning(phrase) === "other" ? "silent" : meaning(phrase));
    });
  }

  it("сбой модели в адаптере — обращение: полный ответ", async () => {
    const f = assistantGroupFixture();
    f.nameModel.mockResolvedValue("address");
    await f.send("Шабнам тупит");
    expect(f.run).toHaveBeenCalled();
  });

  it("рубильник ВЫКЛ — модель не зовётся, прежние регулярки", async () => {
    const f = assistantGroupFixture();
    f.setByName(false);
    await f.send("Бедная Шабнам старается");
    expect(f.nameModel).not.toHaveBeenCalled();
  });

  it("дешёвые отсечки раньше модели: непривязанный — модель не зовётся", async () => {
    const f = assistantGroupFixture();
    f.setLinked(false);
    await f.send("Бедная Шабнам старается");
    expect(f.nameModel).not.toHaveBeenCalled();
  });
});

describe("квота Gemini кончилась (ревью 28.11.2026)", () => {
  beforeEach(() => gemini.call.mockReset());
  it("отказ 429 — класс по регуляркам, а не полный ход; прочий сбой — обращение", async () => {
    gemini.call.mockImplementationOnce(() => Promise.reject(new Error("Gemini 429 RESOURCE_EXHAUSTED: quota exceeded")));
    expect(await classifyAssistantNameByModel({ chatId: "-1", text: "Бедная Шабнам старается", onBudgetExhausted: "mention" })).toBe("mention");
    gemini.call.mockImplementationOnce(() => Promise.reject(new Error("socket hang up")));
    expect(await classifyAssistantNameByModel({ chatId: "-1", text: "Бедная Шабнам старается", onBudgetExhausted: "mention" })).toBe("address");
  });
});
