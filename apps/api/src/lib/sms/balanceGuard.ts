import { prisma } from "../../db.js";
import { describeError } from "../describeError.js";
import { dushanbeDateString } from "../dushanbeTime.js";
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

/** Текст для сотрудника: без суммы и без «пополните» (это руководству, в тревоге о балансе). */
export const SMS_UNAVAILABLE_TEXT = "СМС временно недоступны: отправьте клиенту в WhatsApp";

function refusal(_balance: number): string {
  return SMS_UNAVAILABLE_TEXT;
}

/**
 * Известный остаток ниже запаса (без запроса к провайдеру): для очередей, которые не должны стучаться каждую минуту
 * (отчёт собственнику). Значение обновляют суточная проверка (раз в 4 часа) и любая отправка; старше 6 часов не верим.
 */
export function smsReserveKnownLow(now: number = Date.now()): boolean {
  return !!known && now - known.at < 6 * 60 * 60_000 && known.balance < SMS_RESERVE_TJS;
}

/** Сколько СМС не ушло из-за запаса: по дням и видам; «Баланс» в настройках СМС показывает сумму за 30 дней. */
export async function recordSmsReserveRefusal(purpose: string, now: Date = new Date()): Promise<void> {
  try {
    const day = dushanbeDateString(now);
    await prisma.smsReserveRefusal.upsert({
      where: { day_purpose: { day, purpose } },
      create: { day, purpose, count: 1 },
      update: { count: { increment: 1 } },
    });
  } catch (err) {
    void logSystemError("sms", `Счётчик отказов по запасу не записан: ${describeError(err)}`, { dedupKey: "sms-reserve-counter", dedupWindowMs: 6 * 60 * 60_000, silent: true });
  }
}

/** Отказы по запасу за N дней, по видам СМС (для экрана). */
export async function smsReserveRefusals(days = 30, now: Date = new Date()): Promise<Array<{ purpose: string; count: number }>> {
  const since = dushanbeDateString(new Date(now.getTime() - days * 24 * 60 * 60_000));
  const rows = await prisma.smsReserveRefusal.groupBy({ by: ["purpose"], where: { day: { gte: since } }, _sum: { count: true } });
  return rows.map((r) => ({ purpose: r.purpose, count: r._sum.count ?? 0 })).filter((r) => r.count > 0).sort((a, b) => b.count - a.count);
}
