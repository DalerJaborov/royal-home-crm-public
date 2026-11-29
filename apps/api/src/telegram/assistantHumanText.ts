import { automationSwitchOn } from "../lib/automationSwitches.js";

/**
 * ТЕКСТ ШАБНАМ БЕЗ ПРИЗНАКОВ ИИ — ОДНО МЕСТО (владелец 28.11.2026, рубильник shabnamHumanTextEnabled).
 *
 * Слова владельца: никаких длинных тире, кучи восклицательных знаков, «Конечно!», «Отличный вопрос», «Вот что я
 * нашла:», «Надеюсь, это поможет», «как ИИ». Короткие живые фразы, как в мессенджере.
 *
 * Два слоя, как у любого запрета боту (промпт не гарантия):
 *  1) правило в промпте (ai/assistant/personaStyle.ts, HUMAN_TEXT_RULE);
 *  2) постобработка готового текста здесь, перед отправкой: telegram/assistantDelivery.ts (все ответы мозга в
 *     личке и группе) и живая реплика группы (telegram/assistantGroupLive.ts). Готовые фразы в коде сторожит тест
 *     tests/shabnam-human-text-28-11.unit.test.ts по тем же образцам (AI_SIGN_PATTERNS).
 * Ссылки [текст](/путь), коды ОБ-12, «3-комнатная», телефоны и даты не трогаются: меняется только тире-знак между
 * словами, а дефис внутри слова или числа остаётся.
 */

/** Вступления-штампы в начале ответа: убираются целиком вместе со знаком после них. */
const OPENERS = [
  /^(?:конечно|разумеется|безусловно|отлично|прекрасно|замечательно)(?:\s*,\s*(?:вот|сейчас))?\s*[!.,:]+\s*/iu,
  /^(?:отличный|хороший|прекрасный|интересный)\s+вопрос\s*[!.,:]+\s*/iu,
  /^вот\s+что\s+я\s+(?:нашла|нашёл|нашел|узнала|могу\s+сказать)\s*:\s*/iu,
  /^(?:я\s+)?(?:с\s+радостью|с\s+удовольствием)\s+помогу\s*[!.,:]+\s*/iu,
];
/** Хвосты-штампы в конце ответа. */
const CLOSERS = [
  /\s*(?:надеюсь|надеемся),?\s+(?:это|мой\s+ответ)\s+(?:поможет|помогло|было\s+полезно)\s*[!.)]*\s*$/iu,
  /\s*(?:если\s+(?:у\s+вас\s+)?(?:будут|появятся|остались)\s+(?:ещё\s+|еще\s+)?вопросы|обращайтесь,?\s+если\s+что)[^.!?\n]*[.!?]*\s*$/iu,
  /\s*(?:рада|буду\s+рада)\s+помочь\s*[!.)]*\s*$/iu,
];
/** «Как ИИ / как языковая модель» в любой форме. */
const AS_AI = /(?:^|[\s,(])как\s+(?:ии|искусственный\s+интеллект|языковая\s+модель|нейросеть|бот)\s*,?\s*/giu;

/**
 * Образцы для сторожа готовых фраз (и для отчёта). Только то, что точно признак ИИ: «—», «!!», штампы.
 * Не путать с дефисом: «ОБ-12», «3-комн» — не тире.
 */
export const AI_SIGN_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "длинное тире", re: /[—―]/u },
  { name: "среднее тире между словами", re: /\s–\s/u },
  { name: "!!", re: /!{2,}/u },
  { name: "«Конечно!»", re: /(?:^|[.!?]\s+)Конечно!/u },
  { name: "«Отличный вопрос»", re: /Отличный вопрос/iu },
  { name: "«Вот что я нашла:»", re: /Вот что я (?:нашла|нашёл|нашел):/iu },
  { name: "«Надеюсь, это поможет»", re: /Надеюсь,? это поможет/iu },
  { name: "«как ИИ»", re: /как (?:ИИ|языковая модель)/u },
];

/** Тире-знак между словами → запятая, точка или двоеточие; дефис внутри слова и числа не трогаем. */
function replaceDashes(text: string): string {
  return text.split("\n").map((line) => {
    // Тире-маркер списка в начале строки → «• ».
    let out = line.replace(/^(\s*)[—–―]\s+/u, "$1• ");
    // Диапазон чисел: «1 000—2 000» → дефис; «60–70 м²» (короткое тире между цифрами) — обычная типографика, не трогаем.
    out = out.replace(/(\d)\s*[—―]\s*(?=\d)/gu, "$1-");
    out = out.replace(/\s*[—–―]\s*/gu, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (match === "–" && /\d$/u.test(full.slice(0, offset)) && /^\d/u.test(after)) return match;
      if (!after.trim()) return "";
      const before = full.slice(0, offset).trimEnd();
      if (!before) return "";
      // Определение: «Цена — 600 000» после короткого подлежащего — двоеточие читается лучше запятой.
      if (/^\s*\d/u.test(after) && before.split(/\s+/u).length <= 3 && !/[,:;]$/u.test(before)) return ": ";
      const sentenceBreak = /[\p{L}\p{N})»"]$/u.test(before) && /^\s*[\p{Lu}]/u.test(after) && before.split(/\s+/u).length > 3;
      return sentenceBreak ? ". " : ", ";
    });
    return out.replace(/,\s*,/gu, ",").replace(/[ \t]+([,.:;!?])/gu, "$1");
  }).join("\n");
}

/** Восклицательные: «!!!» → «!», и не больше одного «!» на сообщение (остальные → точка). */
function calmExclamations(text: string): string {
  let seen = 0;
  return text.replace(/!{2,}/gu, "!").replace(/!/gu, () => (seen++ === 0 ? "!" : "."));
}

/**
 * СМАЙЛИК НЕ В КОНЦЕ (владелец 29.11.2026: «смайлики не в конце никогда»). Смайлик в конце предложения или строки
 * переезжает в начало этого же предложения: «Молодцы все 🎉» → «🎉 Молодцы все». Строка из одних смайликов,
 * маркер списка («• », «1. ») и ссылки не трогаются.
 */
const EMOJI = String.raw`(?:\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*)`;
const TRAILING_EMOJI = new RegExp(String.raw`^(\s*(?:[•*·-]|\d+[.)])?\s*)(.*?[\p{L}\p{N}»")\]][^\p{Extended_Pictographic}]*?)\s*((?:${EMOJI}\s*)+)([.!?…]*)\s*$`, "u");
export function moveTrailingEmoji(text: string): string {
  return text.split("\n").map((line) => {
    if (!new RegExp(EMOJI, "u").test(line)) return line;
    return line.split(/(?<=[.!?…])\s+/u).map((sentence) => {
      const m = TRAILING_EMOJI.exec(sentence);
      if (!m) return sentence;
      const [, marker = "", body = "", emojis = "", tail = ""] = m;
      return `${marker}${emojis.replace(/\s+/gu, "")} ${body.trimEnd()}${tail}`;
    }).join(" ");
  }).join("\n");
}

/** Готовый текст Шабнам → без признаков ИИ. Чистая функция, без рубильника (его проверяет вызывающий). */
export function humanizeAssistantText(text: string): string {
  if (!text) return text;
  let out = text;
  const before = out;
  for (const opener of OPENERS) out = out.replace(opener, "");
  const cutOpener = out !== before;
  for (const closer of CLOSERS) out = out.replace(closer, "");
  out = out.replace(AS_AI, (m) => (/^[\s,(]/u.test(m) ? m[0]! : ""));
  out = replaceDashes(out);
  out = calmExclamations(out);
  out = moveTrailingEmoji(out);
  out = out.replace(/[ \t]{2,}/gu, " ").trim();
  // Срезали вступление — первая буква снова заглавная.
  if (cutOpener) out = out.replace(/^(\p{Ll})/u, (c) => c.toUpperCase());
  return out || text.trim();
}

/** Есть ли в тексте признак ИИ (для сторожа и журнала). */
export function aiSignsIn(text: string): string[] {
  return AI_SIGN_PATTERNS.filter(({ re }) => re.test(text)).map(({ name }) => name);
}

/** Дверь для отправки: рубильник ВКЛ — текст без признаков ИИ; ВЫКЛ или сбой чтения настроек — как прислала модель. */
export async function humanizeAssistantTextIfOn(text: string): Promise<string> {
  const on = await automationSwitchOn("shabnamHumanTextEnabled").catch(() => false);
  return on ? humanizeAssistantText(text) : text;
}
