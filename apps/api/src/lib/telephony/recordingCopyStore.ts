import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prisma } from "../../db.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { describeError } from "../describeError.js";
import { dushanbeWallClock } from "../dushanbeTime.js";
import { runFfmpeg } from "../ffmpeg.js";
import { logSystemError } from "../systemError.js";

/**
 * СВОЯ КОПИЯ ЗАПИСИ РАЗГОВОРА — ОДНА ДВЕРЬ ЧТЕНИЯ ЗВУКА (владелец 29.11.2026).
 *
 * Было: файл записи лежит только на АТС, CRM при каждом прослушивании качает его по туннелю
 * (callRecordings.ts, fetchRecording). Смерть диска станции — потеря архива, моргнувший туннель —
 * «запись недоступна». Владелец: «один раз забрать запись к себе и хранить свою копию», читать
 * быстро и иметь её в резервной копии.
 *
 * Стало: копия лежит в томе CRM (`CALL_RECORDINGS_DIR`, на проде /app/call-recordings, том
 * call_recordings_data; ops/backup.sh увозит его в R2) по пути ГГГГ/ММ/<id звонка>.<ext>, строка
 * CallRecordingCopy говорит, где. Читать звук — ТОЛЬКО через loadCallRecording: сначала копия, нет
 * её — АТС, как раньше, и тут же досохранение копии. Новые записи копируются сразу при разборе
 * звонка (ingest в callRecordings.ts), старые — догонялкой (recordingBackfill.ts, рубильник ВЫКЛ).
 *
 * ФОРМАТ. Станция через пять минут сама сжимает wav в mp3 ~18 кбит/с (замер 29.11.2026: 5 мин 23 с
 * — 734 КБ, около 8 МБ на час). Её mp3 храним как пришёл: пережатие в 64 кбит/с сделало бы файл
 * втрое БОЛЬШЕ без выигрыша в качестве (источник 8 кГц моно). Свежий wav (запись берётся до сжатия
 * станцией) переводим в mp3 моно 24 кбит/с ffmpeg-ом — в десять раз меньше wav; не вышло — храним
 * wav как есть: копия важнее экономии места.
 *
 * НЕ НАСТРОЕНО — НЕ ПИШЕМ. Нет переменной CALL_RECORDINGS_DIR (локальная разработка, тесты) — копии
 * не делаются, чтение идёт с АТС, как раньше. Нарочно без пути «по умолчанию»: копия, молча легшая
 * в папку контейнера вне тома, исчезла бы при первом выкате.
 */

/** Потолок одной копии — тот же, что у скачивания с АТС (callRecordings.ts, MAX_RECORDING_BYTES). */
export const MAX_COPY_BYTES = 150 * 1024 * 1024;
const TRANSCODE_TIMEOUT_MS = 120_000;

export function callRecordingsDir(): string | null {
  const dir = process.env.CALL_RECORDINGS_DIR?.trim();
  return dir && path.isAbsolute(dir) ? dir : null;
}

/** Путь внутри хранилища: только ГГГГ/ММ/<uuid>.<ext>, никаких «..» — путь потом склеивается с корнем. */
const STORAGE_PATH_RE = /^\d{4}\/\d{2}\/[0-9a-f-]{36}\.(mp3|wav|ogg|gsm)$/;

export function absoluteCopyPath(root: string, storagePath: string): string | null {
  if (!STORAGE_PATH_RE.test(storagePath)) return null;
  return path.join(root, ...storagePath.split("/"));
}

export function extensionOf(sourcePath: string): "mp3" | "wav" | "ogg" | "gsm" {
  const ext = sourcePath.split(".").pop()?.toLowerCase();
  return ext === "mp3" || ext === "ogg" || ext === "gsm" ? ext : "wav";
}

async function wavToMp3(buffer: Buffer): Promise<Buffer | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "call-copy-"));
  const input = path.join(dir, "in.wav");
  const output = path.join(dir, "out.mp3");
  try {
    await fs.writeFile(input, buffer);
    await runFfmpeg({
      args: ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-ac", "1", "-ar", "8000", "-codec:a", "libmp3lame", "-b:a", "24k", output],
      timeoutMs: TRANSCODE_TIMEOUT_MS,
      label: "сжатие записи звонка",
    });
    const out = await fs.readFile(output);
    return out.length > 0 ? out : null;
  } catch (err) {
    console.warn(`[копия записи] wav не сжат, храним как есть: ${describeError(err)}`);
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface StoredCopy {
  storagePath: string;
  format: string;
  bytes: number;
}

/**
 * Сохранить копию записи. Никогда не бросает: копия — страховка, а не условие разбора звонка.
 * Идемпотентно: повтор по тому же звонку перезаписывает файл и строку (upsert по interactionId).
 */
export async function storeRecordingCopy(
  interaction: { id: string; createdAt: Date },
  buffer: Buffer,
  sourcePath: string,
): Promise<StoredCopy | null> {
  const root = callRecordingsDir();
  if (!root) return null;
  try {
    if (!(await automationSwitchOn("callRecordingLocalCopyEnabled"))) return null;
    if (buffer.length === 0 || buffer.length > MAX_COPY_BYTES) return null;
    let ext = extensionOf(sourcePath);
    let data = buffer;
    if (ext === "wav") {
      const mp3 = await wavToMp3(buffer);
      if (mp3) {
        data = mp3;
        ext = "mp3";
      }
    }
    const month = dushanbeWallClock(interaction.createdAt).toISOString().slice(0, 7).replace("-", "/");
    const storagePath = `${month}/${interaction.id}.${ext}`;
    const target = absoluteCopyPath(root, storagePath);
    if (!target) return null;
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Через временный файл и переименование: оборванная запись не оставит полфайла под настоящим именем.
    const tmp = `${target}.${randomUUID()}.part`;
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, target);
    const stored = { storagePath, format: ext, bytes: data.length };
    await prisma.callRecordingCopy.upsert({
      where: { interactionId: interaction.id },
      create: { interactionId: interaction.id, sourcePath, ...stored },
      update: { sourcePath, ...stored, failedAt: null, failReason: null },
    });
    return stored;
  } catch (err) {
    void logSystemError("telephony", `Копия записи звонка не сохранена: ${describeError(err)}`, {
      dedupKey: "Копия записи звонка не сохранена: …",
    });
    return null;
  }
}

/** Отметить неудачную попытку взять копию (догонялка): после трёх звонок больше не берётся. */
export async function noteCopyFailure(interactionId: string, sourcePath: string, reason: string): Promise<void> {
  const failReason = reason.slice(0, 300);
  await prisma.callRecordingCopy
    .upsert({
      where: { interactionId },
      create: { interactionId, sourcePath, attempts: 1, failedAt: new Date(), failReason },
      update: { attempts: { increment: 1 }, failedAt: new Date(), failReason },
    })
    .catch((err) => console.warn(`[копия записи] отметка неудачи не записалась: ${describeError(err)}`));
}

/** Прочитать свою копию. null — копии нет (или файл пропал с диска: тогда строка чистится, звук берётся с АТС). */
export async function readRecordingCopy(interactionId: string): Promise<{ buffer: Buffer; storagePath: string } | null> {
  const root = callRecordingsDir();
  if (!root) return null;
  const row = await prisma.callRecordingCopy.findUnique({ where: { interactionId }, select: { storagePath: true } });
  if (!row?.storagePath) return null;
  const file = absoluteCopyPath(root, row.storagePath);
  if (!file) return null;
  try {
    const buffer = await fs.readFile(file);
    if (buffer.length > 0) return { buffer, storagePath: row.storagePath };
  } catch {
    // Файла нет: том пересоздали или его удалили руками. Не тревога — запись ещё есть на АТС.
  }
  await prisma.callRecordingCopy
    .update({ where: { interactionId }, data: { storagePath: null, format: null, bytes: null } })
    .catch(() => {});
  return null;
}

