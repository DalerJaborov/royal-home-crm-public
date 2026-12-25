import { clientLanguageScores, detectClientLanguage } from "../ai/clientLanguage.js";
import { unwrapUntrusted } from "../ai/untrustedContent.js";
import { hidePhonesCompletely, textHasPhone } from "../lib/phoneTextMask.js";
import { tajikSpeechNumbers } from "./tajikSpeechNumbers.js";
import { russianSpeechNumbers, ruPlural } from "@royal-home/shared";
function publicBase(): string | null {
  const raw = process.env.CRM_PUBLIC_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
}
export const MAX_HUMAN_PARTS = 4;
export const ASSISTANT_VOICE_PART_CHARS = 180;
const humanSentences = new Intl.Segmenter("ru", { granularity: "sentence" });

function splitLongHumanPart(part: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = part;
  while (rest.length > limit && chunks.length < MAX_HUMAN_PARTS - 1) {
    let end = 0;
    for (const sentence of humanSentences.segment(rest)) {
      const nextEnd = sentence.index + sentence.segment.trimEnd().length;
      if (nextEnd > limit) break;
      end = nextEnd;
    }
    if (!end) end = rest.slice(0, limit + 1).search(/\s+\S*$/u);
    if (end <= 0) break;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trimStart();
  }
  return [...chunks, rest];
}

/** Ответ «как у людей»: реплики разделены строкой `|||` — не больше четырёх, пустые отбрасываются. */
export function splitHumanMessages(text: string, maxPartChars?: number): string[] {
  let parts = text.split(/\n?\s*\|\|\|\s*\n?/).map((p) => p.trim()).filter(Boolean);
  if (maxPartChars) parts = parts.flatMap(part => splitLongHumanPart(part, maxPartChars));
  if (parts.length === 0)
    return [];
  if (parts.length <= MAX_HUMAN_PARTS)
    return parts;
  return [...parts.slice(0, MAX_HUMAN_PARTS - 1), parts.slice(MAX_HUMAN_PARTS - 1).join("\n")];
}
/**
* Реакции как у человека (владелец, 03.11.2026): модель сама решает, ставить ли реакцию на сообщение
* собеседника, и пишет первой строкой `[реакция: 👍]`. Строка всегда вырезается из текста;
* реакция ставится только из списка ниже (без обидных) — иначе молча пропускается.
*/
export const ASSISTANT_REACTIONS: ReadonlySet<string> = new Set([
  "👍", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🎉", "🤩", "🙏", "👌",
  "💯", "🤣", "⚡", "🤝", "🫡", "😎", "👀", "😇", "🤗", "🆒", "🤓", "🤯",
]);
const REACTION_LINE = /^\s*\[реакция:\s*([^\]\r\n]*)\]\s*/u;
export function splitReaction(text: string): {
  text: string;
  reaction: string | null;
} {
  const m = REACTION_LINE.exec(text);
  if (!m)
    return { text, reaction: null };
  const emoji = m[1].trim().replace(/\uFE0F/g, "");
  return { text: text.slice(m[0].length), reaction: ASSISTANT_REACTIONS.has(emoji) ? emoji : null };
}
/**
 * Просьбу ответить голосом понимает МОДЕЛЬ, а не список фраз (владелец, 14.11.2026: «бо овоз
 * ҷавоб деҳ» и «Овозатро равон кун бо ханда» — одно и то же, ИИ должен понять любые слова).
 * Модель ставит строку `[голос]` (промпт: personaStyle.ts), программа вырезает её и включает
 * озвучку. Разбор фраз ниже (requestedAssistantReplyPreference) остаётся страховкой.
 * Метка не должна дойти до человека ни в одном пути: её вырезает и sanitizeAssistantReply.
 */
const VOICE_MARKER = /[ \t]*\[(?:голос|овоз|voice)\][ \t]*(?:\r?\n)?/giu;
export function splitVoiceMarker(text: string): { text: string; voice: boolean } {
  const stripped = text.replace(VOICE_MARKER, "");
  return { text: stripped, voice: stripped !== text };
}
const MD_LINK = /\[([^\]\n]+)\]\((\/[^)\s]*)\)/g;

/** Links are vetted by the assistant core or produced by a CRM fast path. */
export function assistantCardLinks(text: string, maskPhones: boolean) {
  const base = publicBase();
  if (!base) return [];
  let origin: URL;
  try { origin = new URL(base); } catch { return []; }
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) return [];
  const links = new Map<string, { path: string; text: string; url: string }>();
  for (const [, label, path] of sanitizeAssistantReply(text, maskPhones).matchAll(MD_LINK)) {
    if (links.has(path)) continue;
    const title = label.replace(/[*_`]/g, "").trim().slice(0, 72);
    if (title) links.set(path, { path, text: title, url: base + path });
  }
  return [...links.values()];
}

export type AssistantReplyMode = "auto" | "text" | "voice";

/**
 * Просьба о виде ответа (владелец, 14.11.2026). Прежний разбор знал только точные фразы
 * («бо овоз ҷавоб деҳ»), и «Овозатро равон кун бо ханда :)» оставалась без голоса. Теперь
 * реплика очищается от вежливости, обращения, эмодзи и настроения («бо ханда», «с улыбкой»),
 * а затем сверяется ЦЕЛИКОМ с формами просьбы — поэтому рассказ («клиент ответил голосом»),
 * жалоба («голос не работает?») и отрицание («овоз нафирист») голосом не становятся.
 * Вопрос считается просьбой только в вежливой форме «можешь ответить голосом?».
 * Язык голоса — язык самой просьбы. Последняя реплика сообщения важнее первых.
 * `\b`/`\w` по кириллице не работают, поэтому граница слова — пробел после нормализации.
 */
const PREF_LEAD = /^(?:(?:пожалуйста|ну|а|нет|лучше|хотя|тогда|вс[её]-таки|давай(?:те)?|слушай(?:те)?|шабнам|сабнам|шабнум|шебнам|мушовир|илтимос|лутфан|ҷон(?:ам)?|хайр|хуб|ҳа|ладно|окей|ок)\s+)+/u;
const PREF_TAIL = /(?:\s+(?:пожалуйста|мне|ба\s+ман|илтимос|лутфан|ҷон(?:ам)?|шабнам|мушовир|(?:бо|аз)\s+(?:ханда|табассум|шодӣ|меҳр)|хандакунон|хандида|с\s+улыбкой|со?\s+смехом|смеясь|весело|с\s+юмором|тепло|ласково))+$/u;
const RU_SAY = String.raw`(?:ответь|скажи|расскажи|говори|пришли|отправь|запиши|скинь|кинь|наговори|продиктуй)(?:те)?`;
// «Свой личный голос» (владелец, 24.11.2026: «Сабнам отправь свой личный голос» голосом не считалось): голос
// без прилагательного — не просьба («расскажи про голос клиента»), поэтому только со «свой/личный/живой».
const RU_VOICE = String.raw`(?:г[оа]л[оа]с(?:ом|овым|овое|овуху|овой)(?:\s+сообщени(?:ем|е))?|(?:(?:свой|твой|ваш|личный|живой|настоящий|реальный)\s+){1,3}голос|аудио(?:\s*сообщени(?:ем|е))?|войсом|войс)`;
const RU_INF = String.raw`(?:ответить|сказать|рассказать|прислать|отправить|записать|скинуть|говорить)`;
const VOICE_RU = new RegExp([
  String.raw`^(?:${RU_SAY}\s+)?(?:(?:мне|это|ответ|его|е[её])\s+){0,3}${RU_VOICE}$`,
  String.raw`^${RU_VOICE}\s+${RU_SAY}(?:\s+(?:мне|это|ответ))?$`,
  // «Скажи голосом, какие у меня задачи» без запятой: просьба стоит первой. Только «голосом»
  // (как ответить), не «голосовое» (что отправить): «отправь голосовое клиенту» — поручение.
  String.raw`^${RU_SAY}\s+(?:мне\s+)?голосом\s+\p{L}`,
  String.raw`^голосом\s+${RU_SAY}\s+\p{L}`,
  // «Расскажи про район голосом», «скажи что-нибудь голосом»: без адресата («отправь клиенту голосом» — поручение).
  String.raw`^${RU_SAY}\s+(?:мне\s+)?(?:(?:что-нибудь|что-то|всё|коротко|кратко|подробно)|(?:про|о|об|по|насчёт|насчет)(?:\s+[\p{L}-]+){1,3})\s+г[оа]л[оа]сом$`,
  String.raw`^озвучь(?:те)?(?:\s+(?:это|ответ|мне))*$`,
  String.raw`^(?:хочу|хотелось\s+бы)\s+(?:услышать|послушать)\s+(?:тво[йе]|ваш)\s+голос$`,
  String.raw`^(?:давай(?:те)?|можно)\s+голосом$`,
].join("|"), "u");
// Повелительная фраза со знаком вопроса: только «свой/твой/ваш голос» или «ответь голосом». «Это голосовое?»,
// «Голосовое?», «Это аудио?» — вопросы о записи, а не просьба.
const VOICE_RU_ASK = new RegExp(String.raw`^${RU_SAY}\s+(?:мне\s+)?(?:(?:(?:свой|твой|ваш)\s+)(?:(?:личный|живой|настоящий|реальный)\s+)*голос|г[оа]л[оа]сом|голосовым\s+сообщением)$`, "u");
const VOICE_RU_QUESTION = new RegExp(String.raw`^(?:(?:ты|вы)\s+)?(?:можешь|можете|можно|сможешь|сможете)\s+(?:мне\s+)?(?:${RU_INF}\s+(?:мне\s+)?${RU_VOICE}|${RU_VOICE}\s+${RU_INF}|озвучить)(?:\s+(?:это|ответ|мне))?$`, "u");
const TG_VOICE = String.raw`(?:(?:паёми\s+)?овоз(?:ат|атон|и|ӣ|ам)?(?:ро)?(?:\s+(?:шахсӣ|шахсиат(?:ро)?|худат(?:ро)?|худатон(?:ро)?|зинда|аслӣ))?|голосовой|войс(?:ро)?)`;
const TG_SEND = String.raw`(?:(?:равон|ирсол|сабт)\s+кун(?:ед|ӣ)?|(?:би)?фирист(?:ед|ӣ)?|парто(?:ед)?|(?:би)?деҳ(?:ед)?|(?:би)?диҳ(?:ед)?|(?:би)?шунавон(?:ед)?)`;
const TG_SAY = String.raw`(?:ҷавоб\s+(?:би)?(?:деҳ|диҳ)(?:ед)?|(?:би)?гӯ(?:й|ед)?|гап\s+зан(?:ед)?|(?:би)?фирист(?:ед|ӣ)?|равон\s+кун(?:ед|ӣ)?)`;
const VOICE_TG = new RegExp([
  String.raw`^(?:${TG_SAY}\s+)?бо\s+овоз(?:\s+${TG_SAY})?$`,
  String.raw`^бо\s+овоз\s+${TG_SAY}\s+\p{L}`,
  String.raw`^бо\s+${TG_VOICE}(?:\s+${TG_SAY})?$`,
  String.raw`^${TG_VOICE}(?:\s+(?:ба\s+ман|як))?\s+${TG_SEND}$`,
  String.raw`^${TG_SEND}\s+${TG_VOICE}$`,
  String.raw`^${TG_VOICE}\s+(?:шунидан|шунавам)\s+мехоҳам$`,
].join("|"), "u");
const VOICE_TG_QUESTION = new RegExp(String.raw`^(?:метавон(?:ӣ|ед)|мешавад)\s+(?:бо\s+овоз\s+(?:ҷавоб\s+диҳ(?:ӣ|ед)|гӯ(?:ӣ|ед)|фирист(?:ӣ|ед))|${TG_VOICE}\s+(?:фирист(?:ӣ|ед)|равон\s+кун(?:ӣ|ед)))$`, "u");
const TEXT_ONLY = new RegExp([
  String.raw`^(?:(?:ответь(?:те)?|напиши(?:те)?|пришли(?:те)?|отправь(?:те)?)(?:\s+(?:мне|это|ответ)){0,3}\s+)?(?:только\s+)?текстом$`,
  String.raw`^(?:матнӣ|бо\s+матн)\s+(?:ҷавоб\s+деҳ(?:ед)?|навис(?:ед)?)$`,
  String.raw`^(?:без\s+голоса|(?:не\s+надо|не\s+нужно)\s+голосом|голосом\s+не\s+(?:надо|нужно)|не\s+(?:отвечай|присылай|отправляй)(?:те)?\s+голосом|голосовые\s+не\s+(?:надо|нужно|присылай(?:те)?))$`,
  String.raw`^(?:бе\s+овоз|овоз\s+(?:лозим|даркор)\s+нест|овоз\s+на(?:фирист|фиристед|деҳ|диҳед))$`,
].join("|"), "u");
const PREF_CONJUNCTION = /\s+и\s+(?=(?:ответь|напиши|пришли|отправь|скажи|озвучь)(?!\p{L}))|\s+ва\s+(?=бо\s+овоз(?!\p{L}))/iu;

function preferenceClause(raw: string): string {
  return raw.toLocaleLowerCase("ru")
    .replace(/[^\p{L}\s-]+/gu, " ").replace(/(?<!\p{L})-|-(?!\p{L})/gu, " ")
    .replace(/\s+/gu, " ").trim()
    .replace(PREF_LEAD, "").replace(PREF_TAIL, "").trim();
}

export function requestedAssistantReplyPreference(text: string): {
  mode: AssistantReplyMode;
  voiceLanguage?: AssistantSpeechLanguage;
} {
  const clauses = [...text.matchAll(/([^,.!?;\n]+)([,.!?;\n]*)/gu)].flatMap(([, body, end]) => {
    const parts = body.split(PREF_CONJUNCTION);
    return parts.map((part, i) => ({ clause: preferenceClause(part), question: i === parts.length - 1 && end.includes("?") }));
  });
  for (const { clause, question } of clauses.reverse()) {
    if (!clause) continue;
    if (TEXT_ONLY.test(clause)) return { mode: "text" };
    if (question) {
      if (VOICE_RU_QUESTION.test(clause)) return { mode: "voice", voiceLanguage: "ru" };
      if (VOICE_TG_QUESTION.test(clause)) return { mode: "voice", voiceLanguage: "tg" };
      // Повелительная фраза со знаком вопроса («Отправь свой голос?») — тоже просьба; рассказ и жалоба сюда не подходят.
      if (VOICE_TG.test(clause)) return { mode: "voice", voiceLanguage: "tg" };
      if (VOICE_RU_ASK.test(clause)) return { mode: "voice", voiceLanguage: "ru" };
      continue;
    }
    if (VOICE_TG.test(clause)) return { mode: "voice", voiceLanguage: "tg" };
    if (VOICE_RU.test(clause)) return { mode: "voice", voiceLanguage: "ru" };
  }
  return { mode: "auto" };
}

/**
 * Голос включает и выключает программа, а не модель (владелец, 14.11.2026): модель не знает,
 * работает ли озвучка, и на «Овозатро равон кун» ответила «Ҳоло овоз кор намекунад, фақат
 * менависам», хотя голос работал. Запрет стоит дважды: строкой в промпте (personaStyle.ts) и
 * здесь — такие фразы вырезаются из ответа до отправки и до записи в историю, чтобы модель
 * не подхватила их следующим ходом. Отказ озвучки программа обрабатывает сама: тихо шлёт текст.
 */
const VOICE_UNAVAILABLE_CLAIM = new RegExp([
  String.raw`(?<!\p{L})голос\p{L}*\s+(?:(?:сейчас|пока|у\s+меня|временно)\s+)*(?:недоступ\p{L}*|не\s+работа\p{L}*|отключ\p{L}*|не\s+поддержива\p{L}*)`,
  String.raw`(?<!\p{L})(?:не\s+(?:могу|умею|получится|получается)|нет\s+возможности)\s+(?:(?:сейчас|пока|вам)\s+)*(?:ответить\s+|отправить\s+|прислать\s+|записать\s+|говорить\s+)?(?:голос\p{L}*|вслух|аудио)`,
  String.raw`(?<!\p{L})(?:могу|умею)\s+только\s+(?:писать|текстом|печатать)`,
  String.raw`(?<!\p{L})овоз\p{L}*\s+(?:(?:ҳоло|ҳозир|ҳанӯз|айни\s+замон)\s+)*(?:кор\s+на(?:мекунад|кард)|дастрас\s+нест|хомӯш\p{L}*|намешавад)`,
  String.raw`(?<!\p{L})(?:бо\s+)?овоз\p{L}*\s+(?:(?:ҷавоб\s+)?(?:дода|фиристода|сабт\s+карда|гап\s+зада)\s+)?наметавонам`,
  String.raw`(?<!\p{L})фақат\s+(?:менависам|навишта\s+метавонам|(?:бо\s+)?матн(?:\p{L}*)?\s+(?:менависам|метавонам|ҷавоб\s+медиҳам))`,
].join("|"), "iu");
const TEXT_ONLY_TAIL = /^\s*(?:(?:ҳозир|ҳоло|пас)\s+)?(?:(?:бо\s+)?матн(?:ӣ)?\s+)?(?:менависам|навиштам|отвечу\s+текстом|напишу(?:\s+текстом)?|пишу\s+текстом)[.!…]*\s*$/iu;
const VOICE_CLAIM_FALLBACK = { ru: "Да, слушаю.", tg: "Ҳа, гӯш мекунам." } as const;

export function dropVoiceAvailabilityClaims(reply: string): string {
  if (!VOICE_UNAVAILABLE_CLAIM.test(reply)) return reply;
  const reaction = REACTION_LINE.exec(reply)?.[0] ?? "";
  const body = reply.slice(reaction.length);
  // «…кор намекунад. Менависам.» — хвост «напишу текстом» сразу после вырезанной фразы уходит с ней.
  let afterClaim = false;
  const kept = body.split(/(\n|\|\|\|)/u).map(chunk => chunk === "\n" || chunk === "|||" ? chunk
    : [...humanSentences.segment(chunk)].map(({ segment }) => segment).filter(sentence => {
      const drop = VOICE_UNAVAILABLE_CLAIM.test(sentence) || (afterClaim && TEXT_ONLY_TAIL.test(sentence));
      afterClaim = drop;
      return !drop;
    }).join("").trim()).join("");
  const cleaned = kept.replace(/\s*\|\|\|\s*(?=\|\|\||$)/gu, "").replace(/^\s*\|\|\|\s*/u, "").replace(/\n{3,}/gu, "\n\n").trim();
  if (cleaned.replace(/\|\|\|/gu, "").trim()) return reaction + cleaned;
  return reaction + VOICE_CLAIM_FALLBACK[/[ғӣқӯҳҷ]/iu.test(body) ? "tg" : "ru"];
}

export function requestedAssistantReplyMode(text: string): AssistantReplyMode {
  return requestedAssistantReplyPreference(text).mode;
}
/** «|||» — разделитель живых сообщений. Там, где ответ уходит одним куском (карточка, подпись), это перенос строки. */
const joinBubbles = (text: string) => text.replace(/\n?\s*\|\|\|\s*\n?/g, "\n");

/** Plain fallback keeps link labels. Delivery attaches verified CRM links as buttons. */
export function renderAssistantForTelegram(text: string, opts: {
  maskPhones: boolean;
}): string {
  return joinBubbles(sanitizeAssistantReply(text, opts.maskPhones))
    .replace(MD_LINK, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1");
}
/**
 * СУММА С ВАЛЮТОЙ — ОДНО ПРАВИЛО НА ЖИРНЫЙ И НА ЗАЩИТУ ОТ МАСКИ (27.11.2026).
 *
 * Скриншот владельца 27.11: «3 561,**25 TJS**», «1 638,**75 TJS**» — жирной становилась
 * только дробная часть. Правило жирного не знало дробной части: целая часть «3 561»
 * упиралась в запятую, и совпадение начиналось заново с «25». Рядом, в
 * sanitizeAssistantReply, та же сумма для защиты от маски телефонов читалась правильно:
 * два правила одной вещи разошлись. Теперь правило одно: тысячи через пробел (обычный,
 * неразрывный, узкий неразрывный), дробная часть через запятую или точку, валюта после.
 * Не начинается посреди числа: после цифры, «+» или «цифра + запятая/точка».
 *
 * Тысячи — ТОЛЬКО группами по три («3 561», «1 000 000») либо сплошным числом («1638»):
 * иначе «927001122 500 TJS» целиком сошло бы за сумму и спрятало бы телефон от маски
 * (ревью #506). Регулярка отдаётся фабрикой, без общего состояния: у литерала с флагом g
 * есть lastIndex, и общий экземпляр у двух потребителей — тихая ловушка.
 */
const MONEY_AMOUNT_SOURCE = String.raw`(?<![\d+]|\d[.,])(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?[ \u00a0\u202f]*(?:сомон[иӣ]|TJS|USD|доллар(?:ов|а)?|\$)(?!\p{L})`;
export function moneyAmountPattern(): RegExp {
  return new RegExp(MONEY_AMOUNT_SOURCE, "giu");
}
const HTML_ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (t: string): string => t.replace(/[&<>"]/g, (c) => HTML_ESC[c]);
/**
* Лёгкое оформление уже экранированного текста (владелец, 03.11.2026): суммы — жирным, коды карточек
* и телефоны — моноширинным (копируются одним тапом). Ссылки к этому моменту спрятаны в метки \u0000N\u0000,
* внутрь тегов правило не заходит. Замаскированный телефон (+992•••••3726) под шаблон не попадает.
*/
export function decorateHtml(html: string): string {
  return html
    .replace(/(?<![\p{L}\d])(?:ОБ|ПК)-\d{3,}(?!\d)/gu, "<code>$&</code>")
    .replace(/\+992\d{9}(?!\d)/g, "<code>$&</code>")
    .replace(moneyAmountPattern(), "<b>$&</b>");
}
/** Заголовок блока: строка целиком из «смайлик + **текст**». Прочее **жирное** внутри строк по-прежнему снимается. */
const HEADING_LINE = /^((?:\p{Extended_Pictographic}[\uFE0F\u200D]*)*[ \t]*)\*\*([^*\n]{1,80}?)\*\*[ \t]*:?[ \t]*$/gmu;
const LONG_PARAGRAPH = 320;
const ABBREVIATION_END = /(?:^|[\s(«.])(?:\p{L}|ул|пр|кв|им|тыс|млн|стр|корп|обл|см|сом|комн|мкр|эт)\.$/iu;
/**
 * Страховка к правилу «длинное — блоками» (владелец 25.12.2026): сплошной абзац длиннее 320 знаков делится
 * пустой строкой по границам предложений. Слова не меняются; «ул. Айни», «г. Душанбе» не рвутся.
 */
export function breakLongParagraphs(text: string): string {
  return text.split("\n").map((line) => {
    if (line.length <= LONG_PARAGRAPH) return line;
    const parts: string[] = [];
    let current = "";
    for (const { segment } of humanSentences.segment(line)) {
      if (current && current.length + segment.length > LONG_PARAGRAPH / 2 && !ABBREVIATION_END.test(current.trimEnd())) {
        parts.push(current.trim());
        current = "";
      }
      current += segment;
    }
    if (current.trim()) parts.push(current.trim());
    return parts.join("\n\n");
  }).join("\n");
}
/**
* Тот же ответ, но HTML для Telegram: ссылка прячется В ИМЯ (<a href>), а не печатается длинным адресом
* (владелец, 03.11.2026). Маска телефонов, вырезание **жирного** и порядок «сначала ссылки, потом маска» —
* как в renderAssistantForTelegram. Нет CRM_PUBLIC_URL — имя без ссылки.
*/
export function renderAssistantHtml(text: string, opts: {
  maskPhones: boolean;
}): string {
  text = joinBubbles(sanitizeAssistantReply(text, opts.maskPhones));
  const base = publicBase();
  const links: {
    label: string;
    path: string;
  }[] = [];
  let out = text.replace(MD_LINK, (_m, label: string, path: string) => {
    links.push({ label, path });
    return `\u0000${links.length - 1}\u0000`;
  });
  // Заголовок прячем в метку: сумма внутри него иначе получила бы второй <b>.
  const headings: string[] = [];
  out = breakLongParagraphs(out).replace(HEADING_LINE, (_m, icon: string, title: string) => {
    headings.push(`${icon}<b>${escapeHtml(title.trim())}</b>`);
    return `\u0002${headings.length - 1}\u0002`;
  });
  out = out.replace(/\*\*(.+?)\*\*/g, "$1");
  out = decorateHtml(escapeHtml(out));
  // eslint-disable-next-line no-control-regex
  out = out.replace(/\u0002(\d+)\u0002/g, (_m, i: string) => headings[Number(i)] ?? "");
  // eslint-disable-next-line no-control-regex
  return out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => {
    const link = links[Number(i)];
    if (!link)
      return "";
    const label = escapeHtml(link.label);
    return base ? `<a href="${escapeHtml(base + link.path)}">${label}</a>` : label;
  });
}
const DOLLAR_PREFIX = /\$[ \u00a0\u202f]*((?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d{1,2})?)(?![\p{L}\p{Nd}]|[.,]\d)/gu;
const OBJECT_CODE_AFTER_LINK = /\[([^\]\n]+)\]\((\/properties\/[^)\s]+)\)[ \t]+(?:\([ \t]*`?(ОБ-\d{3,})`?[ \t]*\)|`(ОБ-\d{3,})`)/giu;
const TEMPERATURE_STATUS = /[ \t]*(?:[,;·–—-][ \t]*)?статус[ \t]*[:–—-]?[ \t]*\*{0,2}`?(?:hot|cold|warm|горяч[а-яё]+|холодн[а-яё]+|т[её]пл[а-яё]+)`?\*{0,2}(?![\p{L}\p{N}])/giu;
const TEMPERATURE_TAG = /[ \t]*(?:\([ \t]*(?:hot|cold|warm|горячий|холодный|т[её]плый)[ \t]*\)|[·–—][ \t]*(?:hot|cold|warm)(?=[ \t]*(?:[,.\n]|$)))/giu;

/** Only entity routes: discard query/fragment and never turn arbitrary paths into links. */
export function sanitizeAssistantReply(text: string, maskContacts: boolean): string {
  // Strip internal placeholders supplied by the model before generating our own.
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0002]/g, "");
  text = splitVoiceMarker(text).text;
  // 24.11.2026 (скриншоты владельца): модель переписывала в ответ служебные границы <client_content kind="crm_note">…</client_content>
  // из полей CRM (район, заметки), и сотрудник видел сырые теги в списке объектов. Границы нужны модели, человеку нет.
  text = unwrapUntrusted(text).replace(/(\S) {2,}(\S)/g, "$1 $2");
  text = text.replace(TEMPERATURE_STATUS, "").replace(TEMPERATURE_TAG, "");
  text = text.replace(OBJECT_CODE_AFTER_LINK, (_m, label: string, path: string, parenthesized: string | undefined, inline: string | undefined) => {
    const code = parenthesized ?? inline;
    return `[${/ОБ-\d{3,}/iu.test(label) ? label : `${code} · ${label}`}](${path})`;
  });
  const safeLinks = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, label: string, path: string) => {
    if (!path.startsWith("/"))
      return `[${label}](${path})`;
    const route = path.split(/[?#]/, 1)[0];
    return /^\/(?:clients|properties)\/(?:[0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(route)
      ? `[${label}](${route})` : label;
  });
  if (!maskContacts)
    return safeLinks;
  // Ссылки CRM (/clients/<id>) прячем от маски; даты, время, суммы с валютой, ОБ-номера маска
  // держит сама — исключения живут в одном месте, lib/phoneTextMask.ts (30.11.2026).
  const saved: string[] = [];
  const hold = (value: string) => { saved.push(value); return `\u0001${String.fromCharCode(0xe000 + saved.length - 1)}\u0001`; }; // метка без цифр: цифра в ней считалась бы частью номера рядом
  const protectedText = safeLinks.replace(/\]\((\/(?:clients|properties)\/[^)]+)\)/g, (_m, path: string) => `](${hold(path)})`);
  // eslint-disable-next-line no-control-regex
  // Номер закрывается ЦЕЛИКОМ (владелец 29.11.2026: в группе номеров ноль).
  const masked = hidePhonesCompletely(protectedText).replace(/\u0001([-])\u0001/g, (_m, i: string) => saved[i.charCodeAt(0) - 0xe000] ?? "");
  // Слой 3: готовый текст (без адресов ссылок CRM) проверяется ещё раз — видит детектор номер, текст не уходит.
  return textHasPhone(masked.replace(/\]\([^)]*\)/g, "]")) ? PHONE_BLOCKED_REPLY : masked;
}

/** Что уходит вместо ответа, в котором после маски всё ещё виден номер (слой 3, 30.11.2026). */
export const PHONE_BLOCKED_REPLY = "Номер здесь не показываю — он в карточке CRM.";
// Номер из цифр через дефисы или точки («900-12-34-5») вслух не читаем, даже если он короче полного телефона.
const PHONE_LIKE_NUMBER = /(?<![\d-])\d{1,4}(?:[-.‑]\d{1,4}){3,}(?![\d-])/u;
export const VOICE_MAX_CHARS = 320;
export type AssistantSpeechLanguage = "ru" | "tg";
export interface AssistantReplyPlan {
  text: string;
  speech: string;
  truncated: boolean;
  needsText: boolean;
  needsWrittenDetails: boolean;
  ambiguousLanguage: boolean;
  language: AssistantSpeechLanguage | "text-only";
}
/** Remove non-spoken markup before splitting so links and contact masks stay intact. */
export function stripAssistantSpeechMarkup(safeSpeech: string): string {
  return safeSpeech
    .replace(/\[([^\]\n]+)\]\([^)]+\)/g, "$1")
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "")
    .replace(/(?:\+?\d*)?[•]+\d*|@[•]+|(?:t(?:elegram)?\.me|wa\.me)\/[•]+/g, "контакт в карточке")
    .replace(/[\p{Extended_Pictographic}️‍]/gu, "")
    .replace(/[—–]{2,}|[-_=*#>•]{2,}/g, " ")
    .replace(/^\s*[-•]\s+/gm, "");
}

export function prepareAssistantReply(text: string, maskContacts = false, fallbackLanguage?: AssistantSpeechLanguage): AssistantReplyPlan {
  const full = sanitizeAssistantReply(text, maskContacts);
  // Even in private, speech does not recite contacts. The full authorised text retains them.
  const safeSpeech = sanitizeAssistantReply(full, true);
  const cleaned = stripAssistantSpeechMarkup(safeSpeech)
    .replace(/\|\|\|/g, ". ")
    .replace(/\s*\n+\s*/g, ". ")
    .replace(/\.\s*\./g, ".")
    .replace(/\s{2,}/g, " ").trim();
  // Reuse CRM language markers, then add assistant-specific Tajik verbs.
  // Unknown/mixed replies stay text-only: Cyrillic alone does not establish Russian.
  const scores = clientLanguageScores(cleaned);
  const tajik = scores.tajik > 0 || scores.greetings > 0 || /[ғӣқӯҳҷ]|(?:^|[^\p{L}])(?:ёфтам|ёфт|кардам|кунед|омода|шуд|надорам|равон|дигар|интихоб|нависед|мебошад|мекунам|муштари|пайдо)(?=$|[^\p{L}])/iu.test(full);
  const russian = scores.russian > 0 || /(?:^|[^\p{L}])(?:готово|нашла|нашёл|нашел|добавила|добавил|ответ|данные|бюджет|источник|подробности|контакт|телефон|дата|помочь|помогу|сделано|хорошо|отлично|проверила|записала)(?=$|[^\p{L}])/iu.test(cleaned);
  const ambiguousLanguage = scores.tajik > 0 && scores.russian > 0 && detectClientLanguage(cleaned) === "mixed";
  const language = ambiguousLanguage ? "text-only" : tajik ? "tg" : russian ? "ru" : fallbackLanguage ?? "text-only";
  // Русский тоже без цифр (17.11.2026, владелец: «цифры всегда буквами, ИИ не справляется»);
  // не вышло (дата, дробь) — как и у таджикского, голос не отправляется, остаётся текст.
  const expanded = PHONE_LIKE_NUMBER.test(cleaned) ? null : language === "tg"
    ? tajikSpeechNumbers(cleaned.replaceAll("контакт в карточке", "тамос дар корт").replace(DOLLAR_PREFIX, "$1 доллар"))
    : language === "ru" ? russianSpeechNumbers(cleaned.replace(DOLLAR_PREFIX, (_m, amount: string) => `${amount} ${ruPlural(Number(amount.replace(/[   ]/gu, "")), "доллар", "доллара", "долларов")}`)) : cleaned;
  const truncated = expanded !== null && expanded.length > VOICE_MAX_CHARS;
  let speech = expanded ?? "";
  if (truncated && (language === "tg" || language === "ru") && /\p{N}/u.test(cleaned)) {
    // A cut inside a written-out amount or time could change the value.
    speech = "";
  } else if (truncated) {
    const cut = speech.slice(0, VOICE_MAX_CHARS - 1);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    speech = end > 200 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
  }
  const hasLink = /(?:https?:\/\/|www\.|\[[^\]]+\]\([^)]*\)|\/(?:clients|properties)\/)/i.test(text);
  const promisedText = /(?:подробност|детал|карточк|список|ссылк|цифр)[\s\S]{0,100}(?:текст|отдельн)|(?:текст|отдельн)[\s\S]{0,100}(?:подробност|детал|карточк|список|ссылк)/i.test(full);
  const contactsRemoved = safeSpeech !== full;
  const needsWrittenDetails = expanded === null || hasLink || promisedText || contactsRemoved;
  return { text: full, speech, truncated, language, ambiguousLanguage, needsWrittenDetails, needsText: truncated || needsWrittenDetails };
}

export function prepareAssistantVoicePart(
  text: string, maskContacts: boolean, conversationLanguage?: AssistantSpeechLanguage,
): { part: AssistantReplyPlan; fallbackLanguage?: AssistantSpeechLanguage } {
  const part = prepareAssistantReply(text, maskContacts);
  const fallbackLanguage = conversationLanguage && part.language === "text-only" && !part.ambiguousLanguage
    && /[а-яёғӣқӯҳҷ]/iu.test(text) && !/\p{L}/u.test(text.replace(/[а-яёғӣқӯҳҷ]/giu, ""))
    ? conversationLanguage : undefined;
  return { part: fallbackLanguage ? prepareAssistantReply(text, maskContacts, fallbackLanguage) : part, fallbackLanguage };
}
/** Canonical public permalink for a CRM-verified Instagram post. */
export function assistantInstagramLink(value: string | null | undefined): string | null {
  const match = /^https:\/\/(?:www\.)?instagram\.com\/(p|reel|reels|tv)\/([a-z\d_-]{1,80})\/?(?:[?#][^\s]*)?$/iu.exec(value?.trim() ?? "");
  return match ? `https://www.instagram.com/${match[1].toLowerCase()}/${match[2]}/` : null;
}
