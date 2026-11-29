import { automationSwitchOn } from "../lib/automationSwitches.js";
import { moveTrailingEmoji } from "../lib/emojiPlacement.js";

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
  /^спасибо\s+за\s+(?:позитив|хорошее\s+настроение|улыбку)\s*[!.,]+\s*/iu,
  /^поняла,?\s+(?:вы\s+)?пошутили\s*[!.,]+\s*/iu,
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
/**
 * Канцелярский позитив и «напоминание про работу» в конце (владелец 29.11.2026: «токсик со своими текстами и
 * напоминаниями про работу»): «Если появится реальная задача, обращайтесь», «всегда на связи», «Хорошего дня и
 * успехов в делах», «Отличного настроения и продуктивной работы». Срезается только ЦЕЛОЕ последнее предложение
 * (от начала текста или после «. ! ?»), и не в кавычках: «Клиент просил: обращайтесь к Нозе» и «…, успехов в делах!»
 * внутри поздравления остаются (ревью 29.11.2026).
 */
const EMOJI_LEAD = String.raw`(?:\p{Extended_Pictographic}️?\s*)*`;
const WORK_TAILS = [
  // «Если появится (реальная) задача — обращайтесь», «я всегда на связи» — ответ собеседнице, а не призыв в объявлении:
  // голое «Обращайтесь (в любое время)» здесь НЕ ловим (ревью 29.11.2026: это же конец объявления клиентам).
  new RegExp(String.raw`(^|[.!?…]\s+)${EMOJI_LEAD}(?:если\s+(?:появится|понадобится|будет\s+нужна?)\s+[^.!?\n«»"]{0,40}?(?:задача|помощь|что-то)[^.!?\n«»"]*|(?:я\s+)?всегда\s+на\s+связи)[^.!?\n«»"]*[.!?]*\s*$`, "iu"),
  new RegExp(String.raw`(^|[.!?…]\s+)${EMOJI_LEAD}(?:(?:желаю\s+(?:вам\s+)?)?(?:хорошего|отличного|прекрасного|продуктивного|удачного)\s+(?:вам\s+)?(?:дня|настроения|вечера|работы|рабочего\s+дня)|(?:продуктивной|успешной|плодотворной)\s+работы|успехов\s+в\s+(?:делах|работе))(?:\s+и\s+[^.!?\n«»"]{0,40})?\s*[!.)]*\s*$`, "iu"),
];
/**
 * Хвосты режем только в коротком ответе-реплике (ревью 29.11.2026): в тексте из нескольких абзацев, в черновике поста
 * или сообщения клиенту, и если в хвосте цифры, @, ссылка или «обращайтесь:» — не трогаем (это контакты объявления).
 */
/** Черновик или текст для клиента, поздравление — чистку хвостов не применяем (ревью 29.11.2026). */
const NOT_OWN_REPLY = /(?:^|\n)\s*(?:текст\s+(?:клиенту|для\s+клиента|поста)|пост|черновик|объявление|сообщение\s+клиенту|подпись|реклама)\s*:|поздравля|поздравление|табрик|муборак/iu;
function cutWorkTails(text: string): string {
  if (NOT_OWN_REPLY.test(text)) return text;
  // Разные мысли через пустую строку — норма (владелец 29.11): смотрим только последний короткий абзац.
  const paragraphs = text.split(/\n\s*\n/u);
  const last = paragraphs[paragraphs.length - 1] ?? "";
  if (last.length > (paragraphs.length > 1 ? 120 : 400)) return text;
  let out = last;
  for (const tail of WORK_TAILS) {
    out = out.replace(tail, (whole: string, lead: string) => {
      if (/[\d@]|https?:|t\.me|www\.|обращайтесь\s*:/iu.test(whole)) return whole;
      return lead.trim() ? lead.trim() : "";
    });
  }
  if (out === last) return text;
  const head = paragraphs.slice(0, -1);
  return out.trim() ? [...head, out].join("\n\n") : head.join("\n\n");
}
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

export { moveTrailingEmoji } from "../lib/emojiPlacement.js";

/** Готовый текст Шабнам → без признаков ИИ. Чистая функция, без рубильника (его проверяет вызывающий). */
export function humanizeAssistantText(text: string, options: { emptyFallback?: string } = {}): string {
  if (!text) return text;
  let out = text;
  const before = out;
  for (const opener of OPENERS) out = out.replace(opener, "");
  const cutOpener = out !== before;
  // Ответ из одного вступления («Отлично!», «Конечно!») — это и есть реплика: оставляем как было.
  if (!out.trim()) return text.trim();
  for (const closer of CLOSERS) out = out.replace(closer, "");
  out = cutWorkTails(out);
  out = out.replace(AS_AI, (m) => (/^[\s,(]/u.test(m) ? m[0]! : ""));
  out = replaceDashes(out);
  out = calmExclamations(out);
  out = moveTrailingEmoji(out);
  out = out.replace(/[ \t]{2,}/gu, " ").trim();
  // Срезали вступление — первая буква снова заглавная.
  if (cutOpener) out = out.replace(/^(\p{Ll})/u, (c) => c.toUpperCase());
  // Вычистили всё (ответ из одних дежурных фраз): не возвращаем исходник с ними, а живой смайлик (ревью 29.11.2026).
  return out || (options.emptyFallback ?? "😁");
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
