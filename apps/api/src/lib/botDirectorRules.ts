import { createHash } from "node:crypto";
import { prisma } from "../db.js";
import {
  OPERATOR_PHRASE_KEYS,
  OPERATOR_PHRASES,
  renderOperatorStep,
  type OperatorLanguage,
  type OperatorStepOut,
  type PhraseKey,
  type PhraseVarValue,
} from "../ai/operator/index.js";
import { promisesAgentContact } from "../ai/callbackPromiseGuard.js";
import { informalAddress } from "../ai/customerAgentHumanText.js";
import { AGENCY_FACTS } from "../ai/agencyFacts.js";
import { PUBLIC_AGENCY_CONTACT } from "./publicAgencyContact.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { logSystemError } from "./systemError.js";

/**
 * ПОПРАВКИ ДИРЕКТОРА К СЛОВАМ БОТА — ОДНА ДВЕРЬ (28.11.2026, docs/bot-director-control.md).
 *
 * Директор (или администратор) через Шабнам или Настройки заменяет текст ОДНОГО шага оператора приёма заявок
 * (ai/operator/phrases.ts) своим, на русском и таджикском, или велит промолчать вместо вежливой мелочи. Какой шаг сказать,
 * по-прежнему решает код (ai/operator/decide.ts): поправка меняет только слова. В промт модели ничего не подмешивается.
 *
 * Здесь всё, что о поправке знает сервер: проверка текста (`checkDirectorRuleText` — её зовут предпросмотр, включение,
 * REST и чтение из базы), применение к ходу (`applyDirectorRules`), контрольные примеры и узнавание шага по тексту
 * бота для разбора «здесь ответили неправильно». Запись в таблицу — `lib/botDirectorRuleStore.ts`.
 */

export const DIRECTOR_RULE_MODES = ["replace", "silence"] as const;
export type DirectorRuleMode = (typeof DIRECTOR_RULE_MODES)[number];

export interface ActiveDirectorRule {
  id: string;
  number: number;
  stepKey: PhraseKey;
  mode: DirectorRuleMode;
  textRu: string | null;
  textTg: string | null;
}

/** Шаг, у которого поправки нет и не будет: служебная строка проверяющего. */
const NOT_EDITABLE: ReadonlySet<string> = new Set(["reviewer_reset"]);

/**
 * Тишина вместо шага — только у вежливых мелочей: без них разговор не теряет ни заявки, ни ответа на вопрос.
 * Вопрос о роли, просьба номера, строки заявки и ответы о фактах молчать не могут.
 */
export const DIRECTOR_SILENCE_ALLOWED: ReadonlySet<PhraseKey> = new Set<PhraseKey>([
  "photo_ack", "media_received", "reaction_thanks", "reaction_invite", "welcome", "got_it", "buyer_free",
]);

/** Подписи шагов простыми словами — для директора в Шабнам и на экране. Новый ключ без подписи не соберётся (Record). */
export const DIRECTOR_STEP_LABELS: Readonly<Record<PhraseKey, string>> = {
  greet: "приветствие",
  greet_assalom: "ответ на «ассалому алайкум»",
  ask_role: "вопрос «купить или продать?»",
  ask_role_brand: "первый вопрос «купить или продать?» от имени отдельного бренда",
  buyer_free: "«для покупателя бесплатно»",
  identity: "«это агентство недвижимости»",
  bot_identity: "ответ на вопрос «ты бот?»",
  seller_intro: "первая фраза продавцу (помощь в продаже и комиссия)",
  seller_commission: "комиссия для продавца",
  lead_and_details_seller: "заявка продавца принята, просьба рассказать о квартире",
  lead_and_details_buyer: "заявка покупателя принята, просьба рассказать, что ищет",
  lead_and_details_missing: "заявка принята, просьба дописать недостающее",
  office_phone: "номер офиса, если клиент не дал свой",
  property_price: "номер объекта и цена",
  property_no_price: "номер объекта без цены",
  property_sold: "объект уже продан",
  bargain: "вопрос о торге от покупателя",
  lead_known_phone: "заявка принята, агент позвонит на этот WhatsApp",
  lead_callback: "заявка принята с удобным временем звонка",
  lead_text_only: "заявка принята, агент напишет",
  ask_phone: "просьба номера у покупателя",
  phone_received: "номер получен, агент позвонит",
  out_of_area_accepted: "заявка вне Душанбе принята",
  callback_noted: "удобное время звонка записано",
  text_only_noted: "«агент напишет, а не позвонит»",
  note_added: "дописал в заявку",
  welcome: "ответ на «спасибо»",
  where_work: "где мы работаем",
  rent_refusal: "аренды нет",
  photo_ack: "спасибо за фото или видео",
  voice_failed: "голосовое не открылось",
  foreign_post: "это не наше объявление",
  jobs_list: "список вакансий",
  job_open: "вакансия открыта",
  job_closed: "вакансия закрыта",
  jobs_none: "вакансий нет",
  job_contact: "телефон по вакансиям",
  no_call_ack: "клиент просит не звонить",
  rude_calm: "ответ на грубость",
  off_topic: "не по теме: чем мы занимаемся",
  complaint_ack: "ответ на жалобу",
  bargain_seller: "вопрос об условиях от продавца",
  no_agent_noted: "записали, сотрудник увидит",
  question_noted: "вопрос передан агенту",
  lead_status: "напомнил агенту о клиенте",
  lead_reminder: "заявка уже у агента",
  work_hours: "часы работы",
  media_received: "файл получен",
  property_place: "где находится объект",
  property_place_price: "где объект и цена",
  place_by_agent: "точное место скажет агент",
  details_by_agent: "подробности скажет агент",
  offer_call: "предложение звонка агента",
  got_it: "«понял, спасибо»",
  ask_phone_seller: "просьба номера у продавца",
  role_details_buyer: "первый ответ покупателю: район, комнаты, бюджет",
  role_details_seller: "первый ответ продавцу: что продаёте и где",
  role_details_missing: "просьба дописать подробности",
  phone_where: "просьба написать номер",
  topic_by_agent: "ипотека, документы и похожее: расскажет агент",
  reaction_thanks: "спасибо за реакцию",
  reaction_invite: "приглашение после реакции",
  greet_continue: "ответ на повторное приветствие",
  no_installment: "ипотеки и рассрочки нет",
  stock_yes: "в Душанбе варианты есть",
  next_step: "«делать ничего не нужно»",
  services_intro: "чем мы занимаемся",
  photo_by_agent: "фото и видео пришлёт агент",
  callback_time_noted: "удобное время записано словами клиента",
  lead_callback_time: "заявка принята со временем клиента",
  property_details: "факты объекта из карточки",
  property_details_price: "факты объекта и цена",
  property_details_other: "факты объекта, другие подберёт агент",
  reviewer_reset: "служебная строка проверки",
};

export function isDirectorRuleStepKey(key: string): key is PhraseKey {
  return (OPERATOR_PHRASE_KEYS as readonly string[]).includes(key);
}

// ─────────────────────────────── проверка текста ───────────────────────────────

const PLACEHOLDER = /\{(\w+)\}/gu;
const placeholdersOf = (text: string): Set<string> => new Set([...text.matchAll(PLACEHOLDER)].map(match => match[1]!));
const NOT_LETTER_BEFORE = "(?<![\\p{L}\\p{N}])";
const NOT_LETTER_AFTER = "(?![\\p{L}\\p{N}])";
/** «Ты» по-русски: обращение к клиенту строго на «вы» (правило владельца). `\b` по кириллице молчит, поэтому границы буквами. */
const INFORMAL_RU = new RegExp(`${NOT_LETTER_BEFORE}(ты|тебя|тебе|тобой|тобою|твой|твоя|твоё|твое|твои|твою|твоего|твоей|твоему|твоим|твоими|твоих|твоём|твоем)${NOT_LETTER_AFTER}`, "iu");

/**
 * ПОВЕЛИТЕЛЬНОЕ «ТЫ» ОБЩИМ ПРАВИЛОМ (ревью #525, п.3: «Отправь», «Напиши» проходили). Список слов модели
 * (`informalAddress`, ai/customerAgentHumanText.ts — одна дверь для всех текстов бота) ловит знакомые глаголы; здесь —
 * форма, которой у вежливого текста не бывает: слово в начале предложения или части (после запятой, «пожалуйста», «не»,
 * «и»…), кончающееся как повелительное ед. числа (согласная + «и»/«ь», «-ай/-яй/-уй», возвратное «-ись/-йся/-ься»).
 * Вежливая форма кончается на «-те» и сюда не попадает никогда. Ниже — слова той же формы, которые глаголами не бывают.
 */
const RU_IMPERATIVE_SHAPE = /^[а-яё]{2,}(?:[бвдзмнпрстфжшчщ]и|[бвдзмнпртф]ь|[ая]й|уй|ись|йся|ься)$/u;
const RU_CLAUSE_LEADERS: ReadonlySet<string> = new Set(["пожалуйста", "не", "и", "или", "а", "но", "тогда", "просто", "лучше", "сначала",
  "сейчас", "только", "обязательно", "потом", "вот", "так", "ещё", "еще", "уже", "срочно", "быстро", "скорее"]);
const RU_NOT_IMPERATIVE: ReadonlySet<string> = new Set(["если", "или", "при", "почти", "ваши", "наши", "мои", "свои", "эти", "они", "сами", "ведь",
  "день", "связь", "площадь", "мебель", "дверь", "цель", "часть", "жизнь", "очередь", "теперь", "опять", "пусть", "чуть", "суть", "путь",
  "здесь", "весь", "сеть", "сети", "дети", "гости", "вещи", "ключи", "дачи", "рубль", "случай", "запись", "подпись", "надпись",
  "пять", "шесть", "семь", "восемь", "девять", "десять", "тысячи", "люди", "впереди", "такси", "продажи", "этажи", "встречи", "задачи",
  "сентябрь", "октябрь", "ноябрь", "декабрь", "январь", "июнь", "мать", "кровать", "осень", "тень", "календарь"]);
/**
 * Абстрактные существительные, числительные, «-ами/-ями», неопределённая форма («купить или продать», «найти», «нести»);
 * прошедшее «-лись»; «-ли/-ль/-сь» в форму не входят вовсе («Получили», «Мебель», «Получилось»). «Ответь», «прости»,
 * «поделись» ловит общий список слов бота.
 */
const RU_NOT_IMPERATIVE_TAIL = /(?:ость|ости|есть|ести|дцать|пись|ами|ями|[аеёиоуыэюя]ть|йти|дти|зти|сти|лись)$/u;

/** Первое слово русского текста в форме повелительного «ты», или null. */
export function informalImperativeRu(text: string): string | null {
  const tokens = text.normalize("NFKC").toLowerCase().match(/\p{L}+|[.!?…,;:—–-]/gu) ?? [];
  let clauseStart = true;
  for (const token of tokens) {
    if (!/\p{L}/u.test(token)) { clauseStart = true; continue; }
    if (clauseStart && RU_IMPERATIVE_SHAPE.test(token) && !RU_NOT_IMPERATIVE.has(token) && !RU_NOT_IMPERATIVE_TAIL.test(token)) return token;
    clauseStart = RU_CLAUSE_LEADERS.has(token);
  }
  return null;
}

/** «Ты» в тексте поправки: общий список слов бота плюс форма повелительного (только русский — у таджикского свой список). */
function informalWord(text: string, language: OperatorLanguage): string | null {
  if (language === "ru") return INFORMAL_RU.exec(text)?.[1]?.toLowerCase() ?? informalAddress(text, "ru") ?? informalImperativeRu(text);
  return INFORMAL_TG.exec(text)?.[1]?.toLowerCase() ?? informalAddress(text, "tg");
}

/**
 * ЦИФРЫ, ССЫЛКИ И @НИКИ, НАБРАННЫЕ РУКАМИ (ревью #525, п.3). Номер, цену, время бот подставляет сам ({phone}, {price}…);
 * свой телефон, ссылка или ник в поправке ушли бы клиентам мимо проверенных контактов. Разрешено только то, что уже есть
 * во вшитой фразе этого шага.
 */
const DIGIT_RUN = /\p{N}[\p{N}\s().+/-]*/gu;
const LINK = /(?:https?:\/\/|www\.)[^\s]+|(?<![\p{L}\p{N}])(?:t|wa)\.me\/[^\s]*|(?<![\p{L}\p{N}@])@[a-z0-9_.]{2,}|(?<![\p{L}\p{N}])[a-z0-9-]+\.(?:tj|com|ru|me|org|net|io|uz|info|app|link|ly|gl|be|site|online|pro)(?![a-z])/giu;
const digitsOf = (text: string): string[] => [...text.replace(PLACEHOLDER, " ").matchAll(DIGIT_RUN)]
  .map(match => match[0].replace(/\D/gu, "")).filter(Boolean);
const linksOf = (text: string): string[] => [...text.replace(PLACEHOLDER, " ").matchAll(LINK)].map(match => match[0].toLowerCase());
function handTyped(key: PhraseKey, text: string): { digits: string[]; links: string[] } {
  const source = [...OPERATOR_PHRASES[key].ru, ...OPERATOR_PHRASES[key].tg];
  const knownDigits = new Set(source.flatMap(digitsOf)), knownLinks = new Set(source.flatMap(linksOf));
  return { digits: digitsOf(text).filter(run => !knownDigits.has(run)), links: linksOf(text).filter(link => !knownLinks.has(link)) };
}
/** «Ту» по-таджикски: только «шумо». */
const INFORMAL_TG = new RegExp(`${NOT_LETTER_BEFORE}(ту|туро|аз\\s+ту|ба\\s+ту|бо\\s+ту|барои\\s+ту)${NOT_LETTER_AFTER}`, "iu");
/** Начало-согласие: последняя дверь режима его вырезает, а после «Скидку сделаете?» оно звучит как «да». */
const AGREE_START = /^(хорошо|ладно|да|конечно|окей|ок|хуб|майлаш|ҳа|бале|хоп)(?=[\s,.!]|$)/iu;
const TAJIK_LETTERS = /[ӣӯқғҳҷ]/iu;
const MAX_LENGTH = 300;
const MAX_SENTENCES = 2;

function normalizeText(text: string | null | undefined): string {
  return (text ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();
}

function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?…])\s+/u).map(part => part.trim()).filter(Boolean);
}

/** Обещает ли текст связь агента (та же функция, по которой сторож лидов ловит потерянные заявки). */
function promises(text: string): boolean {
  return sentencesOf(text).some(sentence => promisesAgentContact(sentence));
}

function checkOneLanguage(key: PhraseKey, language: OperatorLanguage, text: string): string[] {
  const problems: string[] = [];
  const name = language === "ru" ? "Русский текст" : "Таджикский текст";
  if (!text) return [`${name} пустой.`];
  if (text.length > MAX_LENGTH) problems.push(`${name} длиннее ${MAX_LENGTH} знаков: бот отвечает коротко.`);
  if (sentencesOf(text).length > MAX_SENTENCES) problems.push(`${name}: больше двух предложений, бот отвечает коротко.`);
  if (/[—–]|\s-\s/u.test(text)) problems.push(`${name}: длинное тире выдаёт бота, замените запятой или точкой.`);
  if (/\p{Extended_Pictographic}/u.test(text)) problems.push(`${name}: смайлики в ответах клиентам запрещены.`);
  if (/р[уӯ]дак[иӣ]/iu.test(text)) problems.push(`${name}: про Рудаки не говорим, только «Душанбе».`);
  const informal = informalWord(text, language);
  if (informal && language === "ru") problems.push(`Русский текст: к клиенту только на «вы» (здесь «${informal}»).`);
  if (informal && language === "tg") problems.push(`Таджикский текст: к клиенту только на «шумо» (здесь «${informal}»).`);
  const typed = handTyped(key, text);
  if (typed.digits.length) problems.push(`${name}: цифры руками не пишем (${typed.digits.slice(0, 3).join(", ")}): номер, цену и время бот подставляет сам.`);
  if (typed.links.length) problems.push(`${name}: ссылки, сайты и @ники руками не пишем (${typed.links.slice(0, 3).join(", ")}): бот даёт клиентам только проверенные контакты.`);
  if (AGREE_START.test(text)) problems.push(`${name}: не начинайте с «хорошо / да / хуб», это звучит как согласие на любую просьбу.`);
  if (language === "ru" && TAJIK_LETTERS.test(text)) problems.push("В русском тексте таджикские буквы: проверьте, не перепутаны ли языки.");

  const variants = OPERATOR_PHRASES[key][language];
  const hasQuestion = variants.some(variant => /[?？]/u.test(variant));
  if (hasQuestion && !/[?？]/u.test(text)) problems.push(`${name}: здесь бот задаёт вопрос, знак «?» нужен.`);
  if (!hasQuestion && /[?？]/u.test(text)) problems.push(`${name}: в этом шаге вопроса нет, «?» нельзя (бот считает свои вопросы по этому знаку).`);

  const sets = variants.map(placeholdersOf);
  const allowed = new Set(sets.flatMap(set => [...set]));
  const required = [...allowed].filter(name => sets.every(set => set.has(name)));
  const used = placeholdersOf(text);
  for (const need of required) {
    if (!used.has(need)) problems.push(`${name}: нужна подстановка {${need}} (${PLACEHOLDER_WORDS[need] ?? "значение из базы"}), цифры руками не пишем.`);
  }
  for (const own of used) {
    if (!allowed.has(own)) problems.push(`${name}: подстановки {${own}} у этого шага нет.`);
  }
  if (/[{}]/u.test(text.replace(PLACEHOLDER, ""))) problems.push(`${name}: лишние фигурные скобки.`);

  const promiseAll = variants.every(promises), promiseNone = !variants.some(promises);
  if (promiseAll && !promises(text)) problems.push(`${name}: в этом шаге бот обещает, что агент свяжется; без этих слов сторож заявок перестанет его видеть.`);
  if (promiseNone && promises(text)) problems.push(`${name}: в этом шаге обещать звонок или связь агента нельзя, заявки здесь ещё нет.`);
  return problems;
}

/** Что значит подстановка — для понятного отказа директору. */
const PLACEHOLDER_WORDS: Readonly<Record<string, string>> = {
  brand: "имя компании", percent: "процент комиссии", missing: "чего не хватает", phone: "номер телефона",
  id: "номер объекта", price: "цена объекта", where: "куда агент напишет", list: "список вакансий",
  position: "должность", from: "начало рабочего дня", to: "конец рабочего дня", place: "район объекта",
  wish: "удобное клиенту время", facts: "факты объекта из карточки",
};

export type DirectorRuleTextCheck =
  | { ok: true; stepKey: PhraseKey; mode: DirectorRuleMode; textRu: string | null; textTg: string | null }
  | { ok: false; problems: string[] };

/** ЕДИНСТВЕННАЯ проверка текста поправки. Её зовут предпросмотр, включение, REST и чтение из базы перед применением. */
export function checkDirectorRuleText(input: { stepKey: string; mode: string; textRu?: string | null; textTg?: string | null }): DirectorRuleTextCheck {
  if (!isDirectorRuleStepKey(input.stepKey)) return { ok: false, problems: [`Шага «${input.stepKey}» у бота нет.`] };
  const key = input.stepKey;
  if (NOT_EDITABLE.has(key)) return { ok: false, problems: ["Эту служебную строку поправкой не меняют."] };
  if (input.mode === "silence") {
    if (!DIRECTOR_SILENCE_ALLOWED.has(key)) {
      return { ok: false, problems: [`Промолчать можно только вместо вежливых мелочей (${[...DIRECTOR_SILENCE_ALLOWED].map(k => `«${DIRECTOR_STEP_LABELS[k]}»`).join(", ")}). «${DIRECTOR_STEP_LABELS[key]}» нужен разговору.`] };
    }
    return { ok: true, stepKey: key, mode: "silence", textRu: null, textTg: null };
  }
  if (input.mode !== "replace") return { ok: false, problems: ["Поправка бывает только «свой текст» или «промолчать»."] };
  const textRu = normalizeText(input.textRu), textTg = normalizeText(input.textTg);
  const problems = [...checkOneLanguage(key, "ru", textRu), ...checkOneLanguage(key, "tg", textTg)];
  if (textRu && textTg && textRu.toLowerCase() === textTg.toLowerCase()) problems.push("Таджикский текст совпадает с русским: нужен перевод.");
  return problems.length ? { ok: false, problems } : { ok: true, stepKey: key, mode: "replace", textRu, textTg };
}

// ─────────────────────────────── отрисовка ───────────────────────────────

/**
 * Слова деталей и мест — КОПИЯ значений из ai/operator/phrases.ts (там они не вывозятся, а файл — зона другой правки).
 * Расхождение ловит tests/bot-director-rules.test.ts: каждый шаг, отрисованный здесь своим же шаблоном, обязан совпасть
 * с renderOperatorStep побайтно. Когда phrases.ts начнёт вывозить подстановку, эту копию убрать.
 */
const DETAIL_WORDS: Readonly<Record<OperatorLanguage, Readonly<Record<string, string>>>> = {
  ru: { rooms: "сколько комнат", district: "район", budget: "бюджет", area: "площадь", floor: "этаж", renovation: "ремонт",
    price: "цену", units: "сколько объектов" },
  tg: { rooms: "чанд ҳуҷра", district: "кадом ноҳия", budget: "то чанд пул", area: "чанд квадрат", floor: "ошёна", renovation: "таъмир",
    price: "нарх", units: "чанд объект" },
};
const WHERE: Readonly<Record<OperatorLanguage, { whatsapp: string; here: string }>> = {
  ru: { whatsapp: "в WhatsApp", here: "здесь" }, tg: { whatsapp: "дар WhatsApp", here: "ҳамин ҷо" },
};
const cleanValue = (value: string): string => value.replace(/\s*[—–]\s*/gu, ", ").replace(/\s+/gu, " ").trim();
function joinList(items: readonly string[], language: OperatorLanguage): string {
  const clean = items.map(item => item.trim()).filter(Boolean);
  if (clean.length <= 1) return clean[0] ?? "";
  return `${clean.slice(0, -1).join(", ")} ${language === "tg" ? "ва" : "и"} ${clean.at(-1)}`;
}
function localizeTime(text: string, language: OperatorLanguage): string {
  if (language === "tg") {
    return text.replace(/^с\s+(\S+)\s+до\s+(\S+)$/u, "аз $1 то $2").replace(/^после\s+(\S+)$/u, "баъд аз $1").replace(/^до\s+(\S+)$/u, "то $1");
  }
  return text.replace(/^аз\s+(\S+)\s+то\s+(\S+)$/u, "с $1 до $2").replace(/^баъд аз\s+(\S+)$/u, "после $1").replace(/^то\s+(\S+)$/u, "до $1");
}
function renderValue(name: string, value: PhraseVarValue, language: OperatorLanguage): string {
  if (name === "missing" && Array.isArray(value)) {
    return joinList((value as readonly string[]).map(field => DETAIL_WORDS[language][field] ?? field), language);
  }
  if (name === "time") return localizeTime(cleanValue(String(value)), language);
  if (name === "where") return value === "WHATSAPP" ? WHERE[language].whatsapp : WHERE[language].here;
  if (Array.isArray(value)) return joinList((value as readonly string[]).map(cleanValue), language);
  return cleanValue(String(value));
}

/** Шаблон с подстановками этого шага. Нет переменной — null (вызывающий возьмёт обычную фразу), а не «{price}» клиенту. */
export function renderDirectorTemplate(template: string, step: OperatorStepOut, language: OperatorLanguage): string | null {
  let missing = false;
  const text = template.replace(PLACEHOLDER, (_, name: string) => {
    const value = step.vars[name];
    if (value === undefined) { missing = true; return ""; }
    return renderValue(name, value, language);
  });
  return missing ? null : text;
}

const ruleTextFor = (rule: ActiveDirectorRule, language: OperatorLanguage): string | null => (language === "tg" ? rule.textTg : rule.textRu);

/**
 * Текст одного шага с поправкой. `undefined` — шаг молчит по поправке; строка — что сказать.
 * Поправку, которую нельзя отрисовать в этом ходе (нет подстановки), заменяет обычная фраза: клиент не остаётся без ответа.
 */
export function renderStepWithRules(step: OperatorStepOut, language: OperatorLanguage, rules: ReadonlyMap<string, ActiveDirectorRule>,
  onFallback?: (rule: ActiveDirectorRule) => void): string | undefined {
  const rule = rules.get(step.key);
  if (!rule) return renderOperatorStep(step, language);
  if (rule.mode === "silence") return undefined;
  const template = ruleTextFor(rule, language);
  const text = template ? renderDirectorTemplate(template, step, language) : null;
  if (text) return text;
  onFallback?.(rule);
  return renderOperatorStep(step, language);
}

/** Ответ целиком с поправками — для щита повтора (варианты фраз) и контрольных примеров. */
export function renderReplyWithRules(steps: readonly OperatorStepOut[], language: OperatorLanguage, rules: readonly ActiveDirectorRule[]): string {
  const map = rulesByKey(rules);
  return steps.map(step => renderStepWithRules(step, language, map)).filter((line): line is string => !!line).join(" ").trim();
}

export function rulesByKey(rules: readonly ActiveDirectorRule[]): Map<string, ActiveDirectorRule> {
  return new Map(rules.map(rule => [rule.stepKey, rule]));
}

const sameLine = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
/** Повтор своей строки за два последних ответа не повторяем — как у оператора (ai/operator/index.ts::withoutOwnRepeats). */
const REPEAT_WINDOW = 2;
/** Эти шаги не прячутся как повтор: вопрос о роли считает decide.ts, приветствие — само по себе, факт звучит, когда спросили. */
const NEVER_REPEAT_DROPPED: ReadonlySet<string> = new Set(["ask_role", "ask_role_brand", "greet", "greet_assalom",
  "property_price", "property_no_price", "property_sold", "property_place", "property_place_price", "property_details",
  "property_details_price", "property_details_other", "callback_time_noted"]);

export interface DirectorRuleOutcome {
  /** Ответ клиенту после поправок; null — молчим. */
  text: string | null;
  parts: string[];
  /** Номера поправок, которые сработали в этом ходе. */
  applied: number[];
  /** Ответ правда изменился (иначе вызывающий оставляет свой текст побайтно). */
  changed: boolean;
  /**
   * Сказать было нечего, потому что всё значимое уже звучало (не по поправке «промолчать»): вызывающий зовёт человека тем же
   * сигналом, что оператор (`call_staff: repeat_question`), — тишина без сигнала не остаётся (ревью #525, п.1).
   */
  staffSignal?: "repeat_question";
}

/**
 * ПРИМЕНИТЬ ПОПРАВКИ К ХОДУ ОПЕРАТОРА. Ни один шаг хода не задет — ответ прежний побайтно (и «своими словами» тоже).
 * Задет — ответ собирается из шагов заново: шаг с поправкой её текстом (или тишиной), остальные обычной фразой.
 *
 * Повтор (ревью #525, п.1) — как у оператора (ai/operator/index.ts::withoutOwnRepeats): строка поправки, звучавшая в двух
 * последних ответах, заменяется другим вариантом — вшитой фразой шага (сначала той, что выбрал оператор, затем остальными);
 * звучали все — шаг выпадает; выпало всё значимое — тишина и `staffSignal`. Ход с заявкой (`accept_lead`) не глушится никогда:
 * клиент должен узнать, что заявка принята.
 */
export function applyDirectorRules(operator: { text: string | null; parts: readonly string[]; steps: readonly OperatorStepOut[]; language: OperatorLanguage;
  actions?: readonly { type: string }[] },
  rules: readonly ActiveDirectorRule[], recentBotTexts: readonly string[] = [],
  onFallback?: (rule: ActiveDirectorRule) => void): DirectorRuleOutcome {
  const unchanged: DirectorRuleOutcome = { text: operator.text, parts: [...operator.parts], applied: [], changed: false };
  if (!operator.text || !rules.length) return unchanged;
  const map = rulesByKey(rules);
  if (!operator.steps.some(step => map.has(step.key))) return unchanged;
  const leadTurn = (operator.actions ?? []).some(action => action.type === "accept_lead");
  const lastBot = recentBotTexts.slice(-REPEAT_WINDOW);
  const seen = new Set(lastBot.flatMap(text => [sameLine(text), ...sentencesOf(text).map(sameLine)]).filter(Boolean));
  const wasSaid = (line: string) => seen.has(sameLine(line)) || sentencesOf(line).some(sentence => seen.has(sameLine(sentence)));
  const parts: string[] = [];
  const applied: number[] = [];
  let meaningful = 0, droppedAsRepeat = 0;
  for (const step of operator.steps) {
    const rule = map.get(step.key);
    let line = renderStepWithRules(step, operator.language, map, onFallback);
    if (rule) applied.push(rule.number);
    if (line === undefined) continue;
    if (rule && !leadTurn && !NEVER_REPEAT_DROPPED.has(step.key) && wasSaid(line)) {
      const variants = OPERATOR_PHRASES[step.key][operator.language].length;
      line = Array.from({ length: variants }, (_, i) => renderOperatorStep({ ...step, variant: step.variant + i }, operator.language))
        .find(candidate => !wasSaid(candidate));
      if (line === undefined) { droppedAsRepeat++; continue; }
    }
    parts.push(line);
    if (step.key !== "greet" && step.key !== "greet_assalom") meaningful++;
  }
  const text = meaningful ? parts.join(" ").trim() || null : null;
  return { text, parts: text ? parts : [], applied: [...new Set(applied)], changed: text !== operator.text,
    ...(!text && droppedAsRepeat ? { staffSignal: "repeat_question" as const } : {}) };
}

// ─────────────────────────────── чтение из базы ───────────────────────────────

const CACHE_MS = 20_000;
let cache: { at: number; rules: ActiveDirectorRule[] } | null = null;

/** Сбросить кэш правил в ЭТОМ процессе (после включения/выключения); в соседнем процессе — сам через 20 секунд. */
export function invalidateDirectorRulesCache(): void {
  cache = null;
  spokenCache = null;
}

/** Сколько дней строка выключенной или заменённой поправки ещё может лежать в памяти разговора как «сказанная сервером». */
const SPOKEN_MEMORY_DAYS = 30;

/** Поправка, чьи слова бот говорил или говорит: действующая или выключенная/заменённая за 30 дней. */
export interface SpokenDirectorRule {
  number: number;
  /** Ключ шага как в базе: шаг мог исчезнуть из кода (разбор такие пропускает, память бота — нет). */
  stepKey: string;
  status: string;
  textRu: string | null;
  textTg: string | null;
}
let spokenCache: { at: number; rules: SpokenDirectorRule[] } | null = null;

/**
 * ПОПРАВКИ, ЧЬИ СЛОВА ЕСТЬ В ПЕРЕПИСКАХ — одна выборка на два потребителя: память бота (`loadDirectorRuleSpokenTexts`,
 * ревью #525, п.2) и разбор переписки для директора (`explain_bot_conversation`, п.9). Действующие и выключенные/заменённые
 * за 30 дней — сказанное до выключения остаётся в переписке; рубильник и проверку текста не смотрим по той же причине
 * (поправка, переставшая проходить проверку после обновления фраз, своё уже сказала). Действующие первыми: при одинаковом
 * тексте разбор называет ту, что действует. Сбой — пусто и одна запись в журнал.
 */
export async function loadSpokenDirectorRules(now: number = Date.now()): Promise<SpokenDirectorRule[]> {
  if (spokenCache && now - spokenCache.at < CACHE_MS) return spokenCache.rules;
  let rules: SpokenDirectorRule[] = [];
  try {
    const rows = await prisma.botDirectorRule.findMany({
      where: { mode: "replace", OR: [{ status: "ACTIVE" }, { disabledAt: { gte: new Date(now - SPOKEN_MEMORY_DAYS * 24 * 60 * 60_000) } }] },
      orderBy: { number: "desc" }, take: 200, select: { number: true, stepKey: true, status: true, textRu: true, textTg: true } });
    rules = rows
      .map(row => ({ ...row, textRu: normalizeText(row.textRu) || null, textTg: normalizeText(row.textTg) || null }))
      .sort((a, b) => (a.status === "ACTIVE" ? 0 : 1) - (b.status === "ACTIVE" ? 0 : 1) || b.number - a.number);
  } catch (error) {
    rules = [];
    void logSystemError("ai", `Тексты поправок директора для памяти бота не прочитаны: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
      { dedupKey: "director-rules-spoken-load" });
  }
  spokenCache = { at: now, rules };
  return rules;
}

/**
 * ТЕКСТЫ ПОПРАВОК, КОТОРЫЕ БОТ ГОВОРИЛ ИЛИ ГОВОРИТ (ревью #525, п.2). Память ядра пропускает строку бота, только если
 * сервер мог сказать её сам (ai/operator/phrases.ts::operatorServerLine); без этих текстов строка поправки выпадала из
 * памяти, и голый ответ клиента («3», «Сино», «да») читался без вопроса бота.
 */
export async function loadDirectorRuleSpokenTexts(now: number = Date.now()): Promise<string[]> {
  const rules = await loadSpokenDirectorRules(now);
  return [...new Set(rules.flatMap(rule => [rule.textRu ?? "", rule.textTg ?? ""]).filter(Boolean))];
}

/**
 * Действующие поправки. Рубильник выключен — пусто. Строка, не прошедшая проверку текста (испорчена руками в базе, шаг
 * исчез из кода), не применяется: одна запись в журнал ошибок на поправку. Сбой базы — пусто и запись в журнал: бот
 * говорит вшитыми фразами, а не молчит.
 */
export async function loadActiveDirectorRules(now: number = Date.now()): Promise<ActiveDirectorRule[]> {
  if (cache && now - cache.at < CACHE_MS) return cache.rules;
  let rules: ActiveDirectorRule[] = [];
  try {
    if (await automationSwitchOn("botDirectorRulesEnabled")) {
      const rows = await prisma.botDirectorRule.findMany({ where: { status: "ACTIVE" }, orderBy: { number: "asc" }, take: 200,
        select: { id: true, number: true, stepKey: true, mode: true, textRu: true, textTg: true } });
      for (const row of rows) {
        const checked = checkDirectorRuleText(row);
        if (!checked.ok) {
          void logSystemError("ai", `[alarm] Поправка директора №${row.number} не применяется: ${checked.problems.join(" ")}`.slice(0, 500),
            { dedupKey: `director-rule-invalid:${row.id}` });
          continue;
        }
        rules.push({ id: row.id, number: row.number, stepKey: checked.stepKey, mode: checked.mode, textRu: checked.textRu, textTg: checked.textTg });
      }
    }
  } catch (error) {
    rules = [];
    void logSystemError("ai", `Поправки директора не прочитаны, бот говорит вшитыми фразами: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
      { dedupKey: "director-rules-load" });
  }
  cache = { at: now, rules };
  return rules;
}

/** Ход оператора с поправками — то, что зовут оба пути ответа. Никогда не бросает: сбой — прежний ответ. */
export async function applyDirectorRulesToTurn(operator: { text: string | null; parts: readonly string[]; steps: readonly OperatorStepOut[]; language: OperatorLanguage },
  recentBotTexts: readonly string[], conversationId?: string | null): Promise<DirectorRuleOutcome & { rules: ActiveDirectorRule[] }> {
  try {
    const rules = await loadActiveDirectorRules();
    const outcome = applyDirectorRules(operator, rules, recentBotTexts, rule => {
      void logSystemError("ai", `Поправка директора №${rule.number} («${DIRECTOR_STEP_LABELS[rule.stepKey]}») не подошла к ходу ` +
        `(нет подстановки), сказана обычная фраза. Переписка ${conversationId ?? "?"}.`, { dedupKey: `director-rule-fallback:${rule.id}` });
    });
    return { ...outcome, rules };
  } catch (error) {
    void logSystemError("ai", `Поправки директора не применены, ответ без них: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
      { dedupKey: "director-rules-apply" });
    return { text: operator.text, parts: [...operator.parts], applied: [], changed: false, rules: [] };
  }
}

// ─────────────────────────────── примеры и контрольные ───────────────────────────────

/** Значения для примеров. Компания, комиссия и телефон — настоящие; остальное помечено в предпросмотре как пример. */
export function sampleVars(language: OperatorLanguage): Record<string, PhraseVarValue> {
  return {
    brand: AGENCY_FACTS.name,
    percent: AGENCY_FACTS.commission.sellerPercent,
    phone: PUBLIC_AGENCY_CONTACT.phone,
    id: 217,
    price: language === "tg" ? "235 000 сомонӣ" : "235 000 сомони",
    place: "Сино",
    missing: ["rooms", "district"],
    where: "WHATSAPP",
    list: [language === "tg" ? "агенти фурӯш" : "агент по продажам"],
    position: language === "tg" ? "агенти фурӯш" : "агент по продажам",
    from: "09:30",
    to: "18:00",
    wish: language === "tg" ? "пагоҳ баъд аз нисфирӯзӣ" : "завтра после обеда",
    facts: language === "tg" ? "2 ҳуҷра, 55 м²" : "2 комнаты, 55 м²",
  };
}

export function sampleStep(key: PhraseKey, language: OperatorLanguage, variant = 0): OperatorStepOut {
  return { key, vars: sampleVars(language), variant };
}

export interface DirectorRuleControl {
  language: OperatorLanguage;
  /** «conversation» — ход из переписки, из-за которой поправка появилась; «sample» — пример. */
  source: "conversation" | "sample";
  steps: OperatorStepOut[];
  /** Ожидаемый ответ бота с поправкой. */
  expected: string;
}

/** Контрольные примеры поправки: по одному на язык и ход из переписки (если шаги узнаны). */
export function buildDirectorRuleControls(rule: Pick<ActiveDirectorRule, "stepKey" | "mode" | "textRu" | "textTg"> & { id?: string; number?: number },
  fromConversation?: { language: OperatorLanguage; steps: OperatorStepOut[] } | null): DirectorRuleControl[] {
  const full: ActiveDirectorRule = { id: rule.id ?? "preview", number: rule.number ?? 0, stepKey: rule.stepKey, mode: rule.mode,
    textRu: rule.textRu, textTg: rule.textTg };
  const controls: DirectorRuleControl[] = [];
  for (const language of ["ru", "tg"] as const) {
    const steps = [sampleStep(rule.stepKey, language)];
    controls.push({ language, source: "sample", steps, expected: renderReplyWithRules(steps, language, [full]) });
  }
  if (fromConversation?.steps.some(step => step.key === rule.stepKey)) {
    controls.push({ language: fromConversation.language, source: "conversation", steps: fromConversation.steps,
      expected: renderReplyWithRules(fromConversation.steps, fromConversation.language, [full]) });
  }
  return controls;
}

const controlSchemaOk = (value: unknown): value is DirectorRuleControl => {
  const c = value as DirectorRuleControl | null;
  return !!c && (c.language === "ru" || c.language === "tg") && Array.isArray(c.steps) && typeof c.expected === "string" &&
    c.steps.every(step => step && typeof step === "object" && isDirectorRuleStepKey(String(step.key)) && typeof step.variant === "number" &&
      !!step.vars && typeof step.vars === "object");
};

/** Пересобрать контрольные примеры текущим кодом: сходятся ли с тем, что видел директор при включении. */
export function checkDirectorRuleControls(rule: ActiveDirectorRule, controls: unknown): { total: number; ok: number; diverged: string[] } {
  const list = Array.isArray(controls) ? controls : [];
  const diverged: string[] = [];
  let ok = 0;
  for (const control of list) {
    if (!controlSchemaOk(control)) { diverged.push("пример испорчен"); continue; }
    let now: string;
    try { now = renderReplyWithRules(control.steps, control.language, [rule]); } catch { now = ""; }
    if (now === control.expected) ok++;
    else diverged.push(`${control.language === "tg" ? "таджикский" : "русский"}: было «${control.expected}», сейчас «${now}»`);
  }
  return { total: list.length, ok, diverged };
}

/**
 * ЗДОРОВА ЛИ ПОПРАВКА ПРИ ТЕКУЩЕМ КОДЕ (ревью #525, п.6). Вшитую фразу шага меняют в коде (ai/operator/phrases.ts), а
 * поправка лежит в базе:
 *  - «broken» — текст больше не проходит проверку (подстановки, «?», обещание звонка разошлись с новой фразой; шаг исчез):
 *    `loadActiveDirectorRules` её не применяет, бот говорит вшитой фразой;
 *  - «diverged» — действует, но контрольные примеры звучат не так, как директор видел при включении.
 * `signalKey` — отпечаток состояния: поправка + фразы шага в этой версии кода + суть поломки. Сигнал директору уходит один
 * раз на отпечаток (lib/botDirectorRuleHealth.ts); новая версия фраз или другая поломка — новый отпечаток.
 */
export interface DirectorRuleHealth {
  state: "ok" | "broken" | "diverged";
  /** Почему не действует (broken) или чем разошлись примеры (diverged); пусто, когда здорова. */
  problems: string[];
  signalKey: string | null;
}

export function directorRuleHealth(row: { id?: string; number?: number; stepKey: string; mode: string; textRu: string | null; textTg: string | null;
  controls?: unknown }): DirectorRuleHealth {
  const fingerprint = (state: string, problems: string[]) => createHash("sha256")
    .update(JSON.stringify([state, row.stepKey, isDirectorRuleStepKey(row.stepKey) ? OPERATOR_PHRASES[row.stepKey] : null, problems]))
    .digest("hex").slice(0, 32);
  const checked = checkDirectorRuleText(row);
  if (!checked.ok) return { state: "broken", problems: checked.problems, signalKey: fingerprint("broken", checked.problems) };
  if (row.controls === undefined) return { state: "ok", problems: [], signalKey: null };
  const controls = checkDirectorRuleControls({ id: row.id ?? "", number: row.number ?? 0, stepKey: checked.stepKey, mode: checked.mode,
    textRu: checked.textRu, textTg: checked.textTg }, row.controls);
  if (controls.diverged.length) return { state: "diverged", problems: controls.diverged, signalKey: fingerprint("diverged", controls.diverged) };
  return { state: "ok", problems: [], signalKey: null };
}

// ─────────────────────────────── узнать шаг по тексту бота ───────────────────────────────

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const SLOT = "[\\p{L}\\p{N} .,:%«»№$+()'²-]{1,160}";
let keyPatterns: Array<{ key: PhraseKey; language: OperatorLanguage; variant: number; re: RegExp }> | null = null;
const templateRe = (template: string) => new RegExp(`^${template.split(/\{\w+\}/u).map(escapeRe).join(SLOT)}$`, "iu");

function patterns(): Array<{ key: PhraseKey; language: OperatorLanguage; variant: number; re: RegExp }> {
  if (!keyPatterns) {
    keyPatterns = [];
    for (const key of OPERATOR_PHRASE_KEYS) {
      for (const language of ["ru", "tg"] as const) {
        OPERATOR_PHRASES[key][language].forEach((template, variant) => keyPatterns!.push({ key, language, variant, re: templateRe(template.trim()) }));
      }
    }
  }
  return keyPatterns;
}

export interface RecognizedLine {
  sentence: string;
  key: PhraseKey | null;
  language: OperatorLanguage | null;
  /** Номер варианта фразы (для поправки — 0). */
  variant: number;
  /** Строка сказана поправкой директора №… */
  ruleNumber?: number;
}

/**
 * Какие шаги оператора стоят за текстом бота. Предложение за предложением: фраза оператора (с подстановками) или текст
 * поправки. Неузнанное предложение — не фраза приёма заявок (другой путь ответа, «своими словами», сотрудник).
 */
export function recognizeBotLine(text: string, rules: ReadonlyArray<Pick<ActiveDirectorRule, "number" | "stepKey" | "textRu" | "textTg">> = []):
  { lines: RecognizedLine[]; covered: boolean } {
  const lines: RecognizedLine[] = [];
  const ruleRes = rules.flatMap(rule => (["ru", "tg"] as const).flatMap(language => {
    const template = language === "tg" ? rule.textTg : rule.textRu;
    return template ? sentencesOf(template).map(part => ({ rule, language, re: templateRe(part) })) : [];
  }));
  for (const sentence of sentencesOf(text.normalize("NFC").replace(/\s+/gu, " ").trim())) {
    const byRule = ruleRes.find(entry => entry.re.test(sentence));
    if (byRule) { lines.push({ sentence, key: byRule.rule.stepKey as PhraseKey, language: byRule.language, variant: 0, ruleNumber: byRule.rule.number }); continue; }
    const hit = patterns().find(entry => entry.re.test(sentence));
    lines.push({ sentence, key: hit?.key ?? null, language: hit?.language ?? null, variant: hit?.variant ?? 0 });
  }
  return { lines, covered: lines.length > 0 && lines.every(line => line.key !== null) };
}

/**
 * Ход бота по его тексту — для контрольного примера из настоящей переписки. Только когда каждое предложение узнано как
 * фраза оператора БЕЗ подстановок (значения подстановок по тексту не восстановить честно) и язык один.
 */
export function stepsFromBotText(text: string): { language: OperatorLanguage; steps: OperatorStepOut[] } | null {
  const { lines, covered } = recognizeBotLine(text);
  if (!covered) return null;
  const languages = new Set(lines.map(line => line.language));
  if (languages.size !== 1) return null;
  const language = lines[0]!.language!;
  const steps: OperatorStepOut[] = [];
  for (const line of lines) {
    const key = line.key!;
    if (OPERATOR_PHRASES[key][language].some(template => placeholdersOf(template).size > 0)) return null;
    steps.push({ key, vars: {}, variant: line.variant });
  }
  return { language, steps };
}

/** Текущий текст шага (первый вариант) — «было» в предпросмотре. */
export function defaultStepText(key: PhraseKey, language: OperatorLanguage): string {
  return renderOperatorStep(sampleStep(key, language), language);
}
