import { describe, expect, it } from "vitest";
import { directAssistantVoice } from "../src/telegram/assistantVoiceDirection.js";
import { assistantVoiceSettings, dialogueSettings, pickAssistantVoiceTone, VOICE_SETTINGS_BEFORE, VOICE_TONE_SETTINGS, withToneOpening } from "../src/telegram/assistantVoiceTone.js";

/** Тон голоса Шабнам (владелец 29.11.2026: «как робот, строгая»): выбор по поводу и тексту, параметры по модели. */
describe("pickAssistantVoiceTone", () => {
  it.each([
    ["Привет! Рада вас слышать. Чем помочь?", "warm"],
    ["Ха-ха, ну вы даёте! Ладно, сейчас найду.", "playful"],
    ["Поздравляю! Сделка закрыта, вы молодец.", "celebrate"],
    ["Табрик мекунам, офарин!", "celebrate"],
    ["Посмотрела звонок. Клиент спрашивал про цену и район. Перезвоните ему завтра утром.", "calm"],
    ["Мне очень жаль, не получилось записать.", "calm"],
    ["Ура, поздравляю! Но мне жаль, что договор сорвался.", "calm"],
  ] as const)("%s → %s", (speech, tone) => {
    expect(pickAssistantVoiceTone(speech)).toBe(tone);
  });
  it("подсказка вызывающего важнее текста", () => {
    expect(pickAssistantVoiceTone("Цена объекта пять тысяч долларов.", "celebrate")).toBe("celebrate");
  });
});

describe("assistantVoiceSettings", () => {
  it("рубильник ВЫКЛ — ровно прежние параметры", () => {
    expect(assistantVoiceSettings(null, "eleven_v4_turbo")).toEqual(VOICE_SETTINGS_BEFORE);
    expect(VOICE_SETTINGS_BEFORE).toEqual({ stability: 0.45, similarity_boost: 0.75 });
  });
  it("style и speaker boost только моделям, которые их принимают", () => {
    expect(assistantVoiceSettings("warm", "eleven_v4_turbo")).not.toHaveProperty("style");
    expect(assistantVoiceSettings("warm", "eleven_v4")).not.toHaveProperty("use_speaker_boost");
    expect(assistantVoiceSettings("warm", "eleven_v3")).toMatchObject({ style: 0.45, use_speaker_boost: true });
  });
  it("все тоны в пределах API: speed 0.7–1.2, stability и style 0–1", () => {
    for (const s of Object.values(VOICE_TONE_SETTINGS)) {
      expect(s.speed).toBeGreaterThanOrEqual(0.7);
      expect(s.speed).toBeLessThanOrEqual(1.2);
      for (const v of [s.stability, s.similarity_boost, s.style ?? 0]) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    }
    expect(dialogueSettings("calm")).toEqual({ stability: 0.5 });
  });
});

describe("withToneOpening", () => {
  it("тёплое начало только для короткой нерабочей первой фразы и без готовой подсказки", () => {
    expect(withToneOpening("Сейчас посмотрю.", "warm")).toBe("[warmly] Сейчас посмотрю.");
    expect(withToneOpening("[laughs] Вот это смешно.", "warm")).toBe("[laughs] Вот это смешно.");
    expect(withToneOpening("Цена объекта пять тысяч.", "warm")).toBe("Цена объекта пять тысяч.");
    expect(withToneOpening("Сейчас посмотрю.", "calm")).toBe("Сейчас посмотрю.");
    expect(withToneOpening("Сейчас посмотрю.", null)).toBe("Сейчас посмотрю.");
    expect(withToneOpening("Сделка закрыта.", "celebrate")).toBe("[excited] Сделка закрыта.");
  });
});

describe("directAssistantVoice: таджикское приветствие в обоих написаниях", () => {
  it.each(["Ассалому алайкум! Чӣ хизмат кунам?", "Ассалому алейкум! Чӣ хизмат кунам?"])("%s → тёплая подсказка", (text) => {
    expect(directAssistantVoice(text)).toMatch(/^\[warmly\] Ассалому ал[ае]йкум! /u);
  });
});
