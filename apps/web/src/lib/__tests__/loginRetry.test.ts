import { describe, expect, it } from "vitest";
import { ApiError } from "../apiError";
import { loginBlockInfo, loginBlockText, loginRetryAfterMs } from "../loginRetry";

describe("login resend deadline from API errors", () => {
  it("reads the server countdown from JSON data instead of the Error root", () => {
    expect(loginRetryAfterMs(new ApiError("old message: 3 seconds", 429, { resendAfterSec: 26 }, 30_000))).toBe(26_000);
  });
  it("uses remaining transport cooldown when a repeat is blocked locally", () => {
    expect(loginRetryAfterMs(new ApiError("retry", 429, undefined, 2_000))).toBe(2_000);
  });
  it("does not mistake auth/provider errors for an ordinary cooldown", () => {
    expect(loginRetryAfterMs(new ApiError("unavailable", 503, {}))).toBeNull();
    expect(loginRetryAfterMs(new Error("network"))).toBeNull();
  });
  it("rejects invalid server values and retains a bounded fallback", () => {
    expect(loginRetryAfterMs(new ApiError("retry", 429, { resendAfterSec: -5 }, 4000))).toBe(4000);
    expect(loginRetryAfterMs(new ApiError("retry", 429, { resendAfterSec: "3" }))).toBe(60_000);
  });
});

describe("блок «5 кодов за час» (503 с retryAt)", () => {
  it("читает время снятия и Telegram, текст — в часах Душанбе (UTC+5)", () => {
    const info = loginBlockInfo(new ApiError("many", 503, { retryAt: "2026-11-25T07:05:00.000Z", telegramAvailable: true }));
    expect(info?.telegramAvailable).toBe(true);
    expect(loginBlockText(info!)).toBe(
      "Код уже запрашивали 5 раз за час. Подождите до 12:05 (по Душанбе) или попросите директора сбросить блок."
    );
  });
  it("суточные пределы (23.12.2026): своя подсказка, «завтра», если снимется на следующий день", () => {
    const now = new Date("2026-11-25T07:00:00.000Z"); // 12:00 по Душанбе
    const codes = loginBlockInfo(new ApiError("many", 503, { retryAt: "2026-11-26T05:30:00.000Z", reason: "day-codes" }));
    expect(codes?.reason).toBe("day-codes");
    expect(loginBlockText(codes!, now)).toBe(
      "С нового устройства сегодня запрашивали слишком много кодов. Войдите с устройства, где вы уже входили, или подождите до завтра 10:30 (по Душанбе). Директор может сбросить блок."
    );
    const wrong = loginBlockInfo(new ApiError("many", 503, { retryAt: "2026-11-25T13:00:00.000Z", reason: "day-wrong" }));
    expect(loginBlockText(wrong!, now)).toBe(
      "Слишком много неверных кодов за сутки. Подождите до 18:00 (по Душанбе) или попросите директора сбросить блок."
    );
    expect(loginBlockInfo(new ApiError("many", 503, { retryAt: "2026-11-25T13:00:00.000Z", reason: "что-то" }))?.reason).toBeUndefined();
  });
  it("без retryAt или с мусором — null, обычное сообщение остаётся", () => {
    expect(loginBlockInfo(new ApiError("many", 503, {}))).toBeNull();
    expect(loginBlockInfo(new ApiError("many", 503, { retryAt: "не дата" }))).toBeNull();
    expect(loginBlockInfo(new ApiError("x", 429, { retryAt: "2026-11-25T07:05:00.000Z" }))).toBeNull();
  });
});
