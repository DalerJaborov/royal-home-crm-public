import { ApiError } from "./apiError";

/** API errors keep JSON fields in data, not on the Error itself. The transport
 * also exposes Retry-After for locally suppressed requests during cooldown. */
export function loginRetryAfterMs(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.status !== 429) return null;
  const data = error.data as { resendAfterSec?: unknown } | null;
  if (typeof data?.resendAfterSec === "number" && Number.isFinite(data.resendAfterSec) && data.resendAfterSec >= 0) {
    return data.resendAfterSec * 1000;
  }
  return typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)
    ? Math.max(0, error.retryAfterMs) : 60_000;
}

/** Часы:минуты по Душанбе (UTC+5) для подсказки «подождите до HH:MM». */
export function dushanbeClock(date: Date): string {
  return new Intl.DateTimeFormat("ru-RU", { timeZone: "Asia/Dushanbe", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

export interface LoginBlockInfo {
  /** Когда блок снимется сам. */
  retryAt: Date;
  telegramAvailable: boolean;
  /**
   * Какой предел (23.12.2026): «hour» — 5 кодов за час; «day-codes» — много кодов с нового
   * устройства за сутки; «day-wrong» — много неверных кодов за сутки. Нет — старый сервер, как «hour».
   */
  reason?: "hour" | "day-codes" | "day-wrong";
}

/**
 * 503 «Слишком много кодов за час» (routes/auth.ts, blockedBody): сервер сообщает,
 * когда блок снимется. Без `retryAt` (старый сервер, другая ошибка 503) — null.
 */
export function loginBlockInfo(error: unknown): LoginBlockInfo | null {
  if (!(error instanceof ApiError) || error.status !== 503) return null;
  const data = error.data as { retryAt?: unknown; telegramAvailable?: unknown; reason?: unknown } | null;
  if (typeof data?.retryAt !== "string") return null;
  const retryAt = new Date(data.retryAt);
  if (Number.isNaN(retryAt.getTime())) return null;
  const reason = data.reason === "day-codes" || data.reason === "day-wrong" || data.reason === "hour" ? data.reason : undefined;
  return { retryAt, telegramAvailable: data.telegramAvailable === true, ...(reason ? { reason } : {}) };
}

/** Дата по Душанбе (UTC+5) — понять, снимется блок сегодня или завтра. */
function dushanbeDay(date: Date): string {
  return new Date(date.getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function loginBlockText(info: LoginBlockInfo, now: Date = new Date()): string {
  const until = `${dushanbeDay(info.retryAt) === dushanbeDay(now) ? "" : "завтра "}${dushanbeClock(info.retryAt)}`;
  if (info.reason === "day-codes") {
    return `С нового устройства сегодня запрашивали слишком много кодов. Войдите с устройства, где вы уже входили, или подождите до ${until} (по Душанбе). Директор может сбросить блок.`;
  }
  if (info.reason === "day-wrong") {
    return `Слишком много неверных кодов за сутки. Подождите до ${until} (по Душанбе) или попросите директора сбросить блок.`;
  }
  return `Код уже запрашивали 5 раз за час. Подождите до ${dushanbeClock(info.retryAt)} (по Душанбе) или попросите директора сбросить блок.`;
}
