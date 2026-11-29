import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { instructionFor } from "../src/ai/transcribe.js";
import { clipFfmpegArgs, clipRange, cutCallClip } from "../src/lib/telephony/callClip.js";
import { findFragments, parseTimestampedTranscript, pieceOffsets } from "../src/lib/telephony/transcriptSegments.js";

/** Время фраз расшифровки и кусок записи (29.11.2026): разбор отметок, поиск фразы, нарезка. */

const SAMPLE = [
  "[00:02] Агент: Ассалому алейкум.",
  "[03:29] Агент: Чанд квадрат?",
  "[03:31] Клиент: Дар ҳуҷҷат 78. Одамон мегӯянд 100, мо ҳисоб накардем,",
  "мегӯянд 105 шудааст, дар ҳуҷҷат 78.",
  "[03:47] Агент: Нархаш чанд?",
].join("\n");

describe("отметки времени в расшифровке", () => {
  it("снимаются из текста, текст остаётся прежнего вида (реплики Агент:/Клиент:)", () => {
    const { plain, segments } = parseTimestampedTranscript(SAMPLE);
    expect(plain.split("\n")[1]).toBe("Агент: Чанд квадрат?");
    expect(plain).not.toMatch(/\[\d/u);
    expect(segments).toHaveLength(4);
    expect(segments[2]).toMatchObject({ start: 211, end: 227, speaker: "Клиент" });
    expect(segments[2].text).toContain("105 шудааст");
  });

  it("кусок длинного разговора сдвигается на своё начало", () => {
    const { segments } = parseTimestampedTranscript("[00:10] Клиент: Салом.", 600, 900);
    expect(segments[0]).toMatchObject({ start: 610, end: 900 });
    expect(pieceOffsets([100, 100, 50], 250)).toEqual([0, 100, 200]);
    expect(pieceOffsets([100, 100], null)).toEqual([0, null]);
  });

  it("строки без отметок — как есть, сегментов нет", () => {
    const { plain, segments } = parseTimestampedTranscript("Агент: Салом.\nКлиент: Салом.");
    expect(plain).toBe("Агент: Салом.\nКлиент: Салом.");
    expect(segments).toEqual([]);
  });

  it("инструкция расшифровки просит отметки только при включённом флаге", () => {
    expect(instructionFor({ kind: "call", timestamps: true })).toContain("[ММ:СС]");
    expect(instructionFor({ kind: "call" })).not.toContain("[ММ:СС]");
    expect(instructionFor()).not.toContain("[ММ:СС]");
  });
});

describe("поиск фразы по смыслу", () => {
  const { segments } = parseTimestampedTranscript(SAMPLE);
  it("«сколько квадратов» и «105» находят ответ продавца первым", () => {
    const [best] = findFragments(segments, ["сколько квадратов", "105"]);
    expect(best).toMatchObject({ start: 211, end: 227 });
  });
  it("«площадь» по-русски находит таджикское «квадрат»", () => {
    expect(findFragments(segments, ["площадь"]).map((s) => s.start)).toContain(209);
  });
  it("нет совпадений — пусто", () => {
    expect(findFragments(segments, ["ипотека"])).toEqual([]);
  });
});

describe("кусок записи", () => {
  it("запас 10 с до и 5 с после, в пределах записи", () => {
    expect(clipRange(211, 227, 323)).toEqual({ startSec: 201, durationSec: 31 });
    expect(clipRange(3, 10, 12)).toEqual({ startSec: 0, durationSec: 12 });
    expect(clipRange(400, 410, 323)).toBeNull();
    expect(clipRange(10, 5, 323)).toBeNull();
  });

  it("ffmpeg режет с плавным нарастанием и затуханием", () => {
    const args = clipFfmpegArgs("in.mp3", "out.mp3", { startSec: 201, durationSec: 31 });
    expect(args).toEqual(expect.arrayContaining(["-ss", "201", "-t", "31"]));
    expect(args.join(" ")).toContain("afade=t=in:st=0:d=0.5,afade=t=out:st=30.5:d=0.5");
  });

  const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { shell: process.platform === "win32" }).status === 0;
  it.skipIf(!hasFfmpeg)("настоящий ffmpeg: из 20 с записи выходит кусок около 17 с", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clip-src-"));
    const src = path.join(dir, "tone.mp3");
    spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=20", "-ac", "1", "-ar", "8000", src], { shell: process.platform === "win32" });
    const clip = await cutCallClip(await fs.readFile(src), "mp3", clipRange(12, 14, 20));
    const out = path.join(dir, "clip.mp3");
    await fs.writeFile(out, clip);
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { shell: process.platform === "win32" });
    const seconds = Number(String(probe.stdout).trim());
    // 12−10 = 2 … 14+5 = 19 → 17 с.
    expect(seconds).toBeGreaterThan(16);
    expect(seconds).toBeLessThan(18);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
