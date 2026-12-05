import { detectClientLanguage, type ClientLanguage } from "../ai/clientLanguage.js";
import { seriousTopicText } from "../ai/seriousTopics.js";
import { BW, EW } from "../ai/wordBoundary.js";
import { automationSwitchOn } from "../lib/automationSwitches.js";
import { NOT_OWN_REPLY } from "../lib/emojiPlacement.js";

/**
 * ПЕРЕПИСКА ШАБНАМ КАК У ОБЫЧНОГО ЧЕЛОВЕКА (владелец 06.12.2026, рубильник shabnamCasualChatEnabled):
 * «ха-ха и подобные слишком пунктуальные правильные убери все. Пусть будет ахаха и так далее».
 *
 * Два слоя: правило с примерами в промпте (ai/assistant/personaStyle.ts, CASUAL_CHAT_RULE) и этот фильтр. Фильтр делает
 * только то, что не меняет смысла: «ха-ха» → «ахаха», срезает дежурную вежливость («рада поднять вам настроение»),
 * точку в конце строки и заглавную у междометия. Работает ТОЛЬКО на короткой беседе: цифры (цены, коды ОБ-, телефоны,
 * даты), ссылки, списки, двоеточия, кавычки, черновики, подтверждения действий, рабочие слова и серьёзные темы
 * оставляют весь текст как есть. Главное условие — САМА ПРОСЬБА человека явно болтовня (isChitChatRequest): черновик
 * для клиента можно попросить тысячей способов, поэтому перечисляется не запрещённое, а разрешённое. Неизвестная
 * просьба или её нет — ответ не трогаем (манеру всё равно задаёт правило в промпте). Сомнение = не трогать.
 */

const CASUAL_MAX_CHARS = 200;
const CASUAL_MAX_LINES = 4;
const CASUAL_LINE_MAX_CHARS = 140;
/** С пустой строкой между абзацами — только совсем короткая беседа: длинный ответ абзацами не трогаем. */
const CASUAL_PARAGRAPHS_MAX_CHARS = 120;

/** Цифры, разметка, ссылки, двоеточие (метка, «вот текст:»), кавычки, пункт списка. */
const NOT_CHAT_SHAPE = /\p{N}|https?|www\.|t\.me|[@:`<>[\]{}=_\\/*#«»"„“”]|^\s*[-•▪·]\s/mu;
const word = (stems: string) => new RegExp(`${BW}(?:${stems})`, "iu");
/** Рабочий ответ и подтверждение действия (ru и tg): такие тексты пишутся грамотно. */
const WORK_STEMS = word(
  "объект|квартир|участ|цен[аыуе]|стоим|сомон|доллар|тысяч|миллион|клиент|карточк|сделк|показ|договор|задат|оплат|комисс|"
  + "адрес|район|телефон|номер|заявк|задач|объявлен|прода|аренд|ипотек|статус|монтаж|отч[её]т|запис|отправ|сохран|удал|"
  + "готов|тайёр|измени|поменя|добав|созда|подтверд|кнопк|напомн|отмен|постави|назнач|перенес|перенёс|обнов|опубликов|выполн|"
  + "нарх|хона|мизоҷ|мизоч|сабт|фирист|тасдиқ|тугма|ҳазор|эълон|фурӯш|намоиш|рақам|иваз|нест\\s+кард",
);
/** Соболезнования, извинения и отказы — тоже по всем правилам. */
const SOLEMN_STEMS = word("соболезн|сочувств|жаль|умер|смерт|похорон|извин|прости|ошиб|не\\s+(?:получилось|удалось|смогла)|таслият|ҳамдард|бубахш|мебахш");
/** «Дом» целым словом: «домой» и «домашний» — беседа. */
const HOUSE = new RegExp(`${BW}(?:дом|дома|доме|домов|дому)${EW}`, "iu");

/**
 * СЛОВА БОЛТОВНИ (ru и tg, «ё» как «е»): приветствия, спасибо, «как дела», шутки и похвала ей, короткие отклики.
 * Фильтр включается, только если КАЖДОЕ слово просьбы отсюда или это смех. «Поблагодари», «скажи», «ответь», «клиенту»,
 * «покупателю», «хозяину», «навис» сюда не входят и никогда не должны: тогда ответ — слова для другого человека.
 */
const CHIT_CHAT_WORDS = new Set(`
  привет приветик здравствуй здравствуйте доброе добрый доброй утро утра день вечер вечера ночи спокойной пока увидимся
  спасибо спс благодарю большое огромное пожалуйста взаимно
  как дела делишки настроение жизнь сама поживаешь поживаете у все ты вы тебя тебе вас вам я мне меня мы нас а и ну же то
  так очень это такая такой сегодня с со за шабнам мушовир
  смешная смешной смешно шутница шутник милая милый мило умница молодец классная классный класс прикольная прикол лучшая
  супер огонь красотка забавная добрая веселая даешь даете рассмешила
  ок окей ага угу да нет неа ой ого эх ух вау лол точно бывает правда серьезно понятно ясно ладно хорошо отлично здорово
  круто жиза
  салом ассалому алейкум ва раҳмат рахмат ташаккур калон шумо ту чӣ чи хел хуб хубед хуби нағз корҳо кор аҳвол
  офарин майлаш хуш бошед
`.trim().split(/\s+/u));
const LAUGH_WORD = /^(?:а?х(?:ах)+а?х?|(?:ха){1,}х?|(?:хи){2,}|ахах[ах]*|хах[ах]*)$/u;
const CHIT_CHAT_MAX_CHARS = 60;
const CHIT_CHAT_MAX_WORDS = 8;

export function isChitChatRequest(request: string | undefined): boolean {
  const text = (request ?? "").replace(/@\w+/gu, " ").trim().toLowerCase().replace(/ё/gu, "е");
  if (!text || text.length > CHIT_CHAT_MAX_CHARS || /\p{N}/u.test(text)) return false;
  const words = text.match(/\p{L}+/gu) ?? [];
  // Одни смайлики («😂») — тоже болтовня.
  if (!words.length) return /\p{Extended_Pictographic}/u.test(text);
  return words.length <= CHIT_CHAT_MAX_WORDS && words.every((w) => CHIT_CHAT_WORDS.has(w) || LAUGH_WORD.test(w));
}

export interface CasualTextContext {
  /** Слова самого человека, на которые это ответ. */
  request?: string;
  /** Её собственная реплика без чьей-либо просьбы («жизнь» в группе команды): черновиком быть не может. */
  ownInitiative?: boolean;
  requestLanguage?: ClientLanguage;
  /** Язык разговора целиком: короткое «ҳа» само по себе таджикским не распознаётся. */
  chatLanguage?: ClientLanguage;
}

function tajikTalk(ctx: CasualTextContext): boolean {
  return [ctx.requestLanguage, ctx.chatLanguage, ctx.request ? detectClientLanguage(ctx.request) : undefined]
    .some((language) => language === "tg" || language === "mixed");
}

function isCasualChat(text: string): boolean {
  const t = text.replace(/\|\|\|/gu, "\n").trim();
  if (!t || t.length > CASUAL_MAX_CHARS) return false;
  if (t.length > CASUAL_PARAGRAPHS_MAX_CHARS && /\n\s*\n/u.test(t)) return false;
  const lines = t.split("\n").filter((line) => line.trim());
  if (lines.length > CASUAL_MAX_LINES || lines.some((line) => line.length > CASUAL_LINE_MAX_CHARS)) return false;
  return !NOT_CHAT_SHAPE.test(t) && !NOT_OWN_REPLY.test(t) && !WORK_STEMS.test(t) && !HOUSE.test(t) && !SOLEMN_STEMS.test(t) && !seriousTopicText(t);
}

/**
 * Таджикская реплика: там «ха-ха» может значить «да-да» (так пишут без «ҳ»), поэтому смех не переписываем —
 * менять смысл нельзя.
 */
const TAJIK = new RegExp(`[ҳҷқғӯӣ]|${BW}(?:ман|мо|шумо|хуб|бале|рахмат|ташаккур|аст|мешавад|майлаш|салом|кардам|мекунам)${EW}`, "iu");
const HYPHEN_LAUGH = /(?<![\p{L}-])ха(?:-ха)+(?![\p{L}-])/giu;

function laughLikePeople(text: string): string {
  if (TAJIK.test(text)) return text;
  return text.replace(HYPHEN_LAUGH, (laugh) => {
    const out = `а${"ха".repeat(laugh.split("-").length)}`;
    return /^Х/u.test(laugh) ? `А${out.slice(1)}` : out;
  });
}

/** Дежурная вежливость: срезается только целой фразой, после неё конец предложения, смайлик или конец строки. */
const PHRASE_END = String.raw`(?=\s*(?:[.!?…)]|\p{Extended_Pictographic}|$))`;
const CANNED_GLAD = new RegExp(
  String.raw`(^|[.!?…,]\s*)(?:(?:я\s+)?(?:очень\s+|так\s+|всегда\s+|всегда\s+очень\s+)?рада(?:,)?\s+(?:`
  + String.raw`что\s+(?:вам|тебе)\s+(?:весело|смешно|понравилось|нравится)|`
  + String.raw`(?:что\s+)?(?:смогла\s+|получилось\s+|удалось\s+)?(?:поднять|подняла)\s+(?:вам\s+)?настроение|`
  + String.raw`(?:что\s+)?(?:смогла\s+)?(?:вас\s+)?(?:развеселить|развеселила|рассмешить|рассмешила|порадовать|порадовала)(?:\s+вас)?|`
  + String.raw`помочь(?:\s+вам)?|стараться(?:\s+для\s+вас)?))${PHRASE_END}`,
  "giu",
);
function dropCanned(line: string): string {
  const out = line.replace(CANNED_GLAD, "$1");
  if (out === line) return line;
  return out
    // Осиротевшие знаки на месте вырезанной фразы.
    .replace(/^[\s.,!?…)]+/u, "")
    .replace(/[,\s]+(?=[.!?…])|,(?=\s*(?:\p{Extended_Pictographic}|$))/gu, "")
    .replace(/([.!?…])[\s]*[.!?…)]+/gu, "$1")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

/** Точка в самом конце строки (перед смайликами тоже). Многоточие и сокращения («т.д.», «г.») не трогаем. */
const FINAL_DOT = /(?<![.\s])\.(?=(?:\s|\p{Extended_Pictographic}|️)*$)/u;
const ABBREVIATION = /(?:^|[\s.(])(?:\p{L}|др|пр|ул|см|им|гг|руб|коп|мкр)\.(?:\s|\p{Extended_Pictographic}|️)*$/iu;
const dropFinalDot = (line: string) => (ABBREVIATION.test(line) ? line : line.replace(FINAL_DOT, ""));

/** С маленькой буквы начинаем только междометие: имя или название так не заденет. */
const INTERJECTION = /^(?:Ахах[ах]*|Хах[ах]*|Ой|Ага|Угу|Ну|Ок|Окей|Ого|Эх|Ух|Да|Неа|Спасибо|Привет)(?![\p{L}])/u;

/** Чистая функция без рубильника: просьба не болтовня или ответ не беседа — вернёт байт в байт. */
export function casualizeChatText(text: string, ctx: CasualTextContext = {}): string {
  if (!(ctx.ownInitiative || isChitChatRequest(ctx.request)) || !isCasualChat(text)) return text;
  // В таджикском и смешанном разговоре смех не переписываем.
  const pieces = (tajikTalk(ctx) ? text : laughLikePeople(text)).split(/(\n|\|\|\|)/u);
  let removed = false;
  const out = pieces.map((piece) => {
    if (piece === "\n" || piece === "|||" || !piece.trim()) return piece;
    const trimmed = piece.trim();
    const cleaned = dropCanned(trimmed);
    if (!cleaned) removed = true;
    return piece.replace(trimmed, () => dropFinalDot(cleaned));
  }).join("");
  // Вырезанная целиком реплика не оставляет пустых строк и пустых кусков серии.
  const tidy = removed
    ? out.split("|||").map((part) => part.replace(/\n{3,}/gu, "\n\n").trim()).filter(Boolean).join(" ||| ")
    : out;
  return tidy.trim().replace(INTERJECTION, (w) => w.toLowerCase()) || "🙂";
}

/** Дверь для отправки: рубильник ВЫКЛ или сбой чтения настроек — текст как был. */
export async function casualizeChatTextIfOn(text: string, ctx: CasualTextContext = {}): Promise<string> {
  const on = await automationSwitchOn("shabnamCasualChatEnabled").catch(() => false);
  return on ? casualizeChatText(text, ctx) : text;
}
