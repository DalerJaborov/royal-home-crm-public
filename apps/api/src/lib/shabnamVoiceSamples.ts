import { prisma } from "../db.js";
import { sendAssistantVoiceReply } from "../telegram/assistantVoice.js";
import type { AssistantSpeechLanguage } from "../telegram/assistantReply.js";

/**
 * ОБРАЗЦЫ ГОЛОСА ШАБНАМ СОТРУДНИКУ — ОДНА ДВЕРЬ (владелец 06.12.2026).
 *
 * Фон, эхо комнаты и приветствия в голосовых Шабнам (рубильники shabnamAmbientVoiceEnabled и
 * shabnamAmbientVoiceRuEnabled) по умолчанию ВЫКЛЮЧЕНЫ: владелец сначала слушает. Кнопка «Прислать мне образцы»
 * в Настройках (POST /api/v1/settings/shabnam-voice-samples) отправляет три коротких голосовых с ВКЛЮЧЁННЫМИ фоном,
 * приветствием и тёплым тоном, независимо от рубильников (опция `preview` у sendAssistantVoiceReply).
 *
 * Получатель — ТОЛЬКО свой привязанный личный чат сотрудника из базы (Agent.telegramChatId): адреса во входе нет
 * вовсе, поэтому образцы нельзя отправить ни в группу, ни клиенту, ни чужому. Чат с отрицательным номером (группа)
 * отвергается ещё раз на всякий случай. Тексты — нейтральные фразы про недвижимость, без выдуманных фактов и цифр
 * (числа в голосе только словами). Таджикские фразы взяты из разговорника (tajik-phrasebook, live-agent-phrases):
 * обращение «шумо», без тире.
 */

export interface VoiceSample {
  id: "ru" | "tg1" | "tg2";
  language: AssistantSpeechLanguage;
  /** Что написано под голосовым (по-русски: это подпись для сотрудника). */
  label: string;
  text: string;
}

export const VOICE_SAMPLES: readonly VoiceSample[] = [
  {
    id: "ru", language: "ru", label: "Образец один из трёх: по-русски, с фоном и приветствием",
    text: "Здравствуйте! Нашла для вас трёхкомнатную квартиру в хорошем районе. Показ можно назначить на завтра. Вам удобнее утром или после обеда?",
  },
  {
    id: "tg1", language: "tg", label: "Образец два из трёх: по-таджикски, с фоном и приветствием",
    text: "Салом! Ташаккур, дархости шумо қабул шуд. Агенти мо ба зудӣ бо шумо тамос мегирад.",
  },
  {
    id: "tg2", language: "tg", label: "Образец три из трёх: по-таджикски, другая фраза",
    text: "Салом! Хонаи нав пайдо шуд, хоҳед дид? Агенти мо ҳамаи тафсилотро ба шумо мегӯяд.",
  },
];

/** Не чаще раза в две минуты на человека: каждый образец стоит знаков ElevenLabs. */
export const VOICE_SAMPLES_COOLDOWN_MS = 120_000;
const lastSentAt = new Map<string, number>();

/** Для тестов. */
export function resetVoiceSamplesCooldown(): void {
  lastSentAt.clear();
}

export type VoiceSamplesOutcome =
  | { ok: true; sent: Array<{ id: VoiceSample["id"]; language: AssistantSpeechLanguage; delivered: boolean }> }
  | { ok: false; status: number; code: "NO_TELEGRAM" | "NOT_PRIVATE" | "TOO_OFTEN" | "VOICE_UNAVAILABLE"; error: string; retryAfterSec?: number };

export async function sendVoiceSamplesToOwnTelegram(agentId: string, opts: { now?: Date } = {}): Promise<VoiceSamplesOutcome> {
  const me = await prisma.agent.findUnique({ where: { id: agentId }, select: { telegramChatId: true } });
  const chatId = me?.telegramChatId ? String(me.telegramChatId) : null;
  if (!chatId) return { ok: false, status: 409, code: "NO_TELEGRAM", error: "Привяжите свой Telegram в профиле: образцы придут туда" };
  // Личный чат в Telegram — положительный номер; отрицательный — группа или канал: туда образцы не уходят никогда.
  if (!/^\d+$/u.test(chatId)) return { ok: false, status: 409, code: "NOT_PRIVATE", error: "Образцы отправляются только в личный чат с Шабнам" };

  const nowMs = (opts.now ?? new Date()).getTime();
  const last = lastSentAt.get(agentId);
  if (last !== undefined && nowMs - last < VOICE_SAMPLES_COOLDOWN_MS) {
    const retryAfterSec = Math.ceil((VOICE_SAMPLES_COOLDOWN_MS - (nowMs - last)) / 1000);
    return { ok: false, status: 429, code: "TOO_OFTEN", retryAfterSec, error: `Образцы только что отправлены. Повторить можно через ${retryAfterSec} с` };
  }
  // Место занимается до отправки: двойное нажатие не пошлёт образцы дважды.
  lastSentAt.set(agentId, nowMs);

  const sent: Array<{ id: VoiceSample["id"]; language: AssistantSpeechLanguage; delivered: boolean }> = [];
  for (const sample of VOICE_SAMPLES) {
    const delivered = await sendAssistantVoiceReply(chatId, sample.text, undefined, sample.language, undefined, undefined, { preview: true, caption: sample.label });
    sent.push({ id: sample.id, language: sample.language, delivered });
  }
  if (!sent.some((s) => s.delivered)) {
    lastSentAt.delete(agentId);
    return { ok: false, status: 502, code: "VOICE_UNAVAILABLE", error: "Образцы не дошли: Telegram не принял сообщения (бот заблокирован или чат не найден) либо голос сейчас недоступен. Откройте чат с Шабнам, нажмите «Старт» и повторите; если не помогло, проверьте ключ голоса в «Здоровье системы»" };
  }
  return { ok: true, sent };
}
