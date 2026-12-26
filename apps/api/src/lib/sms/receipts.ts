/**
 * СТАТУС ДОСТАВКИ СМС — ОДНА ДВЕРЬ (26.12.2026).
 *
 * Payom иногда присылает вебхук раньше, чем `sendSms` успела записать строку `SmsMessage`: обновлять было нечего, ответ
 * 200, повторов у Payom нет, и окончательный отказ терялся. Вебхук сначала кладёт квитанцию в `RecruitmentSmsReceipt`
 * (имя историческое: туда ложатся ВСЕ квитанции по номеру сообщения Payom, хранится самая свежая по времени события),
 * а сверка зовётся с двух сторон: из вебхука и сразу после записи строки. Кто бы ни пришёл вторым, статус найдёт строку.
 */
import { prisma } from "../../db.js";
import { logSystemError } from "../systemError.js";
import { PAYOM_NOT_DELIVERED } from "./payom.js";

export const SMS_PURPOSE_LABELS: Record<string, string> = {
  LOGIN_CODE: "код входа",
  PROPERTY_SHARE: "объект клиенту",
  CALL_PROPERTIES: "объекты после звонка",
  SHOWING_CONFIRM: "показ по звонку",
  TEST: "проверка",
  MISSED_CALL_WA: "после пропущенного звонка",
  OWNER_REPORT: "отчёт собственнику",
  STAFF_WELCOME: "приглашение сотруднику",
};

/** Переносит сохранённую квитанцию в журнал СМС. Возвращает новый статус или null, если менять нечего. */
export async function applySmsReceipt(providerMessageId: string): Promise<string | null> {
  const receipt = await prisma.recruitmentSmsReceipt.findUnique({ where: { providerId: providerMessageId } });
  if (!receipt) return null;
  const { status, occurredAt: at } = receipt;

  // Одним условным UPDATE: вебхуки приходят вразнобой и могут прийти дважды —
  // пишется только более свежий, повтор того же события ничего не меняет.
  const updated = await prisma.smsMessage.updateMany({
    where: { provider: "payom", providerMessageId, OR: [{ deliveryStatusAt: null }, { deliveryStatusAt: { lt: at } }] },
    data: { deliveryStatus: status, deliveryStatusAt: at },
  });
  if (updated.count === 0) return null;

  if (PAYOM_NOT_DELIVERED.some((bad) => bad === status)) {
    const row = await prisma.smsMessage.findFirst({ where: { provider: "payom", providerMessageId }, select: { purpose: true } });
    // Без номера и id в тексте: одинаковые отказы складываются в одну строку журнала.
    void logSystemError(
      "sms",
      `СМС не доставлено (${SMS_PURPOSE_LABELS[row?.purpose ?? ""] ?? row?.purpose ?? "?"}): Payom вернул ${status}. ` +
        "Если так со всеми — проверьте в кабинете payom.tj, одобрено ли имя отправителя и есть ли баланс."
    );
  }
  return status;
}
