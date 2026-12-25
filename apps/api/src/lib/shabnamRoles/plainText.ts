/**
 * ТЕКСТ ШАБНАМ БЕЗ ПРИЗНАКОВ ИИ (владелец 28.11.2026) — для материалов ролей (итог дня, разборы, поздравления).
 *
 * Длинное тире → запятая, «!!» → «!», шаблонные зачины и концовки («Конечно!», «Отличный вопрос», «Надеюсь, это
 * поможет», «Вот что я нашла:») вырезаются. Сгенерированный моделью текст проходит здесь ВСЕГДА перед отправкой;
 * готовые фразы кода тоже (сторож — тест shabnam-roles-plain-text).
 *
 * Общий фильтр ответов Шабнам в чате делает параллельная правка «характер» — когда она вольётся, этот модуль
 * станет её тонкой обёрткой (одна дверь), а не второй копией правил.
 */

const OPENERS = [
  /^\s*(конечно|разумеется|безусловно|отлично|прекрасно)[!,.]\s*/i,
  /^\s*отличный вопрос[!,.]?\s*/i,
  /^\s*вот что я наш(ла|ел)[:.]?\s*/i,
  /^\s*хороший вопрос[!,.]?\s*/i,
];
const CLOSERS = [
  /\s*надеюсь,? (это )?(поможет|было полезно)[.!]*\s*$/i,
  /\s*если (у вас )?(будут|остались|появятся) (ещё )?вопросы,?.*$/i,
  /\s*обращайтесь[.!]*\s*$/i,
];

export function plainHumanText(text: string): string {
  let out = text.replace(/\s*[—–]\s*/g, ", ").replace(/,\s*,/g, ",");
  out = out.replace(/!{2,}/g, "!").replace(/\?{2,}/g, "?");
  for (const re of OPENERS) out = out.replace(re, "");
  for (const re of CLOSERS) out = out.replace(re, "");
  // Строка, начавшаяся с запятой после замены тире в начале, — без неё.
  out = out.replace(/^\s*,\s*/gm, "");
  const trimmed = out.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed;
}

/**
 * ДЛИННОЕ СООБЩЕНИЕ — БЛОКАМИ (владелец 25.12.2026: «пусть разделяет их красиво, чтобы было понятно»).
 * Блок: смайлик по смыслу, жирный заголовок, строки по одной мысли. Пустые строки и пустые блоки выпадают.
 * Заголовок и строки — готовый HTML: чужой текст экранирует вызывающий.
 */
export function noticeBlock(icon: string, title: string, lines: ReadonlyArray<string | null | undefined | false>): string {
  const kept = lines.filter((l): l is string => !!l);
  return kept.length ? [`${icon} <b>${title}</b>`, ...kept.map((l) => `• ${l}`)].join("\n") : "";
}

export function noticeBlocks(blocks: ReadonlyArray<string | null | undefined | false>): string {
  return plainHumanText(blocks.filter((b): b is string => !!b).join("\n\n"));
}

/** Признаки ИИ, которые сторож ищет в готовом тексте. Пусто — чисто. */
export function aiSignsIn(text: string): string[] {
  const found: string[] = [];
  if (/[—–]/.test(text)) found.push("длинное тире");
  if (/!{2,}/.test(text)) found.push("«!!»");
  if (/(^|\n)\s*(конечно|отличный вопрос)/i.test(text)) found.push("шаблонный зачин");
  if (/надеюсь,? (это )?поможет/i.test(text)) found.push("шаблонная концовка");
  if ((text.match(/!/g) ?? []).length > 2) found.push("много восклицаний");
  return found;
}

/** Деньги и числа по-человечески: 1 234 567 (узкий неразрывный пробел не берём: Telegram на телефоне режет). */
export function fmtNum(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}
