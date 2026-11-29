import { describe, expect, it } from "vitest";
import { looksLikeModelRefusal } from "../src/ai/transcribe.js";
import { parseTimestampedTranscript, stripTranscriptStamps } from "../src/lib/telephony/transcriptSegments.js";

/**
 * ОТМЕТКИ ВРЕМЕНИ В ОТВЕТЕ МОДЕЛИ — ВСЕ ВИДЫ, КОТОРЫЕ ОНА ПИШЕТ (ревью PR #551). Отметка, оставшаяся в тексте,
 * ложится в карточку клиента, разбор звонка и перевод; продолжение реплики без «Агент:/Клиент:» выглядит в
 * карточке отдельной репликой непонятно чьей; «[00:00]» в начале ломал проверку «модель ответила про файл».
 */

const STAMP_IN_TEXT = /\[\s*\d{1,2}:\d{2}/u;

describe("отметка в любом месте строки и в любом виде", () => {
  it.each([
    ["[03:29] Агент: Чанд квадрат?", 209],
    ["Агент: [03:29] Чанд квадрат?", 209],
    ["**[03:29]** Агент: Чанд квадрат?", 209],
    ["**Агент:** [03:29] Чанд квадрат?", 209],
    ["[3:29] Агент: Чанд квадрат?", 209],
    ["[00:03:29] Агент: Чанд квадрат?", 209],
    ["[01:03:29] Агент: Чанд квадрат?", 3809],
    ["[03:29 - 03:31] Агент: Чанд квадрат?", 209],
    ["Агент: Чанд квадрат? [03:29]", 209],
  ])("%s → «Агент: Чанд квадрат?», начало %i с", (line, start) => {
    const { plain, segments } = parseTimestampedTranscript(line);
    expect(plain).toBe("Агент: Чанд квадрат?");
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ start, speaker: "Агент", text: "Чанд квадрат?" });
  });

  it("явный конец «[03:29-03:31]» берётся как конец сегмента", () => {
    const { segments } = parseTimestampedTranscript("[03:29-03:31] Агент: Чанд квадрат?");
    expect(segments[0]).toMatchObject({ start: 209, end: 211 });
  });

  it("две отметки в строке — обе сняты, время по первой", () => {
    const { plain, segments } = parseTimestampedTranscript("[00:10] Клиент: Салом. [00:14] Хуб.");
    expect(plain).toBe("Клиент: Салом. Хуб.");
    expect(segments[0].start).toBe(10);
  });
});

describe("продолжения реплик", () => {
  it("строка без говорящего (с отметкой и без) приклеивается к предыдущей реплике, говорящий наследуется", () => {
    const text = [
      "[03:31] Клиент: Дар ҳуҷҷат 78.",
      "[03:51] Одамон мегӯянд 105.",
      "мо ҳисоб накардем.",
      "[04:05] Агент: Фаҳмидам.",
    ].join("\n");
    const { plain, segments } = parseTimestampedTranscript(text);
    expect(plain.split("\n")).toEqual([
      "Клиент: Дар ҳуҷҷат 78. Одамон мегӯянд 105. мо ҳисоб накардем.",
      "Агент: Фаҳмидам.",
    ]);
    expect(segments.map((s) => [s.start, s.speaker])).toEqual([[211, "Клиент"], [231, "Клиент"], [245, "Агент"]]);
    expect(segments[1].text).toBe("Одамон мегӯянд 105. мо ҳисоб накардем.");
  });

  it("текст совсем без говорящих (модель не послушалась) остаётся построчно", () => {
    const { plain } = parseTimestampedTranscript("[00:01] Салом.\n[00:05] Чӣ хел?");
    expect(plain).toBe("Салом.\nЧӣ хел?");
  });
});

describe("мусорный ответ модели", () => {
  it("секунды ≥ 60 — не время: снимаются из текста, сегмента не дают", () => {
    const { plain, segments } = parseTimestampedTranscript("[03:75] Агент: Салом.");
    expect(plain).toBe("Агент: Салом.");
    expect(segments).toEqual([]);
  });

  it("отметка далеко за концом куска — выдумка: время не берётся", () => {
    const { segments } = parseTimestampedTranscript("[00:05] Агент: Салом.\n[59:00] Клиент: Хайр.", 0, 60);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ start: 5, end: 60 });
    expect(segments[0].text).toContain("Хайр");
  });

  it("одни отметки без слов — пустой текст и ни одного сегмента", () => {
    const { plain, segments } = parseTimestampedTranscript("[00:00]\n**[00:05]**\n[]");
    expect(plain.replace(/\[\]/gu, "").trim()).toBe("");
    expect(segments).toEqual([]);
  });

  it("в тексте для карточки не остаётся ни одной отметки", () => {
    const text = "**[00:00]** Агент: Салом.\nКлиент: [0:04] Салом, [00:00:06] бале.\n[00:09]Агент:Хуб.";
    const { plain } = parseTimestampedTranscript(text);
    expect(plain).not.toMatch(STAMP_IN_TEXT);
    expect(plain.split("\n")).toEqual(["Агент: Салом.", "Клиент: Салом, бале.", "Агент: Хуб."]);
  });
});

describe("отказ модели узнаётся и с отметкой времени", () => {
  it.each([
    "[00:00] I'm sorry, but I cannot transcribe this audio.",
    "[00:00] Пожалуйста, предоставьте аудиозапись, файл не был прикреплён.",
    "**[00:00]** I cannot process the file.",
  ])("%s", (text) => {
    expect(looksLikeModelRefusal(text)).toBe(true);
  });

  it("настоящая короткая реплика с отметкой — не отказ", () => {
    expect(looksLikeModelRefusal("[00:00] Агент: Салом, Royal Home.\n[00:03] Клиент: Салом.")).toBe(false);
  });

  it("stripTranscriptStamps снимает отметки построчно", () => {
    expect(stripTranscriptStamps("[00:01] а\n**[00:02]** б")).toBe("а\nб");
  });
});
