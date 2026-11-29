/**
 * ЯЗЫК РАЗГОВОРА С ШАБНАМ — ОДНО МЕСТО (28.11.2026, владелец: «на каком языке я общаюсь, на таком в данный момент
 * пусть она и работает»).
 *
 * Раньше язык сценарных текстов (карточки озвучки, выбор голоса, образцы, напоминания) брался из `lang` в
 * состоянии диалога: он появлялся только внутри мастера объекта и по умолчанию был русским, поэтому таджикская
 * просьба получала русские карточки и русские файлы.
 *
 * Теперь:
 *  1. язык ТЕКУЩЕГО сообщения: явная просьба («ответь по-таджикски», «бо русӣ нависед») сильнее всего, дальше —
 *     буквы ғ ӣ қ ӯ ҳ ҷ и характерные слова (общий разбор ai/clientLanguage.ts; голосовое — по расшифровке);
 *  2. неясно (коротко, «ок», «👍», смесь поровну) — прошлый язык ЭТОГО чата (таблица TelegramChatLanguage);
 *  3. прошлого нет — прежний язык из состояния диалога, дальше русский.
 * Рубильник `shabnamLangAuto` (настройки озвучки, по умолчанию ВКЛ): выключен — только пункт 3, как было.
 * Ответы самой модели язык выбирают отдельно (ai/assistant/languageRouting.ts), этот модуль — для готовых текстов.
 */
import { shabnamLangAutoEnabled } from "@royal-home/shared";
import { prisma } from "../db.js";
import { assistantLanguage } from "../ai/assistant/languageRouting.js";
import { loadNarrationConfiguration } from "../lib/narrationGeneration.js";
import { logSystemError } from "../lib/systemError.js";

export type ChatLang = "ru" | "tg";

/** Язык одного сообщения: ru | tg, или null, если по нему не понять (коротко, смесь поровну, латиница, пусто). */
export function detectMessageLang(text: string | null | undefined): ChatLang | null {
  const words = (text ?? "").trim();
  if (!words) return null;
  const language = assistantLanguage([{ role: "user", content: words }]);
  return language === "ru" || language === "tg" ? language : null;
}

/** Прежний язык из состояния диалога (мастер объекта и расходы пишут туда lang): запасной вариант. */
async function dialogLang(chatId: string): Promise<ChatLang | null> {
  const state = await prisma.telegramDialogState.findUnique({ where: { chatId }, select: { payload: true } }).catch(() => null);
  const payload = state?.payload;
  if (!payload || typeof payload !== "object" || !("lang" in payload)) return null;
  return payload.lang === "tg" ? "tg" : payload.lang === "ru" ? "ru" : null;
}

async function autoEnabled(): Promise<boolean> {
  try { return shabnamLangAutoEnabled((await loadNarrationConfiguration()).config); } catch { return true; }
}

/** Запомнить язык сообщения человека. Неясный язык ничего не меняет. Возвращает определённый язык или null. */
export async function noteChatLang(chatId: string, text: string | null | undefined): Promise<ChatLang | null> {
  const lang = detectMessageLang(text);
  if (!lang) return null;
  try {
    await prisma.telegramChatLanguage.upsert({ where: { chatId }, create: { chatId, lang }, update: { lang } });
  } catch (err) {
    void logSystemError("telegram", `Язык чата не записан: ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "chat-lang-note" });
  }
  return lang;
}

/**
 * Язык, на котором сейчас говорить с этим чатом. `currentText` — слова из сообщения, на которое отвечаем (если оно у
 * вызывающего есть): они главнее сохранённого. Без них (нажатие кнопки, уведомление) — язык последнего сообщения.
 */
export async function chatLang(chatId: string, currentText?: string | null): Promise<ChatLang> {
  if (!(await autoEnabled())) return (await dialogLang(chatId)) ?? "ru";
  const now = currentText ? await noteChatLang(chatId, currentText) : null;
  if (now) return now;
  const stored = await prisma.telegramChatLanguage.findUnique({ where: { chatId }, select: { lang: true } }).catch(() => null);
  if (stored?.lang === "tg" || stored?.lang === "ru") return stored.lang;
  return (await dialogLang(chatId)) ?? "ru";
}
