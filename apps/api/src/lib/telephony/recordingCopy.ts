import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { contentTypeFor, fetchRecording, isLegacyRecording, recordingFetchConfig } from "./callRecordings.js";
import { extensionOf, readRecordingCopy, storeRecordingCopy } from "./recordingCopyStore.js";

/**
 * Чтение звука записи разговора: своя копия, потом АТС. Устройство хранилища и почему так —
 * шапка recordingCopyStore.ts. Отдельный файл, потому что сохранение копии зовёт и сам разбор
 * звонка (callRecordings.ts), а чтение зовёт callRecordings: в одном файле вышел бы цикл импортов.
 */

export interface LoadedRecording {
  buffer: Buffer;
  contentType: string;
  /** Расширение файла для имени при отдаче. */
  ext: string;
  fromCopy: boolean;
  /** Путь на АТС, по которому файл реально нашёлся (только при чтении с АТС). */
  stationPath?: string;
}

export class RecordingUnavailableError extends Error {
  constructor(message: string, readonly setupMissing = false) {
    super(message);
    this.name = "RecordingUnavailableError";
  }
}

/**
 * ОДНА ДВЕРЬ ЧТЕНИЯ ЗВУКА: своя копия → АТС (с досохранением копии). Права здесь НЕ проверяются —
 * их проверяет вызывающий тем же правилом, что и раньше (lib/callTranscripts.ts, canHearCall).
 * Ошибки АТС (RecordingHttpError и прочие) пробрасываются как есть: маршрут различает «поломку
 * доступа» и «нет одного файла» (isRecordingSetupFailure).
 */
export async function loadCallRecording(interaction: {
  id: string;
  createdAt: Date;
  recordingUrl: string | null;
}): Promise<LoadedRecording> {
  const copy = await readRecordingCopy(interaction.id);
  if (copy) {
    const ext = copy.storagePath.split(".").pop() ?? "mp3";
    return { buffer: copy.buffer, contentType: contentTypeFor(copy.storagePath), ext, fromCopy: true };
  }
  if (!interaction.recordingUrl) throw new RecordingUnavailableError("Записи этого разговора нет");
  const config = recordingFetchConfig();
  if (!config && !isLegacyRecording(interaction.recordingUrl)) {
    throw new RecordingUnavailableError("Хранилище записей не настроено", true);
  }
  const { buffer, path: found } = await fetchRecording(interaction.recordingUrl, config ?? { baseUrl: "", token: null });
  // Путь мог смениться (станция сжала wav в mp3) — помнить найденный, чтобы второй раз не искать.
  if (found !== interaction.recordingUrl) {
    await prisma.interaction
      .update({ where: { id: interaction.id }, data: { recordingUrl: found } })
      .catch((err) => console.error("[запись] путь не обновлён:", describeError(err)));
  }
  // Досохранение копии не держит ответ: человек слушает сразу, файл ложится в хранилище следом.
  void storeRecordingCopy(interaction, buffer, found);
  const ext = extensionOf(found);
  return { buffer, contentType: contentTypeFor(found), ext, fromCopy: false, stationPath: found };
}
