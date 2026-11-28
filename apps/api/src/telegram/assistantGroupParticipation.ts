import { z } from "zod";
import { formatPropertyCode } from "@royal-home/shared";
import type { PropertyRefRecord } from "../lib/propertyRefLookup.js";

const CODE = String.raw`(?:об|ob|объект(?:а|е)?)\s*[-–—№#]?\s*(\d{1,8})`;
const PROPERTY_CODE = new RegExp(CODE, "iu");
const RU = String.raw`(?:какая цена|сколько стоит|ещ[её] актуален)`;
const TG = String.raw`(?:(?:нархаш чанд|чанд пул)(?:\s+шуд)?|ҳоло дар фурӯш аст)`;
const endings = "[?!.]*$";
const patterns = [
  { lang: "ru", re: new RegExp(String.raw`^(?:коллеги[,!]?\s+)?(?:(?:подскажите|кто подскажет)[,:]?\s+)?${RU}\s+(?:(?:у|по|на)\s+)?${CODE}${endings}`, "iu") },
  { lang: "ru", re: new RegExp(String.raw`^(?:по\s+)?${CODE}[,:]?\s+${RU}${endings}`, "iu") },
  { lang: "tg", re: new RegExp(String.raw`^${CODE}[,:]?\s+${TG}${endings}`, "iu") },
  { lang: "tg", re: new RegExp(String.raw`^${TG}\s+${CODE}${endings}`, "iu") },
] as const;

export function unaddressedPropertyQuestion(raw: string): { ref: string; lang: "ru" | "tg" } | null {
  if (!raw || raw.length > 160 || /[\r\n]/u.test(raw)) return null;
  const text = raw.trim().replace(/\s+/g, " ");
  for (const { re, lang } of patterns) {
    const match = re.exec(text);
    if (match && Number(match[1]) > 0) return { ref: `ОБ-${match[1]}`, lang };
  }
  return null;
}

const READ_START = /^(?:(?:коллеги|пожалуйста|лутфан)[,:]?\s+)*(?:подбер(?:и|ите)|найд(?:и|ите)|покаж(?:и|ите)|подскаж(?:и|ите)|провер(?:ь|ьте)|какие|какой|какая|сколько|где|когда|почему|есть ли|есть у нас|что (?:у меня|у нас|с)|нишон деҳ(?:ед)?|ёб(?:ед)?|пайдо кун(?:ед)?|санҷ(?:ед)?|кадом|чанд|кай|дар куҷо|оё|чӣ|чаро)(?:[, :]\s*|$)/iu;
const AVAILABILITY_QUESTION = /(?:^|\s)(?:есть|найд[её]тся|ҳаст|дорем)\s*\?$/iu;
const READ_SUBJECT = /(?:^|[^\p{L}\p{N}])(?:объект\p{L}*|об\s*-\s*\d+|ob\s*-\s*\d+|квартир\p{L}*|дом(?:а|ов|у|е)?|участ(?:ок|к\p{L}*)|клиент\p{L}*|показ\p{L}*|задач\p{L}*|хона\p{L}*|ҳуҷра\p{L}*|муштарӣ|муштарии|муштариён|намоиш\p{L}*|вазифа\p{L}*|(?:авто|пере)?монтаж\p{L}*|ролик\p{L}*|видео\p{L}*|навор\p{L}*|сомон\p{L}*)(?=$|[^\p{L}\p{N}])/iu;
const STATUS_WORDS = /(?:статус|почему|где (?:карточка|наш|мой)|у монтаж[её]ра|на монтаж[её]|на перемонтаж[её]|дар куҷо|дар кучо|вазъияташ|ҳоло ч[ӣи] хел|акс дорад|пайвандашро|есть ли фото|можно ссылку)/iu;
const STATUS_DELAY = /(?:недел\p{L}*|\d+\s+(?:дн\p{L}*|рӯз)|ҳафта|хафта)\s+.*(?:не готов|не получается|не сдел|дер|нашуд)|(?:почему|чаро)\s+.*(?:недел|ҳафта|хафта)/iu;

// An object and a question are both required; a standalone mention of a post is ordinary chat.
const PUBLICATION_PROPERTY = /(?<![\p{L}\p{N}])(?:объект\p{L}*|квартир\p{L}*|дом(?:а|ов|у|е)?|хона\p{L}*|ҳавл\p{L}*|[кқ][оа]робк\p{L}*)(?![\p{L}\p{N}])/iu;
const PUBLICATION_QUESTION = /(?:^|\s)(?:(?:пост|нашр)\s+(?:на)?шуд(?:ааст)?\s*(?:м[иӣ]\s*\??|\?)|(?:уже\s+)?(?:выложили|опубликовали)\s*\?)$/iu;

export function propertyPublicationQuestion(text: string): boolean {
  return (PUBLICATION_PROPERTY.test(text) || PROPERTY_CODE.test(text)) && PUBLICATION_QUESTION.test(text);
}

export function unaddressedReadRequest(text: string): boolean {
  if (!text || text.length > 500 || /[\r\n]|https?:\/\/|не\s+(?:отвечай(?:те)?|вмешивайся)|хомӯш бош/iu.test(text)) return false;
  if (propertyPublicationQuestion(text)) return true;
  return READ_SUBJECT.test(text) && (READ_START.test(text) || AVAILABILITY_QUESTION.test(text)
    || (text.endsWith("?") && STATUS_WORDS.test(text))
    || (PROPERTY_CODE.test(text) && STATUS_WORDS.test(text)) || STATUS_DELAY.test(text));
}

/**
 * ЯСНЫЙ РАБОЧИЙ ВОПРОС БЕЗ ОБРАЩЕНИЯ (24.11.2026, жалоба владельца: «молчит, пока не напишешь
 * "Шабнам"», новички спрашивают, она не отвечает). Вдобавок к unaddressedReadRequest: подбор
 * вариантов («есть двушка в Сино до 50 тысяч?») и как пользоваться CRM («как добавить объект в CRM?»).
 *
 * Нужны ОБА признака: вопрос по форме (вопросительное начало, «найдите/покажите», «есть …?») и
 * рабочий предмет (объект, вариант, комнаты, CRM, заявка). Отсекаем: болтовню («как дела?»), длинные
 * и многострочные тексты, ссылки, «не отвечай», обращение к другому человеку (@ник, «Фируза, …»).
 * Ответ на чужое сообщение вызывающий отсекает сам (reply_to человека — разговор людей).
 */
// Предмет делим на два вида (ревью 25.11.2026): «что ищут» (варианты, комнаты) и «CRM» (карточка,
// заявка). Слабые начала («нужна», «ищу», «оё», «… есть?») — только с первым: «Заявка от Умеда есть?»
// и «Можно ли завтра показать клиенту из заявки?» — разговор людей, а не вопрос к помощнице.
const B = String.raw`(?:^|[^\p{L}\p{N}])`;
const E = String.raw`(?=$|[^\p{L}\p{N}])`;
// Число комнат — одна цифра 1–5 (повторное ревью 25.11.2026): «2к», «2-к», «3х комнатная», «2 ком». Сумма
// («50 к», «100 к», «2 500к») — не комнаты: перед цифрой нет другой цифры, «к» слитно с ней; «х» — только с «комн/ком»
// («2х экземплярах» — не квартира).
const ROOM_COUNT = String.raw`(?<![\p{N}.,])(?<![\p{N}][\s.,])[1-5](?:-?к|\s*-?\s*(?:х\s*-?\s*)?ком\p{L}*)`;
/** «Нужна трёшка, кто может завтра показать?» — просьба к людям, не к помощнице. */
const PEOPLE_TASK = /кто\s+(?:может|сможет|из\s+вас|покажет|поедет|свободен|возьм\p{L}*)/iu;
/** «Найдите мне клиента на двушку» — ищут покупателя среди людей, а не вариант в базе. */
const CLIENT_SEARCH = /(?:найд|ищ|подбер)\p{L}*\s+(?:\p{L}+\s+)?клиент/iu;
const LISTING_WORDS = String.raw`(?:вариант\p{L}*|${ROOM_COUNT}|(?:одно|двух|тр[её]х|четыр[её]х|пяти)комнат\p{L}*|двушк\p{L}*|тр[её]шк\p{L}*|однушк\p{L}*|комнат\p{L}*|новостро\p{L}*|вторичк\p{L}*|ҳуҷрагӣ|хуҷрагӣ|хучраги|ҳавлӣ|хавли)`;
const LISTING_SUBJECT = new RegExp(`${B}${LISTING_WORDS}${E}`, "iu");
const CRM_MARK = String.raw`(?:crm|црм|срм)`;
const CRM_SUBJECT = new RegExp(String.raw`${B}(?:${CRM_MARK}|карточк\p{L}*|заявк\p{L}*)${E}`, "iu");
const ASK_PREFIX = String.raw`^(?:(?:коллеги|ребята|пожалуйста|скажите|кто\s+знает|ҳамкорон|дӯстон|салом|привет|здравствуйте|ассалому\s+алейкум|ассалом|добрый\s+(?:день|вечер)|доброе\s+утро)[,:!.]?\s+)*`;
/** Сильное начало: само по себе просьба к помощнице, годится с любым рабочим предметом. */
const STRONG_ASK = new RegExp(ASK_PREFIX + String.raw`(?:(?:подбер(?:и|ите)|найд(?:и|ите)|покаж(?:и|ите)|подскаж(?:и|ите)|нишон\s+деҳ(?:ед)?|ёб(?:ед)?|пайдо\s+кун(?:ед)?)(?=$|[\s,:!?])|как(?:\s+(?:мне|нам|тут|здесь|в\s+${CRM_MARK}))?\s+(?:добавить|внести|завести|поменять|изменить|найти|посмотреть|загрузить|отправить|сделать|удалить|закрыть|передать|назначить|отметить|записать|выложить|опубликовать|привязать)|где\s+(?:в\s+${CRM_MARK}|посмотреть|найти|смотреть)|можно\s+ли\s+(?:.*\s)?в\s+${CRM_MARK}${E}|ч[ӣи]\s*(?:тавр|хел)|чихел)`, "iu");
/** Слабое начало: только про то, что ищут (варианты, комнаты), и «нужна/ищу» — только вопросом. */
const LISTING_ASK = new RegExp(ASK_PREFIX + String.raw`(?:есть\s+(?:ли\s+)?(?:у\s+нас\s+)?(?:какие[-\s]?(?:нибудь|то)\s+)?(?:вариант|квартир|дом|участ|объект|\d|одно|двух|тр[её]х|двушк|тр[её]шк|однушк|новостро)|(?:нужн[аы]|нужен|ищу|ищем|ищет)\s.*\?\s*$|кадом|оё|(?:вариант|хона|ҳавлӣ)\p{L}*\s+(?:ҳаст|хаст|дорем|доред))`, "iu");
const HELP_AVAILABILITY_END = /(?:^|\s)(?:есть|найд[её]тся|ҳаст|хаст|дорем|доред)\s*\?$/iu;
const MENTIONS_SOMEONE = /(?:^|\s)@\w{3,}/u;
const LEADING_NAME = /^([\p{Lu}][\p{Ll}]{1,20})(?:\s+(?:ака|апа|ҷон|джон|жон))?,\s/u;
const NOT_A_NAME = new Set(["коллеги", "ребята", "друзья", "пожалуйста", "подскажите", "скажите", "салом", "привет",
  "здравствуйте", "ассалому", "ҳамкорон", "дӯстон", "кто", "как", "где", "есть", "можно", "нужна", "нужен", "ищу", "ищем", "срочно"]);
/** «@ник …» или «Фируза, …» в начале — человек говорит с человеком, а не спрашивает всех. */
function speaksToPerson(text: string): boolean {
  const name = LEADING_NAME.exec(text)?.[1];
  return MENTIONS_SOMEONE.test(text) || Boolean(name && !NOT_A_NAME.has(name.toLowerCase()));
}

export function unaddressedHelpQuestion(text: string): boolean {
  if (!text || text.length > 300 || /[\r\n]|https?:\/\/|не\s+(?:отвечай(?:те)?|вмешивайся)|хомӯш бош/iu.test(text)) return false;
  if (speaksToPerson(text) || PEOPLE_TASK.test(text) || CLIENT_SEARCH.test(text)) return false;
  const listing = LISTING_SUBJECT.test(text);
  if ((listing || CRM_SUBJECT.test(text)) && STRONG_ASK.test(text)) return true;
  return listing && (LISTING_ASK.test(text) || HELP_AVAILABILITY_END.test(text));
}

/**
 * УРОКИ БЕЗ ОБРАЩЕНИЯ (28.11.2026, прод-группа, сообщение 1095: «Можно урок 10 отправить. И вообще расскажи…»).
 * Уроки по CRM присылает только Шабнам, поэтому просьба о НАШЕМ уроке в рабочей группе — к ней. Признак нашего урока
 * обязателен (ревью 28.11): номер («урок 10», «дарси 3»), «уроки по CRM», «видеоурок», «дарс», урок про рабочий
 * предмет («урок про обложки»). «У сына завтра урок?», «Есть урок английского?» — мимо. Плюс просьба (можно,
 * отправьте, где, какой, есть, вопрос). Ход «только чтение»; прислать урок прямо в группу она может по имени или
 * в окне разговора.
 */
const LESSON_MARK = /(?:^|[^\p{L}])(?:(?:урок|дарс)\p{L}*\s*(?:№\s*)?\d{1,3}(?!\d)|урок\p{L}*\s+(?:по\s+|в\s+)?(?:crm|црм|срм)(?![\p{L}])|(?:crm|црм|срм)[-\s]+урок|видеоурок|дарс(?:ҳо|хо|и|ро|ҳои|хои)?(?![\p{L}])|урок\p{L}*\s+(?:про|о|об|по)\s+(?:обложк|объект|карточк|заявк|монтаж|ролик|клиент|показ|озвучк|фото|публикац|перемонтаж)\p{L}*)/iu;
const LESSON_ASK = /(?:^|[^\p{L}])(?:можно|отправ\p{L}*|скин\p{L}*|пришл\p{L}*|дай(?:те)?|где|какой|какие|какая|есть|расскаж\p{L}*|объясн\p{L}*|фирист\p{L}*|равон|куҷо|кучо|кадом|ҳаст|хаст)(?=$|[^\p{L}])|\?|(?:урок|дарс)\p{L}*\s*(?:№\s*)?\d{1,3}(?!\d)/iu;

export function unaddressedLessonRequest(text: string): boolean {
  if (!text || text.length > 300 || /[\r\n]|https?:\/\/|не\s+(?:отвечай(?:те)?|вмешивайся)|хомӯш бош/iu.test(text)) return false;
  if (speaksToPerson(text) || PEOPLE_TASK.test(text)) return false;
  return LESSON_MARK.test(text) && LESSON_ASK.test(text);
}

export type GroupConfirmationTool ="change_property_price" | "send_to_remake";

const RUSSIAN_PRICE_VERB = String.raw`(?:поменяй(?:те)?|измени(?:те)?|обнови(?:те)?|поставь(?:те)?|снизь(?:те)?|подними(?:те)?)`;
const RUSSIAN_PRICE_REQUEST_START = new RegExp(String.raw`^${RUSSIAN_PRICE_VERB}(?:\s|$)`, "iu");
const TAJIK_PRICE_VERB = String.raw`(?:мон(?:ед|ен)|бумон|иваз кун(?:ед)?)`;
const TAJIK_PRICE_VERB_IN_TEXT = new RegExp(String.raw`(?:^|\s)${TAJIK_PRICE_VERB}(?=$|[\s,.!])`, "iu");
const TAJIK_PRICE_PREFIX = new RegExp(String.raw`^(?:(?:аз\s+имрӯз|имрӯз|ҳозир|лутфан)[,\s]+)*(?:(?:барои\s+)?${CODE}(?:-ро)?[\s,:]+)?(?:лутфан[,\s]+)?`, "iu");
const TAJIK_PRICE_AMOUNT = String.raw`\d[\d\s]*\s+(?:сомон[ӣи]?|ҳазор|хазор)(?:\s+сомон[ӣи]?)?`;
const TAJIK_PRICE_REQUEST_START = new RegExp(String.raw`^(?:нарх(?:и|ро|аш(?:ро)?)?|${TAJIK_PRICE_VERB}|${TAJIK_PRICE_AMOUNT}\s+${TAJIK_PRICE_VERB})(?=$|[\s,:.!])`, "iu");
const TAJIK_SAID = String.raw`гуфт(?:ам|ум|ӣ|и|ед|анд)?(?![\p{L}\p{N}])`;
const TAJIK_PRICE_REPORT = new RegExp(String.raw`(?<![\p{L}\p{N}])${TAJIK_SAID}`, "iu");
const TAJIK_PRICE_ATTRIBUTION = new RegExp(String.raw`^[\s,;:–—-]*${TAJIK_SAID}`, "iu");
const PRICE_CONDITION = /(?<![\p{L}\p{N}])(?:если|агар|при\s+условии|ба\s+шарте\s+ки)(?![\p{L}\p{N}])/iu;
const PRICE_EXPLANATION = /^(?:если\s+спросят|агар\s+пурсанд)\s*,/iu;
const PRICE_VERB_IN_NOTE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${RUSSIAN_PRICE_VERB}|${TAJIK_PRICE_VERB})(?![\p{L}\p{N}])`, "iu");

export function unaddressedConfirmationRequest(text: string): GroupConfirmationTool | null {
  // Without a direct address, accept only unambiguous instructions with an exact CRM code.
  if (!PROPERTY_CODE.test(text) || text.length > 350 || /[\r\n]|https?:\/\/|\?|(?:^|\s)(?:не|нет)\s|(?:накун|намон)/iu.test(text)) return null;
  const clean = text.replace(/^(?:пожалуйста|лутфан)[, ]+/iu, "");
  const [priceCommand, ...notes] = clean.split(/(?<=[.!])\s+(?=\p{L})/u);
  // A separate explanation for colleagues is safe only if it contains no further price instruction.
  const unconditionalPrice = PROPERTY_CODE.test(priceCommand) && !PRICE_CONDITION.test(priceCommand)
    && !notes.some(note => PRICE_CONDITION.test(note)
      && (!PRICE_EXPLANATION.test(note) || /\d/u.test(note) || PRICE_VERB_IN_NOTE.test(note)));
  if (unconditionalPrice && RUSSIAN_PRICE_REQUEST_START.test(priceCommand)
      && /цен[ауые]/iu.test(priceCommand) && /\d\s*(?:сомон|тыс|tjs|usd|доллар)/iu.test(priceCommand)) return "change_property_price";
  if (groupMontageCommand(clean)) return "send_to_remake";
  if (!unconditionalPrice || !TAJIK_PRICE_REQUEST_START.test(priceCommand.replace(TAJIK_PRICE_PREFIX, ""))
      || !/(?:нарх|сомон)/iu.test(priceCommand) || !/\d\s*(?:сомон|ҳазор|хазор)/iu.test(priceCommand)) return null;
  const verb = TAJIK_PRICE_VERB_IN_TEXT.exec(priceCommand);
  if (verb && !TAJIK_PRICE_REPORT.test(priceCommand.slice(0, verb.index))
      && !TAJIK_PRICE_ATTRIBUTION.test(priceCommand.slice(verb.index + verb[0].length))) return "change_property_price";
  return null;
}

/** A short status question can refer to the object in the message it answers. */
export function groupStatusFollowUp(text: string, quoted: string): boolean {
  return READ_SUBJECT.test(quoted)
    && (STATUS_DELAY.test(text) || (text.endsWith("?") && STATUS_WORDS.test(text)))
    && !/https?:\/\/|не\s+(?:отвечай(?:те)?|вмешивайся)|хомӯш бош/iu.test(text);
}

/** Use only visible, unique object numbers from a reply. Never copy its stale result or instructions. */
export function groupPropertyRefs(text: string): string[] {
  return groupPropertyReferenceNumbers(text, 8).map(id => formatPropertyCode(id));
}

export function groupInstagramLinkRequest(text: string, quoted: string): { ref: string; tajik: boolean } | null {
  if (text.length > 180 || !/(?:инстаграм|instagram)/iu.test(text)
      || !/(?:ссылк|пайванд|линк)/iu.test(text)
      || !/\?|(?<!\p{L})(?:дай(?:те)?|скинь(?:те)?|отправь(?:те)?|покажи(?:те)?|пришли(?:те)?|где|можно|нужна|парто|фирист\p{L}*|равон|диҳ\p{L}*)(?!\p{L})/iu.test(text)
      || /https?:\/\/|(?<!\p{L})(?:не надо|не нужно)(?!\p{L})|(?<!\p{L})(?:не|накун|иваз|измени|обнови|снизь)(?!\p{L})|[;\r\n]/iu.test(text)) return null;
  const current = groupPropertyRefs(text);
  const refs = current.length ? current : groupPropertyRefs(quoted);
  return refs.length === 1 ? { ref: refs[0], tajik: /пайванд|парто|фирист|равон|диҳ|(?:инстаграм|линк)и(?!\p{L})/iu.test(text) } : null;
}

/** The same exact visible code identifies evidence at capture and at search. */
export function groupPropertyReferenceNumbers(text: string, maxDigits = 10): number[] {
  const ids = [...text.matchAll(/(?<![\p{L}\p{N}])(?:ОБ|OB)[\s\-–—№#]+(\d{1,10})(?![\p{L}\p{N}])/giu)]
    .filter(match => match[1].length <= maxDigits)
    .map(match => Number(match[1]))
    .filter(id => id > 0 && id <= 2_147_483_647);
  return [...new Set(ids)];
}

/** Only an explicit question about chat history can use archived evidence. */
export function groupHistoryQuestion(text: string, replyToMessageId?: number) {
  if (text.length > 200 || /[\r\n]|https?:\/\/|не\s+(?:отвечай(?:те)?|вмешивайся)|хомӯш бош/iu.test(text)) return null;
  const ask = /^(?:а\s+)?(?:что\s+(?:(?:уже|тут|здесь)\s+)*(?:писали|написали|говорили|просили|обсуждали)|(?:то ҳол\s+)?ч[ӣи]\s+(?:(?:ин ҷо|пештар)\s+)?(?:навиштанд|гуфтанд|пурсиданд))(?=$|[\s?!.])/iu;
  const askAuthor = /^(?:а\s+)?(?:кто\s+(?:(?:тут|здесь)\s+)?(?:писал|написал|сказал|просил)|к[ӣи]\s+(?:(?:ин ҷо|пештар)\s+)?(?:навишт|гуфт|пурсид))(?=$|[\s,?!.])/iu;
  const question = text.replace(/^(?:дар бораи|по)\s+(?:об|ob)[\s\-–—№#]+\d{1,10}(?:\s+дар\s+(?:ин|[ҳх]амин)\s+ҷо)?[\s,:]+/iu, "");
  if (!ask.test(question) && !askAuthor.test(question)) return null;
  const refs = groupPropertyReferenceNumbers(text);
  if (refs.length === 1) return { propertyShortId: refs[0] };
  if (!refs.length && replyToMessageId) return { replyToMessageId };
  return null;
}

const MONTAGE_COMMAND = /^(?:(?:пожалуйста|лутфан)[, ]+)?(?:(?:отправь(?:те)?|перешли(?:те)?|верни(?:те)?)\s*(?:.*?\s)?(?:монтаж[её]ру|на (?:пере)?монтаж|на переделку)|(?:фиристон(?:ед)?|фиристед|равон кун(?:ед)?)\s*(?:.*?\s)?ба\s+(?:монтаж(?:[её]р)?|аз\s*нав\s*монтаж)|ба\s+монтаж(?:[её]р)?\s+(?:фиристон(?:ед)?|фиристед|равон кун(?:ед)?))(?=$|[\s,.!?:—–-])/iu;

export function groupMontageCommand(text: string): { tail: string; tajik: boolean } | null {
  const match = MONTAGE_COMMAND.exec(text.trim());
  if (!match || /(?:^|\s)(?:не|нет)\s|(?:нафирист|накун)/iu.test(text)) return null;
  return {
    tail: text.trim().slice(match[0].length).replace(/^[\s,.!?:—–-]+/u, "").trim(),
    tajik: /(?:фирист|равон кун)/iu.test(match[0]),
  };
}

export function isGroupPropertyFollowUp(text: string): boolean {
  return /^(?:а\s+)?(?:сколько\s+(?:стоит|дней|часов)|какая\s+цена|какой\s+статус|где\s+(?:он|она|ролик|объект)|что\s+с\s+(?:ним|ней|роликом|объектом)|(?:покажи|скинь|пришли)\s+(?:фото|фотки|карточку)|нархаш\s+чанд|чанд\s+(?:рӯз|руз|соат)|дар\s+ку[ҷч]о|акс(?:аш|ҳояш)?\s+(?:ҳаст|дорад))/iu.test(text);
}

/** A standalone follow-up has no new subject. The group window supplies only the property number. */
export function isShortPropertyFollowUp(text: string): boolean {
  return /^(?:а\s+)?(?:сколько\s+(?:стоит|(?:дней|часов)(?:\s+уже)?(?:\s+на\s+монтаже)?)|какая\s+цена|какой\s+статус|где\s+(?:он|она|ролик)|что\s+с\s+(?:ним|ней|роликом)|(?:покажи|скинь|пришли)\s+(?:фото|фотки|карточку)|(?:есть|можно)\s+фото|нархаш\s+чанд(?:\s+шуд)?|чанд\s+(?:р[ӯу]з|соат)(?:\s+(?:шуд|дар монтаж аст))?|дар\s+ку[ҷч]о(?:ст)?|акс(?:аш|ҳояш)?\s+(?:ҳаст|дорад))\s*[?!.]*$/iu.test(text);
}

export const GROUP_REMAKE_REASON_QUESTION = {
  ru: (ref: string) => `Что поправить в ролике ${ref}?`,
  tg: (ref: string) => `Дар навори ${ref} чиро иваз кунем?`,
};

export function isGroupRemakeReasonQuestion(text: string): boolean {
  return /^(?:Что поправить в ролике ОБ-|Дар навори ОБ-)/u.test(text);
}

const serviceUser = z.object({ id: z.number().int(), is_bot: z.boolean(), username: z.string().optional() });
const serviceMembers = z.array(serviceUser).min(1).max(200);
export function groupMembershipEvent(added: unknown, left: unknown, username: string): "bot-added" | "bot-left" | "people-joined" | null {
  const ourBot = (user: z.infer<typeof serviceUser>) => user.is_bot && user.username?.toLowerCase() === username.toLowerCase();
  const departed = serviceUser.safeParse(left);
  if (departed.success && ourBot(departed.data)) return "bot-left";
  const arrivals = serviceMembers.safeParse(added);
  if (!arrivals.success) return null;
  if (arrivals.data.some(ourBot)) return "bot-added";
  return arrivals.data.some(member => !member.is_bot) ? "people-joined" : null;
}
/**
 * СЛУЖЕБНОЕ СООБЩЕНИЕ «ГРУППА СТАЛА СУПЕРГРУППОЙ» (20.11.2026). Telegram присылает его дважды: в старую
 * группу (`migrate_to_chat_id`, chat.id — старый) и в новую супергруппу (`migrate_from_chat_id`, chat.id —
 * новый). Результат — пара «старый id → новый» либо null, если сообщение не про переезд или значения
 * непохожи на настоящие (новый обязан быть id супергруппы с префиксом -100, старый — отрицательным).
 */
export function groupMigrationEvent(chatId: unknown, migrateTo: unknown, migrateFrom: unknown): { oldChatId: string; newChatId: string } | null {
  const id = z.number().int().refine(Number.isSafeInteger).refine(value => value < 0);
  const here = id.safeParse(chatId), to = id.safeParse(migrateTo), from = id.safeParse(migrateFrom);
  const [oldId, newId] = to.success && here.success ? [here.data, to.data]
    : from.success && here.success ? [from.data, here.data] : [null, null];
  if (oldId === null || newId === null || oldId === newId || !String(newId).startsWith("-100")) return null;
  return { oldChatId: String(oldId), newChatId: String(newId) };
}
export const GROUP_WELCOME_INTERVAL_MS = 60_000;
export const GROUP_QUIET_MS = 30 * 60_000;
// Только против дубля своего же ответа на два сообщения подряд; число — telegram/assistantLimits.ts (28.11).
export { PROACTIVE_GROUP_INTERVAL_MS } from "./assistantLimits.js";

/**
 * Быстрый путь «помолчи» без модели. Сообщение должно быть ВЕСЬ командой (вежливая приставка или
 * суффикс допустимы): «помолчи, а потом посмотри цену» — обычный запрос. Остальные формулировки
 * («хватит писать сюда на сегодня», «до вечера не отвечай») решает модель инструментом
 * set_group_quiet (ai/assistant/tools/groupQuietTool.ts); эта регулярка лишь ускоряет частые случаи.
 * Таджикский пишут и с «ӯ», и с «у»/«ў» (на телефоне без раскладки).
 */
const POLITE = String.raw`(?:пожалуйста|пжлст|плиз|илтимос|лутфан)`;
const QUIET_COMMAND = String.raw`(?:помолчи(?:те)?|замолчи|молчи|тише|стоп|хватит(?:\s+(?:писать|отвечать|болтать))?|(?:пока\s+)?не\s+(?:отвечай|пиши)(?:\s+сюда)?|хом[ӯуў]ш\s+(?:бош|шав|кун)|[ҷч]авоб\s+над[еи][ҳх])`;
const RESUME_COMMAND = String.raw`(?:продолжай|можешь\s+(?:отвечать|писать)|аз\s+нав\s+[ҷч]авоб\s+де[ҳх])`;
const QUIET_RE = new RegExp(String.raw`^(?:${POLITE},?\s+)?${QUIET_COMMAND}(?:,?\s+${POLITE})?$`, "iu");
const RESUME_RE = new RegExp(String.raw`^(?:${POLITE},?\s+)?${RESUME_COMMAND}(?:,?\s+${POLITE})?$`, "iu");

export function requestedGroupParticipation(text: string): "quiet" | "resume" | null {
  const command = text.trim().replace(/[.!?]+$/u, "").replace(/\s+/gu, " ");
  if (QUIET_RE.test(command)) return "quiet";
  if (RESUME_RE.test(command)) return "resume";
  return null;
}

const STATUS = {
  ru: { PENDING_REVIEW: "на проверке", AWAITING_PHOTOS: "ожидает фото", AWAITING_VIDEO: "ожидает видео", EDITING: "на монтаже", AVAILABLE: "в продаже", RESERVED: "забронирован", SOLD: "продан", WITHDRAWN: "снят с продажи" },
  tg: { PENDING_REVIEW: "ҳоло месанҷанд", AWAITING_PHOTOS: "ҳоло аксашро интизоранд", AWAITING_VIDEO: "ҳоло наворашро интизоранд", EDITING: "навораш ҳоло тайёр нест", AVAILABLE: "дар фурӯш", RESERVED: "банд аст", SOLD: "фурӯхта шуд", WITHDRAWN: "аз фурӯш гирифтанд" },
} as const;

// Use only the verified card, price and stage. Never send a contact, private note or inferred detail.
export function proactivePropertyReply(p: Pick<PropertyRefRecord, "shortId" | "price" | "currency" | "status">, lang: "ru" | "tg"): string {
  const amount = Number(p.price);
  const card = `[${formatPropertyCode(p.shortId)}](/properties/${p.shortId})`;
  const currency = p.currency === "USD" ? "USD" : lang === "tg" ? "сомонӣ" : "сомони";
  const price = Number.isFinite(amount) && amount > 0 ? ` · ${amount.toLocaleString("ru-RU")} ${currency}` : "";
  return `${card} — ${STATUS[lang][p.status]}${price}.`;
}
/** Entire utterance only: "thanks, and change the price" is still a request. */
export function groupAcknowledgment(words: string): "👍" | "😁" | null {
  if (words.length > 90 || /[?？؟]/u.test(words)) return null;
  const text = words.normalize("NFC").toLowerCase()
    .replace(/^[\s,،.!…]+|[\s,،.!…]+$/gu, "")
    .replace(/^(?:шабнам|мушовир)[\s,:!—–-]+/u, "")
    .replace(/[\s,]+(?:шабнам|мушовир)[.!…\s]*$/u, "")
    .trim();
  if (/^(?:(?:ҳа|ха|да|хуб|ок)[\s,.!]+)?(?:спасибо(?: большое)?|большое спасибо|благодарю|ра[ҳх]мат(?:и калон| калон)?|ташаккур(?:и зиёд)?)(?:[\s,.!…]*(?:🙏|👍|😊|🙂))?$/u.test(text)
      || /^(?:👍|🙏|👌)[\uFE0F]?$/u.test(text)) return "👍";
  // Audio recognition can return Tajik/Persian gratitude in the Persian script.
  const persian = text.replace(/[يى]/gu, "ی").replace(/ك/gu, "ک");
  if (/^(?:(?:خیلی\s+)?(?:ممنونم?|مرسی|تشکر)(?:[\s,،.!…]+|$)){1,3}$/u.test(persian)) return "👍";
  if (/^(?:😂|😄|😁|🤣|(?:ха|ҳа)(?:[\s-]+(?:ха|ҳа)){1,3})$/u.test(text)) return "😁";
  return null;
}
