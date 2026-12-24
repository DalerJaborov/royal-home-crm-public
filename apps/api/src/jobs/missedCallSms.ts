import { z } from "zod";
import { sendMissedCallSms } from "../lib/telephony/missedCallFollowup.js";
import { logSystemError } from "../lib/systemError.js";
import type { JobHandler } from "./registry.js";

/**
 * СМС ПОСЛЕ ПРОПУЩЕННОГО ЗВОНКА — ЧЕРЕЗ 15 МИНУТ (24.12.2026, lib/telephony/missedCallFollowup.ts).
 *
 * Ставится из finishIncomingCall с отложенным стартом. Перед отправкой всё проверяется заново (поговорили,
 * набирал агент, человек написал, просил не писать, рабочее время). Отказ по любой причине — не ошибка: задание
 * считается выполненным. Сама отправка идёт через единственную дверь sendSms; повторов СМС не делаем (отказ
 * провайдера уже записан в журнал, а попытка — в SmsMessage и считается для предела «раз в 30 дней»).
 */
const schema = z.object({
  phone: z.string(),
  clientId: z.string().nullable().optional(),
  callSource: z.string().nullable().optional(),
  incomingCallId: z.string().nullable().optional(),
  missedAt: z.string(),
});

export const missedCallSmsJob: JobHandler<z.infer<typeof schema>> = {
  type: "missed-call-sms",
  schema,
  backoff: (attempt) => Math.min(2 ** attempt, 8) * 60_000,
  async run(payload) {
    const missedAt = new Date(payload.missedAt);
    const result = await sendMissedCallSms({
      phone: payload.phone,
      clientId: payload.clientId ?? null,
      callSource: payload.callSource ?? null,
      incomingCallId: payload.incomingCallId ?? null,
      missedAt: Number.isNaN(missedAt.getTime()) ? null : missedAt,
    });
    // «error» — непредвиденный сбой (база): пробуем ещё раз по лесенке очереди; остальное — окончательное решение.
    if (result.status === "error") throw new Error("СМС после пропущенного звонка: сбой при отправке");
  },
  async onGiveUp(payload) {
    await logSystemError("background-jobs", `СМС после пропущенного звонка не отправлена после всех попыток (${payload.incomingCallId ?? "звонок без записи"})`, { dedupKey: "missed-call-sms-giveup" });
  },
};
