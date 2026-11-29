/**
 * ТРЕНИРОВКА В ЛИЧКЕ TELEGRAM (режим «Стажёр», 29.11.2026). Перехват до помощницы.
 *
 * «тренировка» (можно с уточнением: «таджик», «русский», «продавец», «сложный», «голос») — Шабнам
 * выдаёт карточку учебной заявки и пишет первой репликой клиента. Дальше каждое сообщение — ход
 * стажёра, пока не «стоп», не показ, не уход клиента. Вне тренировки перехват ничего не делает и
 * отдаёт сообщение помощнице как обычно. Голосовое стажёра расшифровывается той же дверью, что у
 * помощницы; в голосовой тренировке клиент отвечает голосом своей личности (короткие реплики).
 *
 * Пробовать могут все сотрудники; учёт выпуска считает только стажёров (lib/trainee/progress.ts).
 */
import { sendMessage, type TelegramIncomingMessage } from "./api.js";
import { sendPersonaVoice } from "./assistantVoice.js";
import { logSystemError } from "../lib/systemError.js";
import { loadTraineeSettings, type TraineeConfig } from "../lib/trainee/config.js";
import {
  activeSession, addTtsChars, trainingVoiceAllowed, finishTraining, isStale, isTrainingStart, isTrainingStop, startTraining, trainingTurn,
  type PersonaSnapshot,
} from "../lib/trainee/session.js";

type Transcribe = (msg: TelegramIncomingMessage) => Promise<{ text: string } | { error: string }>;

export function personaVoiceId(p: Pick<PersonaSnapshot, "gender" | "lang">, voices: TraineeConfig["voices"]): string | undefined {
  const tg = p.lang === "tj";
  if (p.gender === "male") return tg ? voices.maleTg ?? voices.maleRu : voices.maleRu;
  return tg ? voices.femaleTg ?? voices.femaleRu : voices.femaleRu;
}

/** Реплика клиента: голосом, если тренировка голосовая и голос вышел; иначе текстом. */
async function say(chatId: string, sessionId: string, persona: PersonaSnapshot, text: string, voice: boolean): Promise<void> {
  if (voice) {
    const { config } = await loadTraineeSettings();
    // Месячный пакет знаков общий с помощницей и роликами: тренировка берёт не больше своей доли.
    if (!(await trainingVoiceAllowed(text.length, config.monthlyTtsChars))) {
      await sendMessage(chatId, text);
      return;
    }
    const spent = await sendPersonaVoice(chatId, text, persona.lang === "tj" ? "tg" : "ru", personaVoiceId(persona, config.voices));
    if (spent > 0) {
      await addTtsChars(sessionId, spent);
      return;
    }
  }
  await sendMessage(chatId, text);
}

/** true — сообщение съела тренировка; false — пусть отвечает помощница. Никогда не бросает. */
export async function handleTraineeTraining(msg: TelegramIncomingMessage, agent: { id: string }, transcribe: Transcribe): Promise<boolean> {
  if (msg.chat.type !== "private" || msg.forward_origin || msg.forward_from_message_id) return false;
  const chatId = String(msg.chat.id);
  // Сбой ДО того, как стало ясно, что идёт тренировка, не должен съедать обычные просьбы помощнице.
  let engaged = false;
  try {
    const typed = (msg.text ?? msg.caption ?? "").trim();
    let session = await activeSession(chatId);
    if (session && isStale(session)) {
      await finishTraining(session, "expired", "timeout");
      session = null;
    }
    if (!session) {
      if (!typed || !isTrainingStart(typed)) return false;
      engaged = true;
      const started = await startTraining(agent.id, chatId, typed);
      if (!started.ok) {
        await sendMessage(chatId, started.text);
        return true;
      }
      let card = started.card;
      if (started.voice) {
        const { config } = await loadTraineeSettings();
        if (!(await trainingVoiceAllowed(200, config.monthlyTtsChars))) card += `\nГолос на тренировки в этом месяце закончился, клиент будет писать текстом.`;
      }
      await sendMessage(chatId, card);
      await say(chatId, started.sessionId, started.persona, started.opener, started.voice);
      return true;
    }
    engaged = true;
    if (typed && isTrainingStop(typed)) {
      const fin = await finishTraining(session, "stopped", "stopped");
      await sendMessage(chatId, fin.review);
      return true;
    }
    let text = typed;
    const fromVoice = Boolean(msg.voice || msg.audio);
    if (fromVoice) {
      const heard = await transcribe(msg);
      if ("error" in heard) {
        await sendMessage(chatId, `${heard.error} Тренировка продолжается.`);
        return true;
      }
      text = heard.text;
    }
    if (!text) {
      await sendMessage(chatId, "В тренировке пишите клиенту текстом или голосом. «стоп» закончит.");
      return true;
    }
    const turn = await trainingTurn(session, text, fromVoice);
    if (turn.kind === "error") {
      await sendMessage(chatId, turn.text);
      return true;
    }
    if (turn.kind === "reply") {
      await say(chatId, turn.sessionId, turn.persona, turn.text, turn.voice);
      return true;
    }
    if (turn.clientText) await say(chatId, turn.sessionId, turn.persona, turn.clientText, turn.voice);
    await sendMessage(chatId, turn.review);
    return true;
  } catch (err) {
    if (!engaged) {
      console.warn("[telegram:trainee] проверка тренировки не прошла, сообщение уходит помощнице", err instanceof Error ? err.message : err);
      return false;
    }
    await logSystemError("telegram", `Тренировка стажёра: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "trainee-training-turn" });
    await sendMessage(chatId, "Тренировка споткнулась, попробуйте ещё раз. «стоп» закончит.").catch(() => {});
    return true;
  }
}
