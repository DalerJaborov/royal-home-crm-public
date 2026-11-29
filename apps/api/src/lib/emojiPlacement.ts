/**
 * СМАЙЛИК НЕ В КОНЦЕ — ОДНА ФУНКЦИЯ (владелец 29.11.2026: «смайлики не в конце никогда»; раньше то же правило жило
 * отдельно для подписей роликов, ai/reelsCaptionAi.ts::moveTrailingEmojiToStart — теперь это переэкспорт отсюда).
 * Смайлик в конце предложения, строки или абзаца переезжает в начало этого же предложения:
 *   «Молодцы все 🎉» → «🎉 Молодцы все»;  «Спасибо! 😊» → «😊 Спасибо!»;  «Привет 👋 Как дела? 😊» → «😊 Привет 👋 Как дела?»
 * Смайлик в середине остаётся. Строка из одних смайликов, маркер списка («• », «1. ») и знаки ©, ®, ™
 * («Royal Home®») не трогаются.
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
