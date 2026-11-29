import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runFfmpeg } from "../ffmpeg.js";

/**
 * КУСОК ЗАПИСИ ЗВОНКА ДЛЯ TELEGRAM (29.11.2026): Шабнам присылает не весь разговор, а место спора.
 *
 * Запас по краям — потому что время фразы ставит модель расшифровки и может ошибиться на пару секунд
 * (transcriptSegments.ts): ~10 с до и ~5 с после, чтобы был слышен вопрос и конец ответа. Мягкое
 * нарастание и затухание по полсекунды — чтобы кусок не начинался щелчком на полуслове.
 * Выход — mp3 моно 32 кбит/с: Telegram играет его как аудио, весит копейки.
 */

export const CLIP_PAD_BEFORE_SEC = 10;
export const CLIP_PAD_AFTER_SEC = 5;
/** Кусок длиннее 10 минут — это уже не «момент», а разговор: просим взять запись целиком. */
export const MAX_CLIP_SEC = 600;

export interface ClipRange {
  startSec: number;
  durationSec: number;
}

/** Границы куска с запасом, в пределах записи (если её длина известна). */
export function clipRange(fromSec: number, toSec: number, totalSec?: number | null, pad = true): ClipRange | null {
  if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec <= fromSec || fromSec < 0) return null;
  let start = Math.max(0, fromSec - (pad ? CLIP_PAD_BEFORE_SEC : 0));
  let end = toSec + (pad ? CLIP_PAD_AFTER_SEC : 0);
  if (totalSec && totalSec > 0) {
    if (start >= totalSec) return null;
    end = Math.min(end, totalSec);
  }
  start = Math.round(start * 10) / 10;
  end = Math.round(end * 10) / 10;
  const durationSec = Math.round((end - start) * 10) / 10;
  if (durationSec <= 0 || durationSec > MAX_CLIP_SEC) return null;
  return { startSec: start, durationSec };
}

/** Аргументы ffmpeg — отдельно, чтобы тест видел, что режется и с каким затуханием. */
export function clipFfmpegArgs(input: string, output: string, range: ClipRange | null): string[] {
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  if (range) args.push("-ss", String(range.startSec), "-t", String(range.durationSec));
  args.push("-i", input);
  if (range) {
    const fade = Math.min(0.5, range.durationSec / 4);
    const outAt = Math.max(0, range.durationSec - fade);
    args.push("-af", `afade=t=in:st=0:d=${fade},afade=t=out:st=${Math.round(outAt * 10) / 10}:d=${fade}`);
  }
  args.push("-ac", "1", "-codec:a", "libmp3lame", "-b:a", "32k", output);
  return args;
}

/** Вырезать кусок (или перекодировать запись целиком при range = null) в mp3. */
/**
 * Кусок вышел пустым: секунды за концом записи (длина звонка в CRM не известна или неверна). Это не сбой
 * ffmpeg, а «такого места в записи нет» — инструмент отвечает человеку понятно и журнал ошибок не трогает.
 */
export class ClipOutOfRangeError extends Error {
  constructor() {
    super("в записи нет такого места: кусок вышел пустым");
    this.name = "ClipOutOfRangeError";
  }
}

export async function cutCallClip(buffer: Buffer, ext: string, range: ClipRange | null): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "call-clip-"));
  const input = path.join(dir, `in.${/^[a-z0-9]{2,4}$/.test(ext) ? ext : "bin"}`);
  const output = path.join(dir, "out.mp3");
  try {
    await fs.writeFile(input, buffer);
    await runFfmpeg({ args: clipFfmpegArgs(input, output, range), timeoutMs: 60_000, label: "кусок записи звонка" });
    const out = await fs.readFile(output);
    if (out.length === 0) {
      if (range) throw new ClipOutOfRangeError();
      throw new Error("ffmpeg вернул пустой файл");
    }
    return out;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
