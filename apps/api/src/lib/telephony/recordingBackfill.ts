import { prisma } from "../../db.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { describeError } from "../describeError.js";
import { fetchRecording, isLegacyRecording, recordingFetchConfig } from "./callRecordings.js";
import { callRecordingsDir, MAX_COPY_BYTES, noteCopyFailure, storeRecordingCopy } from "./recordingCopyStore.js";

/**
 * ДОГОНЯЛКА СТАРЫХ ЗАПИСЕЙ: забрать с АТС то, что записано до своей копии (29.11.2026).
 *
 * Новые записи копируются сами при разборе звонка (recordingCopyStore.ts). Старые — эта задача:
 * раз в 15 минут (cron.ts, «call-recording-backfill») небольшая пачка, по одному файлу с паузой,
 * чтобы не забивать туннель до станции, по которому одновременно идут живые звонки.
 *
 * Рубильник `callRecordingBackfillEnabled` по умолчанию ВЫКЛЮЧЕН: архив качается с АТС, решение —
 * за владельцем. Замер 29.11.2026: 1088 записей в CRM, около 32 часов, на АТС mp3 ~8 МБ/час — вся
 * догонка ~270 МБ, при пачке 20 за 15 минут — около 14 часов.
 *
 * Идемпотентна: берёт только звонки без готовой копии; неудача копится в CallRecordingCopy.attempts,
 * после трёх неудач звонок больше не берётся (файл ротирован станцией или его нет), повтор — не
 * раньше чем через сутки.
 */

export const BACKFILL_BATCH = 20;
const BACKFILL_PAUSE_MS = 1_000;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 24 * 3_600_000;

export interface BackfillResult {
  skipped?: "switch_off" | "not_configured";
  copied: number;
  failed: number;
  bytes: number;
}

export async function runCallRecordingBackfill(
  /** `onlyIds` — догнать только эти звонки (тесты и разовый ручной запуск по списку). */
  options: { batch?: number; pauseMs?: number; now?: Date; onlyIds?: string[] } = {},
): Promise<BackfillResult> {
  const result: BackfillResult = { copied: 0, failed: 0, bytes: 0 };
  if (!(await automationSwitchOn("callRecordingBackfillEnabled"))) return { ...result, skipped: "switch_off" };
  if (!(await automationSwitchOn("callRecordingLocalCopyEnabled"))) return { ...result, skipped: "switch_off" };
  const config = recordingFetchConfig();
  if (!callRecordingsDir() || !config) return { ...result, skipped: "not_configured" };

  const now = options.now ?? new Date();
  const calls = await prisma.interaction.findMany({
    where: {
      type: "CALL",
      recordingUrl: { not: null },
      ...(options.onlyIds ? { id: { in: options.onlyIds } } : {}),
      OR: [
        { recordingCopy: { is: null } },
        {
          recordingCopy: {
            // failedAt: null — копия была, но файл пропал из тома (readRecordingCopy обнулил storagePath без отметки
            // неудачи): такой звонок тоже догоняем, иначе он навсегда остаётся без своей копии (ревью PR #551).
            is: {
              storagePath: null,
              attempts: { lt: MAX_ATTEMPTS },
              OR: [{ failedAt: null }, { failedAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } }],
            },
          },
        },
      ],
    },
    // Свежие первыми: их чаще слушают, и у станции они точно ещё не ротированы.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: Math.max(1, Math.min(options.batch ?? BACKFILL_BATCH, 100)),
    select: { id: true, createdAt: true, recordingUrl: true },
  });

  for (const [index, call] of calls.entries()) {
    if (index > 0 && (options.pauseMs ?? BACKFILL_PAUSE_MS) > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.pauseMs ?? BACKFILL_PAUSE_MS));
    }
    const source = call.recordingUrl!;
    try {
      const { buffer, path: found } = await fetchRecording(source, isLegacyRecording(source) ? { baseUrl: "", token: null } : config);
      if (buffer.length > MAX_COPY_BYTES) {
        await noteCopyFailure(call.id, found, `файл больше потолка ${MAX_COPY_BYTES} байт`);
        result.failed += 1;
        continue;
      }
      const stored = await storeRecordingCopy(call, buffer, found);
      if (stored) {
        result.copied += 1;
        result.bytes += stored.bytes;
      } else {
        await noteCopyFailure(call.id, found, "копия не записалась");
        result.failed += 1;
      }
    } catch (err) {
      await noteCopyFailure(call.id, source, describeError(err));
      result.failed += 1;
    }
  }
  if (calls.length) {
    console.log(`[копия записей] догонялка: сохранено ${result.copied}, не вышло ${result.failed}, ${Math.round(result.bytes / 1024)} КБ`);
  }
  return result;
}
