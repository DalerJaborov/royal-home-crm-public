import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";

/**
 * ОДНО СКАЧИВАНИЕ СО СТАНЦИИ ЗА РАЗ (07.12.2026).
 *
 * Файлы записей едут с АТС по тому же ssh-туннелю, что и команды звонков (ARI/AMI):
 * одно TCP-соединение ~1,1 Мбит/с. Два файла одновременно не едут быстрее — они
 * вдвое дольше держат туннель занятым, и команды звонков стоят в очереди за ними
 * (разбор окон StationOutage, см. recordingCompression.ts). Поэтому любое скачивание
 * файла записи со станции идёт через эту дверь, строго по одному.
 *
 * ДВА СЛОЯ, ПОТОМУ ЧТО ПРОЦЕССОВ ДВА. API (конвейер сразу после звонка,
 * «послушать запись») и worker (догоняющий поиск, повтор расшифровки) качают с одной
 * станции. Очередь в памяти держит порядок внутри процесса без лишних запросов к
 * базе; advisory-замок Postgres — между процессами (тот же приём, что у
 * синхронизации рекламы, lib/ads/syncMetaAds.ts). Замок транзакционный и снимается
 * сам при любом завершении, в том числе при падении процесса.
 *
 * СРОК — ОБЩИЙ С САМИМ СКАЧИВАНИЕМ. Ожидание очереди входит в тот же бюджет, что и
 * скачивание (FETCH_BUDGET_MS в callRecordings.ts): «послушать запись» не может
 * висеть дольше прежнего худшего случая из-за того, что впереди чужой файл.
 *
 * База недоступна — скачиваем без межпроцессного замка (очередь в памяти остаётся):
 * запись разговора важнее порядка, а при лежащей базе скачанное всё равно некуда
 * сохранить, так что лишней нагрузки на туннель это не даст.
 */

/** Ключ advisory-замка (произвольная константа проекта, рядом с ADS_SYNC_LOCK_ID). */
export const STATION_DOWNLOAD_LOCK_ID = 7_310_030_207;
const LOCK_POLL_MS = 500;
/** Запас жизни транзакции-держателя сверх срока скачивания: таймаут fetch уже стоит на сроке. */
const LOCK_TX_MARGIN_MS = 15_000;

export class StationDownloadBusyError extends Error {
  constructor(message = "станция занята другим скачиванием записи дольше отведённого времени") {
    super(message);
    this.name = "StationDownloadBusyError";
  }
}

let localTail: Promise<unknown> = Promise.resolve();

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Выполнить `fn` (одно скачивание со станции), когда станция свободна от других
 * скачиваний. `deadline` — момент (мс), после которого ждать дальше нельзя: тогда
 * StationDownloadBusyError. Ошибки самого `fn` пробрасываются как есть.
 */
export function withStationDownloadSlot<T>(deadline: number, fn: () => Promise<T>): Promise<T> {
  const run = localTail.then(
    () => withCrossProcessLock(deadline, fn),
    () => withCrossProcessLock(deadline, fn)
  );
  localTail = run.catch(() => undefined);
  return run;
}

async function withCrossProcessLock<T>(deadline: number, fn: () => Promise<T>): Promise<T> {
  for (;;) {
    if (Date.now() >= deadline) throw new StationDownloadBusyError();
    let started = false;
    let outcome: { value: T } | null;
    try {
      outcome = await prisma.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<{ locked: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(${STATION_DOWNLOAD_LOCK_ID}::bigint) AS locked`;
          if (!rows[0]?.locked) return null;
          started = true;
          return { value: await fn() };
        },
        { timeout: Math.max(1_000, deadline - Date.now()) + LOCK_TX_MARGIN_MS, maxWait: 5_000 }
      );
    } catch (err) {
      // Упало само скачивание — это его ошибка, наверх как есть.
      if (started) throw err;
      // Не смогли даже спросить замок (база, пул соединений) — качаем без него.
      console.warn(`[запись] замок скачивания со станции недоступен, качаем без него: ${describeError(err)}`);
      return fn();
    }
    if (outcome) return outcome.value;
    await sleep(Math.min(LOCK_POLL_MS, Math.max(0, deadline - Date.now())));
  }
}
