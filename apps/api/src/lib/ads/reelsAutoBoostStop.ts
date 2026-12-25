import { REEL_AD_BUSY_CODE, REEL_AD_LIVE_CODE, type ReelsAutoBoostSettings } from "@royal-home/shared";
import { prisma } from "../../db.js";
import type { ReelAutoBoostAd } from "../../generated/prisma/client.js";
import { raiseCriticalAlarm } from "../channelKeyAlarm.js";
import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";
import { loadMetaAdsCredentials, MetaAdsTokenError, MetaRateLimitError, type MetaAdsCredentials } from "./metaAdsApi.js";
import { answerWithin, isLiveMode, withReelAdsLock } from "./reelsAutoBoostControl.js";
import { fetchAdStatus, isStoppedStatus, setAdStatus } from "./reelsAutoBoostMeta.js";

/**
 * ОДНА ДВЕРЬ ОСТАНОВКИ РЕКЛАМЫ РОЛИКОВ (25.12.2026).
 *
 * Правило, на котором держатся деньги: status = ACTIVE пишется ДО включения в Meta и снимается
 * только ПОСЛЕ того, как Meta подтвердила паузу. Поэтому «в базе нет ACTIVE» значит «реклама не
 * тратит», а не наоборот. Все, кто останавливает (выключатель, пробный режим, смена группы, продажа,
 * стоп-лосс, потолок, «удалить навсегда»), идут сюда; сюда же стекается тревога, если пауза не прошла.
 *
 * Для паузы нужны только маркер и номер объявления: отвязанный Instagram, чужая валюта или
 * недоступная группа ей не мешают.
 */

/** Одна метка на «реклама идёт без присмотра»: не чаще раза в час, пока есть активные. */
export const REEL_ADS_STOP_ALARM_TAG = "reels-autoboost-uncontrolled";
const ALARM_EVERY_MS = 60 * 60_000;
const REASON_MAX = 480;
/** Сколько объявлений ставим на паузу разом: 30 подряд по 20 секунд при больной Meta не влезли бы в проход. */
const STOP_BATCH = 5;

export function trimReason(text: string): string {
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text;
}

export interface StopRequest {
  row: ReelAutoBoostAd;
  reason: string;
  /** Пауза только из-за потолка трат: позже ролик может включиться снова. */
  byCap?: boolean;
  /** FAILED — включение не подтвердилось, попытку можно повторить; иначе PAUSED. */
  finalStatus?: "PAUSED" | "FAILED";
}

export interface StopOutcome {
  stopped: string[];
  /** Meta паузу не подтвердила: строки остаются ACTIVE, следующий проход повторит. */
  failed: string[];
}

/** Маркер рекламы; отказ чтения — null, а не исключение: остановка должна дойти до тревоги. */
export async function loadAdsCredentialsSafe(): Promise<MetaAdsCredentials | null> {
  try {
    const creds = await loadMetaAdsCredentials();
    return creds.token ? creds : null;
  } catch (err) {
    await logSystemError("ads", `Автопродвижение роликов: маркер рекламы не прочитан — ${describeError(err)}`, {
      dedupKey: "reels-autoboost-token-read",
    });
    return null;
  }
}

async function pauseInMeta(creds: MetaAdsCredentials, adId: string): Promise<void> {
  try {
    await setAdStatus(creds, adId, "PAUSED");
  } catch (err) {
    if (err instanceof MetaAdsTokenError || err instanceof MetaRateLimitError) throw err;
    // Ответ мог потеряться, а объявление могли удалить руками: спрашиваем саму Meta.
    if (isStoppedStatus(await fetchAdStatus(creds, adId).catch(() => null))) return;
    throw err;
  }
}

/** Строка ровно в том виде, в каком мы её прочитали. Любая чужая запись меняет updatedAt, и условие не сходится. */
export const rowSnapshot = (row: ReelAutoBoostAd) => ({
  id: row.id,
  status: row.status,
  attempts: row.attempts,
  metaAdId: row.metaAdId,
  activationPending: row.activationPending,
  updatedAt: row.updatedAt,
});

/** Сколько раз повторяем паузу, если строку тем временем меняет другой проход. */
const STOP_WRITE_TRIES = 3;

/**
 * Поставить на паузу. Не бросает: каждая неудача остаётся в строке и уходит срочной тревогой.
 *
 * Запись условная: замок мог потеряться, и пока мы ставили паузу, другой проход включил объявление снова.
 * Строка изменилась — перечитываем и ставим на паузу ещё раз; чужую запись не затираем.
 */
export async function stopReelAds(
  requests: StopRequest[],
  { creds, now, deadline }: { creds: MetaAdsCredentials | null; now: Date; deadline: number }
): Promise<StopOutcome> {
  const outcome: StopOutcome = { stopped: [], failed: [] };
  let blocked: string | null = creds ? null : "не подключён маркер рекламы Meta";
  let firstError: string | null = null;

  const pause = async (adId: string | null) => {
    if (!adId) return;
    if (blocked) throw new Error(blocked);
    if (Date.now() >= deadline) throw new Error("не хватило времени прохода");
    await pauseInMeta(creds!, adId);
  };

  /** Пауза «до завтра» — только если до неё объявление точно шло: стоящее остановил человек, неизвестное не включаем. */
  const wasRunning = async (adId: string | null) =>
    !!adId && !blocked && Date.now() < deadline && (await fetchAdStatus(creds!, adId).catch(() => null)) === "ACTIVE";

  const stopOne = async ({ row, reason, byCap, finalStatus }: StopRequest): Promise<void> => {
    const adId = row.metaAdId;
    try {
      const pausedByCap = byCap === true && (await wasRunning(adId));
      let current = row;
      for (let attempt = 0; attempt < STOP_WRITE_TRIES; attempt++) {
        await pause(adId);
        const written = await prisma.reelAutoBoostAd.updateMany({
          where: rowSnapshot(current),
          data: {
            status: finalStatus ?? "PAUSED",
            reason: trimReason(`пауза: ${reason}`),
            activationPending: false,
            stopRequestedAt: null,
            pausedByCap,
            lastCheckedAt: now,
          },
        });
        const fresh = written.count > 0 ? null : await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } });
        if (written.count > 0 || !fresh || fresh.metaAdId !== adId || fresh.status !== "ACTIVE") {
          // Запись чужая или уже закрыта: её не трогаем, но своё объявление могли включить после нашей паузы.
          if (written.count === 0) await pause(adId);
          outcome.stopped.push(row.id);
          return;
        }
        current = fresh;
      }
      throw new Error("запись об объявлении всё время меняет другой проход");
    } catch (err) {
      const why = describeError(err);
      // Маркер умер или лимит запросов: остальные получат тот же отказ, не долбим.
      if (err instanceof MetaAdsTokenError || err instanceof MetaRateLimitError) blocked = why;
      const kept = await prisma.reelAutoBoostAd
        .updateMany({
          where: { id: row.id, status: "ACTIVE", metaAdId: adId },
          data: { stopRequestedAt: row.stopRequestedAt ?? now, reason: trimReason(`не удалось остановить (${reason}): ${why}`) },
        })
        .catch(() => null);
      if (kept?.count === 0) {
        // Строку уже закрыли без нас (директор подтвердил остановку в Ads Manager) или удалили с объектом: тревожить не о чем.
        const fresh = await prisma.reelAutoBoostAd.findUnique({ where: { id: row.id } }).catch(() => undefined);
        if (fresh === null || (fresh && fresh.metaAdId === adId)) return;
      }
      firstError ??= why;
      outcome.failed.push(row.id);
    }
  };

  for (let i = 0; i < requests.length; i += STOP_BATCH) {
    await Promise.all(requests.slice(i, i + STOP_BATCH).map(stopOne));
  }
  if (outcome.failed.length > 0) {
    await raiseReelAdsAlarm(`Не удалось поставить на паузу объявлений: ${outcome.failed.length}. Причина: ${firstError}.`);
  }
  return outcome;
}

/** Включённое в Meta объявление, за которым в CRM нет своей строки: только пауза, записывать некуда. */
export async function stopStrayAd(creds: MetaAdsCredentials, adId: string): Promise<boolean> {
  try {
    await pauseInMeta(creds, adId);
    return true;
  } catch (err) {
    await raiseReelAdsAlarm(`Не удалось поставить на паузу объявление ${adId}. Причина: ${describeError(err)}.`);
    return false;
  }
}

/** Идущее по CRM объявление в Meta уже стоит или удалено (остановил человек): закрыть строку. Бросает, если статус не прочитан. */
export async function closeIfStoppedInMeta(creds: MetaAdsCredentials, row: ReelAutoBoostAd, now: Date): Promise<boolean> {
  if (!row.metaAdId || !isStoppedStatus(await fetchAdStatus(creds, row.metaAdId))) return false;
  const closed = await prisma.reelAutoBoostAd.updateMany({
    where: rowSnapshot(row),
    data: {
      status: "PAUSED",
      reason: "пауза: объявление остановлено или удалено в Ads Manager",
      stopRequestedAt: null,
      pausedByCap: false,
      lastCheckedAt: now,
    },
  });
  return closed.count > 0;
}

/** Срочная тревога директору: реклама роликов тратит деньги, а CRM ею не управляет. */
export async function raiseReelAdsAlarm(what: string): Promise<void> {
  await logSystemError("ads", `Автопродвижение роликов: ${what}`, {
    dedupKey: REEL_ADS_STOP_ALARM_TAG,
    dedupWindowMs: ALARM_EVERY_MS,
    silent: true,
  });
  await raiseCriticalAlarm({
    tag: REEL_ADS_STOP_ALARM_TAG,
    title: "Реклама роликов идёт без присмотра",
    body: `Поставьте объявления на паузу в Ads Manager. ${what}`,
    url: "/settings?tab=channels",
    everyMs: ALARM_EVERY_MS,
  });
}

/** Почему по нынешним настройкам объявление не имеет права идти (null — имеет). */
function notAllowedReason(row: ReelAutoBoostAd, s: ReelsAutoBoostSettings): string | null {
  if (!s.enabled) return "автопродвижение выключено";
  if (!isLiveMode(s)) return "включён пробный режим";
  if (row.metaAdSetId && row.metaAdSetId !== s.adSetId) return "сменилась группа объявлений";
  return null;
}

/** Остановить всё, что не имеет права идти по настройкам. Звать под замком withReelAdsLock. */
export async function stopReelAdsNotAllowed(
  settings: ReelsAutoBoostSettings,
  now: Date,
  deadline: number
): Promise<StopOutcome> {
  await forgetCapPauses(settings);
  const rows = await prisma.reelAutoBoostAd.findMany({ where: { status: "ACTIVE" } });
  const requests = rows.flatMap((row) => {
    const reason = notAllowedReason(row, settings);
    return reason ? [{ row, reason }] : [];
  });
  if (requests.length === 0) return { stopped: [], failed: [] };
  return stopReelAds(requests, { creds: await loadAdsCredentialsSafe(), now, deadline });
}

/**
 * Забыть «включить снова, когда появится запас». Выключили, вернули пробный режим или сменили группу — реклама
 * сама обратно не включается, даже если настройку потом вернут.
 */
export async function forgetCapPauses(settings: ReelsAutoBoostSettings): Promise<void> {
  await prisma.reelAutoBoostAd.updateMany({
    where: {
      pausedByCap: true,
      ...(isLiveMode(settings) && settings.adSetId && { OR: [{ metaAdSetId: null }, { metaAdSetId: { not: settings.adSetId } }] }),
    },
    data: { pausedByCap: false },
  });
}

/** Сколько объявлений ещё останавливаем — для экрана. */
export async function countStoppingReelAds(settings: ReelsAutoBoostSettings): Promise<number> {
  const rows = await prisma.reelAutoBoostAd.findMany({ where: { status: "ACTIVE" } });
  return rows.filter((row) => row.stopRequestedAt !== null || notAllowedReason(row, settings) !== null).length;
}

const PURGE_LOCK_WAIT_MS = 8_000;
/** Человек ждёт ответа не дольше 25 с: на паузу и замок отдаём 20, остальное — запас самому удалению. */
const PURGE_ANSWER_MS = 20_000;

export const REEL_AD_STILL_LIVE =
  "Ролик этого объекта ещё в рекламе, и поставить её на паузу не получилось. Остановите объявление в Ads Manager и попробуйте снова.";
const REEL_AD_META_SILENT = "Meta не отвечает, попробуйте позже. Ролик этого объекта ещё в рекламе, поэтому объект не удалён.";

export interface PurgeRefusal {
  error: string;
  /** REEL_AD_LIVE_CODE — директор может подтвердить остановку сам; REEL_AD_BUSY_CODE — надо просто подождать. */
  code: typeof REEL_AD_LIVE_CODE | typeof REEL_AD_BUSY_CODE;
}

/**
 * Перед «удалить навсегда»: строка журнала уйдёт каскадом вместе с объектом, и включённое объявление
 * осталось бы без номера в CRM. null — можно удалять; иначе — почему пока нельзя.
 */
export async function stopReelAdsBeforePurge(propertyId: string): Promise<PurgeRefusal | null> {
  if ((await countLiveReelAds(prisma, propertyId)) === 0) return null;
  const work = stopForPurge(propertyId).catch(async (err): Promise<PurgeRefusal> => {
    await logSystemError("ads", `Автопродвижение роликов: пауза перед удалением объекта прервалась — ${describeError(err)}`, {
      dedupKey: "reels-autoboost-purge",
    });
    return { error: REEL_AD_STILL_LIVE, code: REEL_AD_LIVE_CODE };
  });
  return answerWithin<PurgeRefusal | null>(work, PURGE_ANSWER_MS, { error: REEL_AD_META_SILENT, code: REEL_AD_LIVE_CODE });
}

async function stopForPurge(propertyId: string): Promise<PurgeRefusal | null> {
  const got = await withReelAdsLock(async () => {
    const rows = await prisma.reelAutoBoostAd.findMany({ where: { propertyId, status: "ACTIVE" } });
    const now = new Date();
    return stopReelAds(
      rows.map((row) => ({ row, reason: "объект удаляют навсегда" })),
      { creds: await loadAdsCredentialsSafe(), now, deadline: now.getTime() + PURGE_ANSWER_MS }
    );
  }, PURGE_LOCK_WAIT_MS);
  if (!got) {
    return { error: "Сейчас идёт проверка рекламы роликов, подождите минуту и нажмите «Удалить навсегда» ещё раз.", code: REEL_AD_BUSY_CODE };
  }
  return got.value.failed.length > 0 ? { error: REEL_AD_STILL_LIVE, code: REEL_AD_LIVE_CODE } : null;
}

const CONFIRM_STATUS_MS = 5_000;

/**
 * Директор говорит, что сам остановил рекламу объекта в Ads Manager. Сначала спрашиваем Meta (не дольше 5 с):
 * «включено» — null, подтверждать нечего. Не ответила — верим, но номер объявления запоминаем отдельно от
 * объекта, и checkReleasedAds сверяет его, пока Meta не подтвердит остановку. Возвращает номера для журнала.
 */
export async function confirmReelAdsStoppedByHand(propertyId: string, now = new Date()): Promise<string[] | null> {
  const rows = await prisma.reelAutoBoostAd.findMany({ where: { propertyId, status: "ACTIVE" } });
  const ids = rows.flatMap((r) => r.metaAdId ?? []);
  // Ответы собираем поштучно: одно молчащее объявление не должно прятать «включено» у другого.
  const known = new Map<string, string | null>();
  await answerWithin(
    (async () => {
      const creds = await loadAdsCredentialsSafe();
      if (creds) await Promise.all(ids.map(async (id) => known.set(id, await fetchAdStatus(creds, id).catch(() => null))));
    })(),
    CONFIRM_STATUS_MS,
    undefined
  );
  if ([...known.values()].includes("ACTIVE")) return null;
  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      const closed = await tx.reelAutoBoostAd.updateMany({
        where: { id: row.id, status: "ACTIVE", metaAdId: row.metaAdId },
        data: {
          status: "PAUSED",
          reason: "пауза: директор подтвердил, что остановил рекламу в Ads Manager",
          activationPending: false,
          stopRequestedAt: null,
          pausedByCap: false,
          lastCheckedAt: now,
        },
      });
      if (closed.count === 0 || !row.metaAdId || isStoppedStatus(known.get(row.metaAdId) ?? null)) continue;
      const release = { metaAdSetId: row.metaAdSetId, releasedAt: now, confirmedAt: null };
      await tx.reelAutoBoostReleasedAd.upsert({ where: { metaAdId: row.metaAdId }, create: { metaAdId: row.metaAdId, ...release }, update: release });
    }
  });
  return ids;
}

/** Есть ли у объекта объявление, которое может тратить деньги. */
export function countLiveReelAds(db: Pick<typeof prisma, "reelAutoBoostAd">, propertyId: string): Promise<number> {
  return db.reelAutoBoostAd.count({ where: { propertyId, status: "ACTIVE" } });
}
