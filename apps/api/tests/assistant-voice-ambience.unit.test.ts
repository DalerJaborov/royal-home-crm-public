import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AMBIENCE_MEAN_DB, AMBIENCE_PEAK_MAX_DB, AMBIENT_TAJIK_TEMPO, VOICE_BACKGROUNDS, VOICE_GREETINGS, ambienceFile, ambientVoiceArgs,
  VOICE_GREETINGS_RU, dushanbeDayPart, lastVoiceChoice, mixAmbientVoice, pickWeighted, rememberVoiceChoice, replaceFormalGreeting,
  splitLeadingGreeting, voiceGreetings,
} from "../src/telegram/assistantVoiceAmbience.js";

/**
 * «Жизнь голоса» Шабнам на таджикском (владелец 29.11.2026): время суток по Душанбе, веса, без повтора подряд,
 * замена отдельного приветствия, сборка ffmpeg без телефонного среза и сторож «фон не громче речи».
 */
const utc = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 29, h, m));

describe("dushanbeDayPart", () => {
  it.each([
    [0, "morning"], // 05:00 Душанбе
    [5, "morning"], // 10:00
    [6, "day"], // 11:00
    [11, "day"], // 16:00
    [12, "evening"], // 17:00
    [16, "evening"], // 21:00
    [17, "night"], // 22:00
    [23, "night"], // 04:00
  ] as const)("%i:00 UTC → %s", (hour, part) => expect(dushanbeDayPart(utc(hour))).toBe(part));
});

describe("pickWeighted", () => {
  const seq = (...values: number[]) => { let i = 0; return () => values[i++ % values.length]!; };
  it("формы по времени суток только в своё время; ночью — «Шом ба хайр» и нейтральные", () => {
    for (let r = 0; r < 1; r += 0.05) {
      expect(["salom", "assalom", "salom-salom", "subh"]).toContain(pickWeighted(VOICE_GREETINGS, "morning", undefined, () => r).id);
      expect(["salom", "assalom", "salom-salom", "shom"]).toContain(pickWeighted(VOICE_GREETINGS, "night", undefined, () => r).id);
      expect(["salom", "assalom", "salom-salom", "shom"]).toContain(pickWeighted(VOICE_GREETINGS, "evening", undefined, () => r).id);
      expect(pickWeighted(VOICE_BACKGROUNDS, "evening", undefined, () => r).id).not.toBe("cafe");
    }
  });
  it("итоговый набор приветствий владельца: без «Ассалому алейкум», «Шаби хуш», «Ҳа, чӣ хел?», «Ассалом, шунидам»", () => {
    expect(VOICE_GREETINGS.map((g) => g.text.replace(/^\[[^\]]+\]\s*/u, ""))).toEqual(["Салом!", "Ассалом!", "Салом-салом!", "Субҳ ба хайр,", "Рӯз ба хайр,", "Шом ба хайр,"]);
    expect(VOICE_GREETINGS.some((g) => /ал[ае]йкум|шаби хуш|чӣ хел|шунидам/iu.test(g.text))).toBe(false);
  });
  it("прошлый выбор в чате подряд не повторяется", () => {
    for (let r = 0; r < 1; r += 0.02) {
      expect(pickWeighted(VOICE_BACKGROUNDS, "day", "office", () => r).id).not.toBe("office");
      expect(pickWeighted(VOICE_GREETINGS, "day", "ruz", () => r).id).not.toBe("ruz");
    }
  });
  it("веса соблюдаются: офис (вес 3) выпадает чаще комнаты без фона (вес 1)", () => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 1000; i++) {
      const id = pickWeighted(VOICE_BACKGROUNDS, "day", undefined, () => i / 1000).id;
      counts[id] = (counts[id] ?? 0) + 1;
    }
    // день: офис 3, дом 2, улица 2, комната 1, как раньше 1 → 9 частей
    expect(counts.office).toBeCloseTo(1000 * 3 / 9, -1);
    expect(counts.room).toBeCloseTo(1000 / 9, -1);
    expect(counts.cafe).toBeUndefined();
    expect(pickWeighted(VOICE_BACKGROUNDS, "morning", undefined, seq(0.999)).id).toBe("plain");
  });
  it("память по чату: последний фон и приветствие, другие чаты не задеты", () => {
    rememberVoiceChoice("chat-a", { background: "home", greeting: "subh" });
    rememberVoiceChoice("chat-a", { background: "street" });
    expect(lastVoiceChoice("chat-a")).toEqual({ background: "street", greeting: "subh" });
    expect(lastVoiceChoice("chat-b")).toEqual({});
  });
});

describe("русские приветствия (банк владельца 29.11.2026)", () => {
  const texts = (part: "morning" | "day" | "evening" | "night") => {
    const seen = new Set<string>();
    for (let r = 0; r < 1; r += 0.01) seen.add(pickWeighted(VOICE_GREETINGS_RU, part, undefined, () => r).text);
    return seen;
  };
  const neutral = ["Привет!", "Здравствуйте!", "Слушаю!", "О, привет!", "Приветики!"];
  it("по времени суток — свои формы и нейтральные, чужого времени нет", () => {
    expect([...texts("morning")].sort()).toEqual([...neutral, "Доброе утро!", "Утро доброе!", "С добрым утром!", "Утречка!", "Привет, доброе!"].sort());
    expect([...texts("day")].sort()).toEqual([...neutral, "Добрый день!"].sort());
    expect([...texts("evening")].sort()).toEqual([...neutral, "Добрый вечер!", "Вечер добрый!", "Приветик!"].sort());
    expect([...texts("night")].sort()).toEqual([...neutral, "Доброй ночи!", "Не спится?", "Привет, ночная смена!"].sort());
  });
  it("без фраз, звучащих как ИИ, и языки не смешаны", () => {
    expect(VOICE_GREETINGS_RU.some((g) => /конечно|рада помочь|чем могу помочь/iu.test(g.text))).toBe(false);
    expect(voiceGreetings("ru")).toBe(VOICE_GREETINGS_RU);
    expect(voiceGreetings("tg").some((g) => /[а-я]/u.test(g.text) && /привет/iu.test(g.text))).toBe(false);
  });
  it.each([
    ["Привет! Нашла квартиру в Сино.", "Привет!", "Нашла квартиру в Сино."],
    ["Добрый вечер. Показ завтра.", "Добрый вечер.", "Показ завтра."],
    ["Здравствуйте! Чем помочь?", "Здравствуйте!", "Чем помочь?"],
  ])("%s → приветствие отдельно", (speech, greeting, rest) => expect(splitLeadingGreeting(speech, "ru")).toEqual({ greeting, rest }));
  it.each(["Привет, коллеги! Я Шабнам.", "Приветствие получено.", "Привет!", "Салом! Ман Шабнам."])("%s → без замены (ru)", (speech) => {
    expect(splitLeadingGreeting(speech, "ru")).toBeNull();
  });
});

describe("replaceFormalGreeting: «Ассалому алейкум» в голосе не звучит", () => {
  it.each([
    ["Ассалому алейкум, ман Шабнам.", "Ассалом, ман Шабнам."],
    ["Ассалому алайкум! Хона ёфтам.", "Ассалом! Хона ёфтам."],
    ["Хуб. Салом алейкум, ҳамкорон!", "Хуб. Ассалом, ҳамкорон!"],
    ["ба ӯ ассалому алейкум гӯед", "ба ӯ ассалом гӯед"],
    ["Салом, ҳамкорон!", "Салом, ҳамкорон!"],
  ])("%s → %s", (speech, spoken) => expect(replaceFormalGreeting(speech)).toBe(spoken));
});

describe("splitLeadingGreeting", () => {
  it.each([
    ["Салом! Ман Шабнам, чӣ хизмат?", "Салом!", "Ман Шабнам, чӣ хизмат?"],
    ["Ассалому алейкум. Нархаш даҳ ҳазор.", "Ассалому алейкум.", "Нархаш даҳ ҳазор."],
    ["Субҳ ба хайр! Хона ёфтам.", "Субҳ ба хайр!", "Хона ёфтам."],
  ])("%s → приветствие отдельно", (speech, greeting, rest) => expect(splitLeadingGreeting(speech)).toEqual({ greeting, rest }));
  it.each([
    "Салом, ҳамкорон! Ман Шабнам аз Royal Home.", // обращение после запятой — не трогаем
    "Салом!", // нечего склеивать
    "Ман Шабнам, салом!",
    "Саломатӣ хуб аст.",
  ])("%s → без замены", (speech) => expect(splitLeadingGreeting(speech)).toBeNull());
});

describe("ambientVoiceArgs", () => {
  const base = { mainPath: "m.ogg", outPath: "o.ogg", tempo: AMBIENT_TAJIK_TEMPO };
  it("темп 1,10, без телефонного среза частот, фон по кругу, Ogg/Opus на выходе", () => {
    const args = ambientVoiceArgs({ ...base, greetingPath: "g.ogg", backgroundPath: "bg.mp3", processed: true });
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("atempo=1.1");
    expect(graph).not.toMatch(/lowpass|highpass/u);
    expect(graph).toContain("concat=n=2");
    expect(graph).toContain("aecho=");
    expect(graph).toContain("amix=inputs=2:duration=first");
    expect(args).toEqual(expect.arrayContaining(["-stream_loop", "-1", "bg.mp3", "libopus"]));
  });
  it("«как раньше» — только темп: без эха, сжатия и фона", () => {
    const args = ambientVoiceArgs({ ...base, processed: false });
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    expect(graph).not.toMatch(/aecho|acompressor|amix|loudnorm|alimiter/u);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { shell: process.platform === "win32" }).status === 0;
function volume(file: string, filter = ""): { mean: number; max: number } {
  const out = spawnSync("ffmpeg", ["-hide_banner", "-nostdin", "-i", file, "-af", `${filter}${filter ? "," : ""}volumedetect`, "-f", "null", "-"], { encoding: "utf8", shell: process.platform === "win32" }).stderr;
  return { mean: Number(/mean_volume: (-?[\d.]+)/u.exec(out)?.[1]), max: Number(/max_volume: (-?[\d.]+)/u.exec(out)?.[1]) };
}

describe.skipIf(!hasFfmpeg)("сторож: фон не громче речи (ffmpeg)", () => {
  it("каждый файл фона на месте, средний уровень около −34 дБ, пики не выше −19 дБ", () => {
    for (const bg of VOICE_BACKGROUNDS.filter((b) => b.file)) {
      const file = ambienceFile(bg.file!);
      expect(existsSync(file), bg.file!).toBe(true);
      const level = volume(file);
      expect(Math.abs(level.mean - AMBIENCE_MEAN_DB), `${bg.file} mean ${level.mean}`).toBeLessThanOrEqual(3);
      expect(level.max, `${bg.file} max`).toBeLessThanOrEqual(AMBIENCE_PEAK_MAX_DB);
    }
  });
  it("в готовом голосовом фон минимум на 10 дБ тише речи, есть 0,3 с фона до первого слова", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "rh-ambience-test-"));
    try {
      // «Речь»: 3 с тона громкостью обычного синтеза (около −21 дБ) и тихая (шёпот, около −33 дБ), в Ogg/Opus.
      const speech = (name: string, gain: string) => {
        const file = path.join(dir, name);
        spawnSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=220:duration=3", "-af", `volume=${gain}`, "-c:a", "libopus", file], { shell: process.platform === "win32" });
        return readFileSync(file);
      };
      const cases = [...VOICE_BACKGROUNDS.filter((b) => b.file).map((bg) => ({ bg, main: speech(`normal-${bg.id}.ogg`, "0dB") })),
        { bg: VOICE_BACKGROUNDS.find((b) => b.id === "cafe")!, main: speech("quiet.ogg", "-12dB") }];
      for (const { bg, main } of cases) {
        const out = await mixAmbientVoice({ main, background: bg });
        expect(out, bg.id).not.toBeNull();
        const mixed = path.join(dir, `${bg.id}.ogg`);
        writeFileSync(mixed, out!);
        const lead = volume(mixed, "atrim=0:0.25");
        const body = volume(mixed, "atrim=1:2");
        expect(body.mean - lead.mean, `${bg.id}: речь ${body.mean}, фон ${lead.mean}`).toBeGreaterThanOrEqual(10);
        expect(lead.mean, `${bg.id}: фон до речи слышен`).toBeGreaterThan(-60);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
