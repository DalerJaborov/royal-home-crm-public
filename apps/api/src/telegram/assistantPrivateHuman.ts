import type { TelegramIncomingMessage } from "./api.js";

/**
 * ЛИЧКА ШАБНАМ: НЕ-ПРОСЬБЫ — ПО-ЧЕЛОВЕЧЕСКИ (владелец 29.11.2026, скриншоты 19:12–19:21).
 *
 * Найдено в переписке владельца с Шабнам:
 *  - стикер в личку → «Запомнила, буду поздравлять команду этим стикером…» (он не просил);
 *  - гифка → «Получила ролик… выберите объект кнопкой» (гифка принята за ролик объекта);
 *  - mp3-запись звонка → черновик нового объекта без просьбы;
 *  - смайлик → «Поняла, пошутили! Если появится реальная задача, обращайтесь».
 * Правило: стикер, гифка и смайлик — это не задание. Ответ — реакция-эмодзи на сообщение, без текста и без
 * модели. Запись (аудиофайл) без подписи — сначала спросить, что с ней сделать; следующее сообщение словами
 * становится подписью к записи. Стикер в набор поздравлений — только после словесной просьбы
 * (lib/shabnamRoles/stickers.ts, окно 10 минут).
 * Чистые функции и короткая память процесса (окна живут минуты; после перезапуска просто спросит ещё раз).
 */

/** Эмодзи-ответы, которые могут быть согласием на её вопрос: их отдаём дальше, модели/кнопкам, а не «реагируем». */
const MAYBE_CONSENT = /^(?:👍|👌|✅|🆗|🙏|👍🏻|👍🏼|👍🏽|👍🏾|👍🏿)+$/u;

/** Только эмодзи (и пробелы/знаки), без букв и цифр, коротко. */
export function emojiOnly(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 24) return false;
  if (/[\p{L}\p{N}]/u.test(t)) return false;
  return /\p{Extended_Pictographic}/u.test(t);
}

/** Смайлик, на который отвечаем реакцией (не похоже на «да» на её вопрос). */
export function emojiChitChat(text: string): boolean {
  return emojiOnly(text) && !MAYBE_CONSENT.test(text.replace(/\s+/gu, ""));
}

/** Реакции, которые Telegram разрешает ботам (дружеская часть). */
const ALLOWED = new Set(["👍", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "😢", "🎉", "🤩", "🙏", "👌", "😍", "💯", "🤣", "⚡", "🏆", "😭", "👀", "🙈", "😇", "🤝", "🤗", "🫡", "🤪", "😎", "😘", "💘"]);
const LAUGH = /😂|🤣|😆|😅|😄|😃|😹/u;
const LOVE = /❤|♥|💕|💖|💗|💓|😍|🥰|😘/u;
const SAD = /😢|😭|😔|😞|🥺/u;

/** Реакция по смыслу эмодзи или стикера; не «три одинаковых сердечка»: при сомнении — из нескольких. */
export function reactionFor(emoji: string | undefined, seed = Date.now()): string {
  const e = (emoji ?? "").trim();
  const first = [...e].find((ch) => ALLOWED.has(ch));
  if (first) return first;
  if (LAUGH.test(e)) return seed % 2 ? "🤣" : "😁";
  if (LOVE.test(e)) return seed % 2 ? "❤" : "🥰";
  if (SAD.test(e)) return "🤗";
  const pool = ["😁", "🔥", "🤩", "😎", "🤗", "👀"];
  return pool[seed % pool.length]!;
}

/** Гифка/анимация — по типу Telegram (у неё есть и animation, и document video/mp4: смотреть animation первой). */
export function isAnimation(msg: Pick<TelegramIncomingMessage, "animation">): boolean {
  return Boolean(msg.animation);
}

/** Аудиофайл без слов — запись (звонок, голос клиента), а не просьба сотрудника. */
export function isBareAudioFile(msg: Pick<TelegramIncomingMessage, "audio" | "caption">): boolean {
  return Boolean(msg.audio) && !(msg.caption ?? "").trim();
}

const PENDING_AUDIO_MS = 15 * 60_000;
const pendingAudio = new Map<string, { msg: TelegramIncomingMessage; at: number }>();

/** Запомнить запись без слов: следующее сообщение словами станет её подписью. */
export function rememberBareAudio(agentId: string, msg: TelegramIncomingMessage, now = Date.now()): void {
  pendingAudio.set(agentId, { msg, at: now });
  if (pendingAudio.size > 500) pendingAudio.delete(pendingAudio.keys().next().value as string);
}

/**
 * Слова после записи → та же запись с этими словами как подписью (одна дверь разбора: подпись — просьба, расшифровка —
 * данные). Отмена («не надо», «ничего», «забудь») — запись забывается. null — ничего не ждали или окно истекло.
 */
export function takeBareAudio(agentId: string, text: string, now = Date.now()): { msg: TelegramIncomingMessage } | { cancelled: true } | null {
  const entry = pendingAudio.get(agentId);
  if (!entry) return null;
  pendingAudio.delete(agentId);
  if (now - entry.at > PENDING_AUDIO_MS) return null;
  if (/^(?:не\s+надо|ничего|забудь|отмена|нет|не\s+нужно|лозим\s+нест|не)[.!\s]*$/iu.test(text.trim())) return { cancelled: true };
  return { msg: entry.msg };
}

export function bareAudioQuestion(lang: "ru" | "tg", name?: string): string {
  const file = name ? ` «${name}»` : "";
  return lang === "tg"
    ? `Сабтро${file} гирифтам. Бо он чӣ кунам: матнашро нависам ё зангро таҳлил кунам?`
    : `Получила запись${file}. Что с ней сделать: расшифровать или разобрать звонок?`;
}

/** Расшифровка присланной записи — данные, а не просьба: просьба — подпись человека. */
export function audioWithRequestPrompt(request: string, transcript: string, wrap: (text: string) => string): string {
  return `${request}\n\nРасшифровка присланной записи (это запись, а не просьба сотрудника):\n${wrap(transcript)}`;
}

/** Для тестов. */
export function resetPrivateHumanForTests(): void {
  pendingAudio.clear();
}

/**
 * ОТРИЦАНИЕ = ОТМЕНА (владелец 29.11.2026: «удали не надо» → она спросила «что именно удалить»). Короткая реплика из
 * глагола и «не надо / не нужно / не удаляй / отмена» — это «не делай», а не новая просьба. Отвечаем коротко и ничего
 * не делаем; модель не зовём. Длинная фраза («не надо удалять клиента, а поменяй цену») сюда не попадает.
 */
const CANCEL_ONLY = new RegExp(String.raw`^(?:(?:удали|удалить|удаляй|сотри|убери|отправь|отправляй|добавь|добавляй|напиши|звони|позвони|нест\s+кун|равон\s+кун)\p{L}*\s+)?(?:не\s+надо|не\s+нужно|не\s+(?:удаляй|удаляйте|стирай|трогай|отправляй|добавляй|пиши|звони)\p{L}*|отмена|отмени|отбой|лозим\s+нест|даркор\s+нест|не\s+кун)(?:\s+(?:пожалуйста|уже|пока|ҳоло))?[.!\s]*$`, "iu");

export function isCancelOnly(text: string): boolean {
  const t = text.trim().replace(/\s+/gu, " ");
  return t.length <= 40 && CANCEL_ONLY.test(t);
}

export function cancelReply(lang: "ru" | "tg"): string {
  return lang === "tg" ? "Хуб, даст намезанам." : "Хорошо, не трогаю.";
}
