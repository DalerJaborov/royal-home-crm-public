import { prisma } from "../db.js";
import { isTelegramEnabled, sendMessage } from "./api.js";
import { sendStaffNotice } from "./staffNotice.js";

/**
 * ТРЕВОГА РУКОВОДСТВУ В TELEGRAM: ОДНА ОТПРАВКА НА ВСЕХ (25.12.2026, аудит CRM часть 5, №3).
 *
 * Раньше этот путь жил внутри сторожа «бот замолчал» (lib/botSilenceWatch.ts). Теперь им же пользуется очередь
 * срочных тревог (lib/directorAlertQueue.ts), когда пуш три раза не дошёл ни до одного устройства. Нового канала
 * нет: это та же дверь сообщений сотрудникам (sendStaffNotice), с её правилами: «Не присылать такое», маска номеров
 * по праву получателя, журнал StaffNotice и ключ повода (второй раз тот же повод человеку не уйдёт).
 *
 * Сама ничего не решает: кому, когда и со звуком ли, говорит вызывающий. Не бросает.
 */
const TELEGRAM_TIMEOUT_MS = 20_000;

export interface AlarmTelegramResult {
  /** Скольким ушло сейчас. */
  sent: number;
  /** Скольким этот же повод уже уходил раньше (ключ повода занят). */
  already: number;
  /** У скольких привязан Telegram. 0: писать некуда. */
  bound: number;
  /** Кому не удалось и почему. */
  failed: Array<{ agentId: string; reason: string }>;
}

export async function sendAlarmTelegram(input: {
  agentIds: string[];
  title: string;
  body: string;
  /** Без звука (ночь). */
  silent: boolean;
  /** Ключ повода без получателя; к нему добавляется id сотрудника. */
  dedupKey?: string;
}): Promise<AlarmTelegramResult> {
  const result: AlarmTelegramResult = { sent: 0, already: 0, bound: 0, failed: [] };
  if (!isTelegramEnabled() || input.agentIds.length === 0) return result;
  const recipients = await prisma.agent.findMany({
    where: { id: { in: input.agentIds }, isActive: true, telegramChatId: { not: null } },
    select: { id: true },
    take: 50,
  });
  result.bound = recipients.length;
  const message = `${input.title}\n\n${input.body}`;
  await Promise.all(recipients.map(async (agent) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const status = await sendStaffNotice({
        agentId: agent.id,
        kind: "oversight",
        subject: input.title,
        ...(input.dedupKey ? { dedupKey: `${input.dedupKey}:${agent.id}` } : {}),
        deliver: (chatId, _rows, mask) => Promise.race([
          sendMessage(chatId, mask(message), undefined, undefined, { origin: "staff", singleAttempt: true, silent: input.silent }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Telegram не ответил за 20 секунд")), TELEGRAM_TIMEOUT_MS); }),
        ]),
      });
      if (status === "sent") result.sent++;
      else if (status === "duplicate") result.already++;
      // Дверь сама глотает сбой доставки и пишет общую строку; здесь понятная причина для вызывающего.
      else if (status === "failed") result.failed.push({ agentId: agent.id, reason: "Telegram не принял сообщение" });
    } catch (err) {
      result.failed.push({ agentId: agent.id, reason: err instanceof Error ? err.message : String(err) });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  return result;
}
