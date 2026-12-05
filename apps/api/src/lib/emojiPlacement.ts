/**
 * СМАЙЛИК НЕ В КОНЦЕ — ОДНА ФУНКЦИЯ (владелец 29.11.2026: «смайлики не в конце никогда»; раньше то же правило жило
 * отдельно для подписей роликов, ai/reelsCaptionAi.ts::moveTrailingEmojiToStart — теперь это переэкспорт отсюда).
 * Смайлик в конце предложения, строки или абзаца переезжает в начало этого же предложения:
 *   «Молодцы все 🎉» → «🎉 Молодцы все»;  «Спасибо! 😊» → «😊 Спасибо!»;  «Привет 👋 Как дела? 😊» → «😊 Привет 👋 Как дела?»
 * Смайлик в середине остаётся. Строка из одних смайликов, маркер списка («• », «1. ») и знаки ©, ®, ™
 * («Royal Home®») не трогаются.
 *
 * ДВА РЕЖИМА (владелец 30.11.2026, ответ Шабнам «🤝 Бале, фикри хуб аст…» на голосовое): правило «не в конце» — для
 * рекламных и длинных текстов (подписи, карусели, сравнения). В короткой живой реплике (группа, личка, реакция словом)
 * смайлик, наоборот, В КОНЦЕ и без точки: «Бале, фикри хуб аст, Баҳодур, раҳмат барои пешниҳод 🤝» —
 * `placeEmoji` выбирает режим сам (`isShortLiveText`), `moveTrailingEmoji` остаётся режимом «в начало».
 */
// Флаги (пара «региональных букв») — не Extended_Pictographic, ловим отдельно (ревью 29.11.2026).
const EMOJI = String.raw`(?:[\u{1F1E6}-\u{1F1FF}]{2}|(?![©®™])\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*)`;
const HAS_EMOJI = new RegExp(EMOJI, "u");
const ONLY_EMOJI = new RegExp(String.raw`^(?:${EMOJI}\s*)+$`, "u");
const MARKER = /^(\s*(?:[•*·-]|\d+[.)])?\s*)/u;
// Закрывающий тег после смайлика («Спасибо 😊</b>») остаётся на месте, смайлик уходит в начало (ревью 29.11.2026).
const TRAILING = new RegExp(String.raw`^(.*?[\p{L}\p{N}»")\]©®™.!?…][^\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]*?)\s*((?:${EMOJI}\s*)+)((?:[.!?…]|</[a-z]+>)*)\s*$`, "u");

/** Смайлики — в начало предложения (после маркера списка). */
function prepend(sentence: string, emojis: string): string {
  const marker = MARKER.exec(sentence)?.[1] ?? "";
  return `${marker}${emojis.replace(/\s+/gu, "")} ${sentence.slice(marker.length).trimStart()}`;
}

function fixSentence(sentence: string): string {
  const marker = MARKER.exec(sentence)?.[1] ?? "";
  const m = TRAILING.exec(sentence.slice(marker.length));
  if (!m) return sentence;
  const [, body = "", emojis = "", tail = ""] = m;
  return prepend(`${marker}${body.trimEnd()}${tail}`, emojis);
}

export function moveTrailingEmoji(text: string): string {
  return text.split("\n").map((line) => {
    if (!HAS_EMOJI.test(line) || ONLY_EMOJI.test(line.trim())) return line;
    // Предложения: смайлик ПОСЛЕ «.!?» — отдельный кусок; он уходит в начало предыдущего предложения.
    const out: string[] = [];
    for (const part of line.split(/(?<=[.!?…])\s+/u)) {
      if (ONLY_EMOJI.test(part.trim()) && out.length) out.push(prepend(out.pop()!, part.trim()));
      else out.push(fixSentence(part));
    }
    return out.join(" ");
  }).join("\n");
}

/** Короткая живая реплика: до этой длины (знаков) смайлик ставится в конец. */
export const LIVE_EMOJI_MAX_CHARS = 220;

/** Черновик или текст для клиента, поздравление, подпись, реклама: это не живая реплика (ревью 29.11.2026). */
export const NOT_OWN_REPLY = /(?:^|\n)\s*(?:текст\s+(?:клиенту|для\s+клиента|поста)|пост|черновик|объявление|сообщение\s+клиенту|подпись|реклама)\s*:|поздравля|поздравление|табрик|муборак/iu;
/** Список, карточка («Метка: значение» тремя строками подряд), ссылка, разметка, таблица, код. */
const NOT_LIVE_STRUCTURE = /(?:^|\n)\s*(?:[-•▪*·]\s|\d+[.)]\s)|\|[^\n]*\||```|https?:\/\/|www\.|t\.me\/|<\/?[a-z][^>]*>|\]\(|(?:^[^\n:]{1,40}:\s+\S[^\n]*(?:\n|$)){3,}/mu;
const LEADING = new RegExp(String.raw`^\s*((?:${EMOJI}\s*)+)`, "u");
const TRAILING_RUN = new RegExp(String.raw`\s*((?:${EMOJI}\s*)+)$`, "u");

/** Короткая живая речь: до ~220 знаков, не больше двух строк, не карточка, не список, не подпись и не реклама. */
export function isShortLiveText(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > LIVE_EMOJI_MAX_CHARS || ONLY_EMOJI.test(t)) return false;
  if (t.split(/\n/u).filter((l) => l.trim()).length > 2) return false;
  return !NOT_LIVE_STRUCTURE.test(t) && !NOT_OWN_REPLY.test(t);
}

/**
 * Режим «в конец» для короткой живой реплики: смайлик из начала текста и из конца собирается в один хвост
 * через пробел, точка перед ним и после него не ставится. «🤝 Хорошо.» и «Хорошо.🙂» → «Хорошо 🤝/🙂».
 * Смайлик в середине («Сегодня 🔥 три показа») остаётся на месте.
 */
export function moveEmojiToEnd(text: string): string {
  const t = text.trim();
  if (!HAS_EMOJI.test(t) || ONLY_EMOJI.test(t)) return text;
  let body = t;
  let emojis = "";
  const lead = LEADING.exec(body);
  if (lead) {
    emojis += lead[1]!.replace(/\s+/gu, "");
    body = body.slice(lead[0].length);
  }
  const tail = TRAILING_RUN.exec(body);
  if (tail) {
    emojis += tail[1]!.replace(/\s+/gu, "");
    body = body.slice(0, tail.index);
  }
  if (!emojis) return text;
  body = body.trimEnd().replace(/(?<!\.)\.$/u, "").trimEnd();
  if (!body) return text;
  // Одинаковые смайлики подряд не удваиваем.
  const uniq = [...new Set(emojis.match(new RegExp(EMOJI, "gu")) ?? [])].join("");
  return `${body} ${uniq}`;
}

/** Одна дверь размещения: короткая живая реплика — смайлик в конец, всё остальное — прежнее «в начало». */
export function placeEmoji(text: string): string {
  return isShortLiveText(text) ? moveEmojiToEnd(text) : moveTrailingEmoji(text);
}
