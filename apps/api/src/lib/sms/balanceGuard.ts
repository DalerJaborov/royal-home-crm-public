import { describeError } from "../describeError.js";
import { logSystemError } from "../systemError.js";

/**
 * ОСТАТОК СЧЁТА БЕРЕЖЁМ ДЛЯ КОДОВ ВХОДА (24.12.2026, владелец: деньги на СМС кончились, сотрудники не могли войти).
 *
 * Ниже SMS_RESERVE_TJS любая СМС, кроме кода входа и проверки владельца, не отправляется: остаток нужен, чтобы
 * люди могли войти. Остаток спрашиваем у провайдера не чаще раза в 10 минут и запоминаем в процессе; суточная
 * проверка (balanceWatch) тоже обновляет запоминаемое значение. Не смогли узнать остаток — не блокируем (лучше
 * отправить, чем потерять клиента из-за сбоя чтения).
 */
export const SMS_RESERVE_TJS = 15;
const CACHE_MS = 10 * 60_000;
/** Назначения, которым остаток нужен всегда: вход людей и проверка, которую запускает владелец. */
const ALWAYS_ALLOWED = new Set<string>(["LOGIN_CODE", "TEST"]);

let known: { balance: number; at: number } | null = null;

export function rememberSmsBalance(balance: number, at: number = Date.now()): void {
  known = { balance, at };
}

/** Только для тестов. */
export function __resetSmsBalanceForTests(): void {
  known = null;
}

export async function smsReserveRefusal(purpose: string, read: () => Promise<{ ok: true; balance: number; currency: string } | { ok: false; error: string }>, now: number = Date.now()): Promise<string | null> {
  if (ALWAYS_ALLOWED.has(purpose)) return null;
  try {
    if (!known || now - known.at > CACHE_MS) {
      const r = await read();
      if (!r.ok || r.currency !== "TJS") return known && known.balance < SMS_RESERVE_TJS ? refusal(known.balance) : null;
      rememberSmsBalance(r.balance, now);
    }
    return known!.balance < SMS_RESERVE_TJS ? refusal(known!.balance) : null;
  } catch (err) {
    void logSystemError("sms", `Остаток СМС для проверки запаса не получен: ${describeError(err)}`, { dedupKey: "sms-reserve-read", dedupWindowMs: 6 * 60 * 60_000, silent: true });
    return null;
  }
}

function refusal(balance: number): string {
  return `На счёте СМС осталось ${Math.round(balance * 100) / 100} TJS: остаток берегут для кодов входа, остальные СМС временно не отправляются. Пополните счёт у провайдера`;
}
