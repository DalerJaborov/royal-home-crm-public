/**
 * СМАЙЛИК НЕ В КОНЦЕ — ОДНА ФУНКЦИЯ (владелец 29.11.2026: «смайлики не в конце никогда»; раньше то же правило жило
 * отдельно для подписей роликов, ai/reelsCaptionAi.ts::moveTrailingEmojiToStart — теперь это переэкспорт отсюда).
 * Смайлик в конце предложения или строки переезжает в начало этого же предложения: «Молодцы все 🎉» → «🎉 Молодцы все».
 * Строка из одних смайликов, маркер списка («• », «1. ») и знаки ©, ®, ™ («Royal Home®») не трогаются.
 */
const EMOJI = String.raw`(?:(?![©®™])\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*)`;
const HAS_EMOJI = new RegExp(EMOJI, "u");
const LEADING = new RegExp(String.raw`^\s*(?:[•*·-]\s*)?${EMOJI}`, "u");
const TRAILING = new RegExp(String.raw`^(\s*(?:[•*·-]|\d+[.)])?\s*)(.*?[\p{L}\p{N}»")\]©®™][^\p{Extended_Pictographic}]*?)\s*((?:${EMOJI}\s*)+)([.!?…]*)\s*$`, "u");

export function moveTrailingEmoji(text: string): string {
  return text.split("\n").map((line) => {
    if (!HAS_EMOJI.test(line)) return line;
    return line.split(/(?<=[.!?…])\s+/u).map((sentence) => {
      // Предложение уже начинается со смайлика — не трогаем, второй в начало не ставим (как было у подписей роликов).
      if (LEADING.test(sentence)) return sentence;
      const m = TRAILING.exec(sentence);
      if (!m) return sentence;
      const [, marker = "", body = "", emojis = "", tail = ""] = m;
      return `${marker}${emojis.replace(/\s+/gu, "")} ${body.trimEnd()}${tail}`;
    }).join(" ");
  }).join("\n");
}
