/**
 * НОМЕР ТЕЛЕФОНА В ЛЮБОМ ТЕКСТЕ — ОДНО МЕСТО НА ВСЮ CRM (переделка 30.11.2026).
 *
 * Владелец 30.11.2026: «сделай очень просто, но на 100%, как делают в мире; любой номер
 * любой страны, чтобы нас больше это не ломало». Журнал — docs/journal/2026-12-06-phone-mask-one-door.md.
 *
 * ТРИ СЛОЯ:
 *   1. «Не пускать источник» — свободный текст объекта уходит зрителю без права
 *      `properties.viewOwners` и в группу только целиком чистым, иначе «[текст скрыт]»
 *      (propertyTextFor ниже; структурные поля — цена, комнаты, площадь — идут как есть).
 *   2. Детектор (этот файл): ОДИН линейный проход по тексту без регулярок с возвратом.
 *      ЦЕПОЧКА — цифры, между которыми стоят только разделители (пробел, дефис, точка, скобки,
 *      переносы, любая пунктуация, теги `<…>`, невидимые знаки) и однобуквенные слова.
 *      Слово из 2+ букв цепочку разрывает («3-комнатная, 2 санузла, 9 этаж из 16, дом 2019» — не номер).
 *      Номер — PHONE_MIN_DIGITS (7) цифр в одной цепочке. Цифры — любые Unicode (\p{Nd} и через NFKC);
 *      цифры словами (рус., тадж., англ.) — тоже цифры.
 *      Сверху libphonenumber-js (Google libphonenumber, все страны) — вторым мнением.
 *   3. Последняя проверка перед отправкой: textHasPhone() на готовом тексте.
 *
 * Сумма (с валютой, по метке «цена», круглая «350 000»), дата и время — граница цепочки: куски по обе стороны
 * проверяются порознь («Цена 75 000 $, 10 соток» — не номер); служебное слово после цифр («с утра», «м-н»)
 * валютой и площадью не считается (moneyIsReal). Слово-метка номера перед цифрами (PHONE_LABEL_BEFORE) делает
 * номером и то, что без метки похоже на другое. Известные номера собственников — вторая сетка
 * (replaceKnownPhones, setKnownOwnerPhones). Корпус ложных и номеров — tests/fixtures/phone-mask-corpus.ts.
 *
 * ИСКЛЮЧЕНИЯ (только по явной метке, и только если ВСЯ цепочка из них состоит): дата dd.mm.yyyy,
 * время hh:mm и диапазон hh:mm–hh:mm (больше двух — только по возрастанию и кратные 5 минутам:
 * расписание показов, а не номер, разложенный на «9:35 5:51 2:34»), сумма с валютой
 * (сом/смн/TJS/$/USD/руб/€/тыс/млн), диапазон и список сумм с валютой в конце, площадь
 * «м²/кв.м/м», этаж «5/18», размеры «120/80/15», год 1900–2039, список «8, 18, 22, 33»,
 * метка «№/ID/ОБ-/ИНН/счёт» — только для числа до 8 цифр. Цепочка, похожая на номер
 * (isPhoneLikeDigits), исключением не становится никогда (кроме дат и времени длиной от 13 цифр).
 *
 * ПРАВО: `context: "group"` — общий чат: номеров ноль у всех, включая директора и владельца
 * (номер → «•••»). `context: "private"` — номер виден, только если `viewerCanSee`
 * (объект — `properties.viewOwners`, lib/ownerContact.ts; клиент — `clients.viewPhone`,
 * lib/clientPhone.ts), иначе видны последние PRIVATE_VISIBLE_DIGITS цифры.
 *
 * Новых регулярок «на номер» вне этого файла не заводить: сторож `npm run audit:phone-regex`.
 */

import { findPhoneNumbersInText } from "libphonenumber-js";
import { CLIENT_PHONE_MASK_CHAR } from "@royal-home/shared";

export type PhoneMaskContext = "group" | "private";

export interface PhoneMaskOptions {
  context: PhoneMaskContext;
  /** Право зрителя видеть этот номер (в группе не учитывается). */
  viewerCanSee: boolean;
}

/** Сколько цифр в одной цепочке делают номер (настраиваемый порог). */
export const PHONE_MIN_DIGITS = 7;
/** Ширина окна в «знаках» — только для склейки соседних кусков одного номера при маске. */
export const PHONE_WINDOW = 40;
/** Сколько знаков разбирается; хвост с цифрами закрывается целиком. */
export const PHONE_SCAN_LIMIT = 20_000;
/** Сколько раз на текст звать libphonenumber (второе мнение по коротким кускам). */
const LPN_MAX_CALLS = 40;
/** Слово из букв и цифр длиннее этого — служебный код (base64, id в ссылке), а не спрятанный номер. */
const MIXED_TOKEN_MAX = 24;
/** Чем заменяется свободный текст, в котором нашёлся номер (слой 1 и 3). */
export const HIDDEN_TEXT = "[текст скрыт]";

const MASK = CLIENT_PHONE_MASK_CHAR;
/** Чем закрыт номер в группе: ни одной цифры. */
export const GROUP_PHONE_PLACEHOLDER = MASK.repeat(3);
/** Сколько последних цифр номера видно в личке без права. */
export const PRIVATE_VISIBLE_DIGITS = 3;

// ───────────────────────────── классы знаков ─────────────────────────────

const RE_ND = /\p{Nd}/u;
const RE_NO = /\p{No}/u;
const RE_L = /\p{L}/u;
const RE_ZERO_WIDTH = /[\p{M}\p{Cf}]/u;
/** Буквы, которыми пишут цифры: считаются цифрой только внутри слова из цифр и таких букв. */
const LOOKALIKE: Record<string, string> = { O: "0", o: "0", "О": "0", "о": "0", l: "1", I: "1", "З": "3", "з": "3" };

type Kind = "digit" | "mask" | "look" | "letter" | "zero" | "sep";

/** Надстрочные, подстрочные, обведённые, 🔟: NFKC даёт обычные цифры («⑩» → «10»). */
function otherNumberValue(ch: string): string | null {
  const v = ch.normalize("NFKC");
  return /^[0-9]{1,2}$/.test(v) ? v : null;
}

function kindOf(ch: string, cp: number): Kind {
  if (cp >= 0x30 && cp <= 0x39) return "digit";
  if (ch === MASK) return "mask";
  if (cp < 0x80) {
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return LOOKALIKE[ch] ? "look" : "letter";
    return "sep";
  }
  if (cp >= 0x410 && cp <= 0x44f) return LOOKALIKE[ch] ? "look" : "letter";
  if (cp === 0x1f51f) return "digit"; // 🔟
  if (RE_ND.test(ch)) return "digit";
  if (RE_NO.test(ch) && otherNumberValue(ch) !== null) return "digit";
  if (RE_L.test(ch)) return LOOKALIKE[ch] ? "look" : "letter";
  if (RE_ZERO_WIDTH.test(ch)) return "zero";
  return "sep";
}

/** Значение цифры любой письменности (может быть «10» у ⑩ и 🔟). */
function digitValue(ch: string, cp: number): string {
  if (cp >= 0x30 && cp <= 0x39) return ch;
  if (cp === 0x1f51f) return "10";
  if (RE_ND.test(ch)) {
    // Цифры Unicode идут подряд блоками 0…9.
    let start = cp;
    for (let k = 0; k < 60 && RE_ND.test(String.fromCodePoint(start - 1)); k++) start--;
    return String((cp - start) % 10);
  }
  return otherNumberValue(ch) ?? "0";
}

interface DigitPos {
  /** Индекс в строке (UTF-16) и длина знака. */
  at: number;
  len: number;
  /** Колонка в «сжатых» знаках — для склейки кусков при маске. */
  col: number;
  /** Номер цепочки (слово из 2+ букв начинает новую). */
  run: number;
  /** Настоящая цифра (или похожая буква), а не уже закрытая «•». */
  real: boolean;
  value: string;
  /** Цифра внутри исключения (сумма, дата, площадь…) — такую можно срезать с края номера. */
  exc?: boolean;
  /** Какое исключение (индекс): срезать с края можно только целиком, не половину даты («01.02.93 123 45 67»). */
  excRange?: number;
  /** Первая цифра цепочки, склеенной с предыдущей через одно слово («935 звоните 551234»). */
  link?: boolean;
  /** Перед цепочкой слово-метка номера («тел», «хозяин», «звоните»…): девять цифр с любого кода — номер. */
  labeled?: boolean;
}

// ───────────────────────────── исключения ─────────────────────────────
// Все шаблоны — без вложенных квантификаторов и с ограниченными повторами: линейные.

const SP = String.raw`[    ]`;
/** Число с разрядами: после группы «000» идут только «000» («231 000 156 000$» — две цены, а не одна). */
const NUM = String.raw`(?:\d{1,3}(?:${SP}(?!000)\d{3}){0,4}(?:${SP}000){0,4}|\d{1,12})(?:[.,]\d{1,2})?`;
const CUR_AFTER = String.raw`${SP}{0,2}(?:сомон\p{L}{0,3}|смн|сом(?!\p{L})|с\.?(?![\p{L}\d])|tjs|usd|eur|\$|долл\p{L}{0,6}|руб\p{L}{0,4}|€|евро|у\.${SP}?е\.|тыс\.?|млн)`;
const CUR_BEFORE = String.raw`(?:\$|usd|tjs|€)${SP}{0,2}`;
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const MONTH = String.raw`(?:0?[1-9]|1[0-2])`;
const MONTH_WORD = String.raw`(?:январ|феврал|марта|апрел|мая|июн|июл|август|сентябр|октябр|ноябр|декабр)\p{L}{0,2}(?!\p{L})`;
const DATE = String.raw`(?:${DAY}([./-])${MONTH}\1(?:(?:19|20)\d{2}|\d{2})|(?:19|20)\d{2}-${MONTH}-${DAY})`;
const TIME = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\.\d{1,3})?`;

/** Этаж «5/18» — отдельно: проверяем, что этаж не выше этажности. */
const FLOOR = /(?<![\d/])\d{1,2}\/\d{1,2}(?![\d/])/gu;

/**
 * Виды исключений. ЖЁСТКИЕ (сумма с валютой или меткой, дата, время, uuid, метка времени) — граница
 * цепочки: из них номер не сложить, а без границы «Цена 75 000 $, 10 соток» склеивалось в номер
 *. МЯГКИЕ (площадь, этаж, размеры, год, список, метка «№/ОБ-»…) — цифры остаются в куске,
 * но в «рискованный» счёт идут особо.
 */
type ExceptionKind =
  | "uuid" | "date" | "time" | "stamp" | "money"
  | "size" | "cadastre" | "docnum" | "dims" | "floor" | "year" | "id" | "area" | "list";

const HARD_KINDS = new Set<ExceptionKind>(["uuid", "date", "time", "stamp", "money"]);
/** Структура с «/», «×», «-» проверяет себя сама: её цифры не идут в «рискованный» счёт (если она одна в группе). */
const STRUCT_KINDS = new Set<ExceptionKind>(["size", "cadastre", "docnum", "dims", "floor"]);
/** При пересечении цифра достаётся исключению с большим весом (сумма важнее списка, дата — года). */
const PRIORITY: Record<ExceptionKind, number> = {
  uuid: 9, date: 8, time: 8, stamp: 8, money: 7, size: 6, cadastre: 6, docnum: 6, dims: 5, floor: 5, year: 4, id: 3, area: 2, list: 1,
};

const CUR_TAIL = String.raw`(?:сомон\p{L}{0,3}|смн|сом(?!\p{L})|с\.?(?![\p{L}\d])|tjs|usd|eur|\$|долл\p{L}{0,6}|руб\p{L}{0,4}|€|евро|у\.?${SP}?е\.?|тыс\.?|млн)`;
/** Число в сумме не продолжается цифрой через пробел (это уже следующее число — возможно, номер). */
const NUM_END = String.raw`(?![\d]|${SP}\d)`;
/**
 * Конец цены по явной метке: как NUM_END, но рядом может стоять число комнат или этаж («Цена 135000 2 комн»,
 * «Цена 520000 9/12 этаж»). Только одна-две цифры со словом «комн/эт/к» или дробью этажа — номер так не пишут.
 */
const LABEL_NUM_END = String.raw`(?![\d]|${SP}(?!\d{1,2}${SP}{0,2}(?:комн|ком|эт|к(?!\p{L}))|\d{1,2}\/\d{1,3}(?!\d))\d)`;

const EXCEPTIONS: Array<[RegExp, ExceptionKind]> = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "uuid"],
  // Дата, дата со временем (ISO тоже), время, диапазон времени.
  [new RegExp(String.raw`(?<!\d)${DATE}(?:[T,${SP.slice(1, -1)}]{1,3}${TIME}Z?)?(?!\d)`, "giu"), "date"],
  // Дата словом: «20 октября», «1 мая» — день с месяцем, не часть номера.
  [new RegExp(String.raw`(?<!\d)(?:[1-9]|[12]\d|3[01])${SP}{1,2}${MONTH_WORD}`, "giu"), "date"],
  [new RegExp(String.raw`(?<![\d:])${TIME}(?:${SP}{0,2}[-–—]${SP}{0,2}${TIME})?(?![\d:])`, "giu"), "time"],
  // Список сумм с валютой в конце: «450 000, 520 000, 610 000 сом», «450, 650, 850 тыс сом».
  [new RegExp(String.raw`(?<![\d+＋])\d{1,3}(?:${SP}\d{3}){0,4}(?:,${SP}{0,2}\d{1,3}(?:${SP}\d{3}){0,4}){1,8}${SP}{0,2}${CUR_TAIL}`, "giu"), "money"],
  // Диапазон сумм «450 000 - 600 000 сом», «с 120 000 до 105 000 $», «60 000 и 62 000 $».
  [new RegExp(String.raw`(?<![\d+＋]|\d[.,])(?:${CUR_BEFORE})?${NUM}(?:${CUR_AFTER})?${SP}{0,2}(?:[-–—/]|до|и)${SP}{0,2}(?:${CUR_BEFORE})?${NUM}${CUR_AFTER}`, "giu"), "money"],
  [new RegExp(String.raw`(?<![\d+＋]|\d[.,])${NUM}${CUR_AFTER}`, "giu"), "money"],
  [new RegExp(String.raw`(?<![\d+＋]|\d[.,])${CUR_BEFORE}${NUM}${NUM_END}`, "giu"), "money"],
  // Круглая сумма с разрядами «350 000», «1 250 000»: так пишут деньги (номер на «000» разрядами не пишут).
  [new RegExp(String.raw`(?<![\d+＋.,])\d{1,3}(?:${SP}(?!000)\d{3}){0,2}(?:${SP}000){1,3}(?!\d|${SP}000|[.,]\d)`, "giu"), "money"],
  // Цена по явной метке без валюты: «Цена предложения составляет 1234567», «Стоимость: 850 000»
  // (реальные описания прода 30.11.2026). Число, похожее на номер, суммой не станет (проверка ниже).
  [new RegExp(String.raw`(?<!\p{L})(?:цена|цене|цену|стоимость|бюджет|стоит)(?:${SP}{1,2}\p{L}{2,20}){0,2}${SP}{0,2}[:—–-]?${SP}{0,2}${NUM}${LABEL_NUM_END}`, "giu"), "money"],
  // Сумма БЕЗ валюты, без метки и не круглая («2 510 123») исключением не считается: так же пишут
  // номера (Сейшелы «2 510 123», Ботсвана «71 123 456») — отличить нельзя, лучше лишнее, чем утечка.
  // Размеры комнат и участка «4,5×3,8», «12х20 м» (одной парой, не цепочкой «9x3x5x5…»).
  [new RegExp(String.raw`(?<![\d.,×xх*])\d{1,2}(?:[.,]\d{1,2})?${SP}?[×xх*]${SP}?\d{1,2}(?:[.,]\d{1,2})?(?![\d×xх*]|[.,]\d)`, "giu"), "size"],
  // Кадастровый номер по метке: «Кадастровый номер 0101-0203-04».
  [new RegExp(String.raw`(?<!\p{L})кадастр\p{L}{0,6}(?:${SP}{1,2}(?:номер|№))?${SP}{0,2}[:№-]?${SP}{0,2}\d{2,6}(?:[-:]\d{1,10}){2,4}`, "giu"), "cadastre"],
  // Номер договора «2025/117».
  [/(?<![\d/])(?:19|20)\d{2}\/\d{1,4}(?![\d/])/gu, "docnum"],
  // Площадь и расстояние («120 м²», «100 м»), этаж, размеры «120/80/15», год.
  [new RegExp(String.raw`(?<!\d)\d{1,5}(?:[.,]\d{1,2})?${SP}{0,2}(?:м²|м2|кв\.?${SP}?м|sq\.?${SP}?m|м(?![\p{L}\d]))`, "giu"), "area"],
  [FLOOR, "floor"],
  [/(?<![\d/])\d{1,3}\/\d{1,3}\/\d{1,3}(?![\d/])/gu, "dims"],
  // Точка/запятая после — конец предложения («…и 2023.»), а не часть числа, если за ней не цифра.
  [/(?<!\d|\d[.,:/])(?:19\d{2}|20[0-3]\d)(?!\d|[.,:/]\d)/gu, "year"],
  // Список коротких чисел через запятую и пробел: «маршрутки 8, 18, 22, 33».
  [new RegExp(String.raw`(?<!\d|\d[.,])\d{1,3}(?:,${SP}{1,2}\d{1,3}){2,12}(?!\d|[.,]\d)`, "gu"), "list"],
  // Метка времени в миллисекундах (Date.now(): 13 цифр с «1», 2017–2033 гг.) подряд, без разделителей.
  // От 13 до 16 цифр с «15…19» без «+»: номеров такой длины с кодом «1» не бывает (NANP — 11 цифр), а Date.now()
  // и метки с хвостом-случайным числом в подписях и журналах — сплошь такие.
  [/(?<![\d+＋])1[5-9]\d{11,14}(?!\d)/gu, "stamp"],
  // Метка «ГГГГММДДччммсс» (имя миграции Prisma «20261108090000»): 14 цифр, номером с кодом 20 быть не может.
  [/(?<![\d+＋])20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d(?!\d)/gu, "stamp"],
  // Служебные id: чат-группа Telegram «-100» + 10 цифр, якорь строки в ссылке на код «#L120-L135».
  [/(?<![\d\p{L}])-100\d{10}(?!\d)/gu, "stamp"],
  // Якорь — только сразу после имени файла с расширением («schema.prisma#L…»): голое «#L…» остаётся цифрами.
  [/(?<=\.[A-Za-z]{1,8})#L\d{1,6}(?:-L\d{1,6})?(?!\d)/gu, "stamp"],
  // Явная метка: «№ 123», «ID 123», «chat_id=123», «ОБ-1234», «ИНН 1234567», «счёт 1234567».
  // Только число до 8 цифр, не похожее на номер (проверка ниже); цифры метки вычитаются из куска,
  // но в своей группе («№ 93555 1234») проверяются вместе с соседями.
  [new RegExp(String.raw`(?:№|(?<!\p{L})(?:id|ид|об|ob|пк|pk|инн|счёт|счет|л/с|версия|версии|version|v)(?!\p{L}))${SP}{0,2}[-:=№#]?${SP}{0,2}['"«]?\d[\d.]{0,30}`, "giu"), "id"],
];

/** Цифры, которые читаются как номер, даже с валютой рядом («931 234 567 сом» — номер, не цена). */
export function isPhoneLikeDigits(digits: string): boolean {
  const n = digits.length;
  // Девять цифр — только на 3–9: с кодами на 0/1/2 годы и площади («2016 65 м² 149 м²», «цена 112 000 101 мкр»)
  // дают десятки ложных. Эти коды решают метка номера (PHONE_LABEL_BEFORE) и список известных номеров.
  return n >= 13 || (n === 9 && /^[3-9]/.test(digits)) || (n === 12 && digits.startsWith("992")) || (n === 10 && digits.startsWith("0")) || (n === 11 && /^[78]/.test(digits));
}

/**
 * Слово-метка номера перед цифрами («Тел.», «Хозяин», «WhatsApp», «📞»): с ней девять цифр — номер с любого
 * кода. Между меткой и цифрами — знаки и не больше одного слова (имя — через запятую или в скобках); слово
 * про цену, площадь, этаж или год метку снимает («Звоните, цена 105 000 000» — не номер).
 */
const PHONE_LABEL_WORD = String.raw`(?:тел(?:ефон\p{L}{0,3}|\.)?|моб(?:ильн\p{L}{0,3}|\.)?|сотов\p{L}{0,3}|номер\p{L}{0,2}|собст(?:венни\p{L}{0,3}|\.)|хозя\p{L}{0,4}|хозяйк\p{L}{0,2}|владел\p{L}{0,4}|продав\p{L}{0,4}|позвон\p{L}{0,4}|звон\p{L}{0,4}|контакт\p{L}{0,2}|contacts?|owner|call|whats\s?app|ватсап|вацап|вотсап|viber|вайбер|tel|phone|рақам\p{L}{0,3}|раками|занг\p{L}{0,4}|📞|📱|☎️?)`;
const PHONE_LABEL_BEFORE = new RegExp(
  String.raw`(?<!\p{L})${PHONE_LABEL_WORD}(?!\p{L})(?:[\s:,.\-–—(]{1,3}(?!(?:цен|стоим|площ|этаж|комн|кв|год|сот|дом|подъезд|сдан|прос|хоч|хот|отда|прода|сда|за)\p{L}*)\p{L}{2,14})?[\s:,.\-–—№#=()]{0,4}$`,
  "iu",
);

/**
 * От 10 цифр (миллиард) суммой и площадью не бывает — так прячут номер за лишней цифрой («1 935 551 234 сом»),
 * кроме круглой: без хвостовых «000» значащих цифр не больше шести («1 200 000 000 сомони»).
 */
function isBillionNotRound(digits: string): boolean {
  return digits.length >= 10 && digits.replace(/(?:000)+$/u, "").length > 6;
}

/** Число от 10 цифр с разрядами («1 935 551 234», «1935 551 234») — не сумма и не площадь, а номер с лишней цифрой. */
const BIG_GROUPED = new RegExp(String.raw`(?<![\d.,])\d{1,4}(?:${SP}\d{3}){2,}(?![\d]|[.,]\d)`, "gu");

/** Метка цены чуть раньше числа: «цена 112 000», «Стоимость дома составляет 2150000», «аренда», «за». */
const PRICE_LABEL_BEFORE = /(?:(?:цен|стоим|бюджет|стоит|прода|аренд)\p{L}*(?:\s{1,2}\p{L}{2,20}){0,2}|(?<!\p{L})за)\s{0,2}[:—–-]?\s{0,2}$/iu;
/** Валюта, которая сама по себе не бывает обычным словом («сом», «$», «тыс»…) — всё, кроме голого «с». */
const UNAMBIGUOUS_CURRENCY = /сом|смн|tjs|usd|eur|\$|долл|руб|€|евро|у\.?\s?е|тыс|млн/iu;
/** Голое «с» без точки сразу после числа: предлог («с утра», «с 9:00») или «сомони». */
const BARE_S = /\d[.,]?[    ]{0,2}с(?![\p{L}\d.])/u;

/**
 * КЛАСС «СЛУЖЕБНОЕ СЛОВО ПРИНЯТО ЗА ВАЛЮТУ»: последняя группа номера с предлогом
 * после неё («93 000 1234 с утра») становилась жёсткой суммой, рядом «93 000» — круглой суммой, и два
 * жёстких куска подряд номер не давали. Сумма настоящая, только если:
 *   1. голое «с» (без точки — «с.» пишут в ценах прода) стоит после числа, похожего на цену: круглого
 *      («75 000 с»), с разрядами («1 350 500 с»), с копейками, с меткой «цена/аренда/за» перед ним
 *      или «с/мес»; иначе это предлог;
 *   2. короткое (до 4 цифр, не «…000») число с ЛЮБОЙ валютой не приклеено пробелом/дефисом к цифрам
 *      слева: «93 000 1234 сом», «00 534 4799 $», «93 000 12-34 $» — хвост номера, а не цена
 *      (цену после другого числа через пробел не пишут: «4 000 $ 2 300 сом» — там валюта между).
 */
function moneyIsReal(s: string, at: number, text: string, parts: string[]): boolean {
  const glued = /^\d/u.test(text) && /\d[ \-.()   ]{1,3}$/u.test(s.slice(Math.max(0, at - 4), at));
  if (BARE_S.test(text) && !UNAMBIGUOUS_CURRENCY.test(text)) {
    // «18 20 70 002 с 9:00», «110 008 095 с утра»: после цифр через пробел или от 9 цифр — не цена.
    if (glued || parts.join("").length > 8) return false;
    const priceLike =
      parts.some((p) => p.length >= 4 && p.endsWith("000")) ||
      /\d[    ]\d{3}(?!\d)/u.test(text) ||
      /\d[.,]\d{1,2}(?!\d)/u.test(text) ||
      s[at + text.length] === "/" ||
      PRICE_LABEL_BEFORE.test(s.slice(Math.max(0, at - 50), at));
    if (!priceLike) return false;
  }
  if (/^\d/u.test(text) && parts[0]) {
    // Сумма с ведущего нуля — не цена, а кусок номера: «900 000 123 сом» давал сумму «000 123 сом».
    if (/^0\d/u.test(parts[0])) return false;
    // Одна группа до 4 цифр без разрядов («1234 сом», «12-34 $»), приклеенная к цифрам слева. Цена
    // с разрядами («2016 1 790 $/м²», «дом 8 1 967 $/м²») — цена, перенос строки — граница записи.
    const singleGroup = parts[0].length <= 4 && !parts[0].endsWith("000") && !/^\d{1,3}[    ]\d{3}/u.test(text);
    // Слева уже целый номер («927001122 500 TJS») — сумма своя, номер закрывается отдельно.
    const left = (/[\d \-.()    ]{1,30}$/u.exec(s.slice(Math.max(0, at - 30), at))?.[0] ?? "").replace(/\D/gu, "");
    const leftIsPhone = left.length === 9 ? /^[3-9]/u.test(left) : left.length === 12 && left.startsWith("992");
    if (singleGroup && glued && !leftIsPhone) return false;
  }
  return true;
}

type Range = [number, number, ExceptionKind, string];

const EXCEPTION_HINT: Record<ExceptionKind, RegExp> = {
  uuid: /-/u,
  date: /[./-]|январ|феврал|марта|апрел|мая|июн|июл|август|сентябр|октябр|ноябр|декабр/iu,
  time: /:/u,
  money: /цен|стоим|бюджет|стоит|сом|смн|\dс|\d[    ]{1,2}с|tjs|usd|eur|\$|долл|руб|€|евро|у\.?.?е|тыс|млн|000/iu,
  size: /[×xх*]/iu,
  cadastre: /кадастр/iu,
  docnum: /\//u,
  area: /м|кв|sq/iu,
  floor: /\//u,
  dims: /\//u,
  year: /(?:19|20)\d\d/u,
  list: /,/u,
  stamp: /\d{13}|-100\d|#L\d/u,
  id: /№|id|ид|об|ob|пк|pk|инн|сч|л\/с|верси|version|v/iu,
};

function exceptionRanges(s: string): Range[] {
  const all: Range[] = [];
  for (const [re, kind] of EXCEPTIONS) {
    // Шаблон гоняется, только если в тексте есть его метка: «9»×20 000 не проходит регулярки зря.
    if (!EXCEPTION_HINT[kind].test(s)) continue;
    re.lastIndex = 0;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      const text = m[0];
      const digits = text.replace(/\D/g, "");
      if (re === FLOOR) {
        // Этаж «5/18»: этаж не выше этажности.
        const [floor, total] = text.split("/").map(Number);
        if (!(floor >= 1 && floor <= total)) continue;
      }
      if (kind === "money" || kind === "area") {
        const parts = (text.match(/\d[\d    ]*/gu) ?? []).map((p) => p.replace(/\D/g, ""));
        if (kind === "money" && !moneyIsReal(s, m.index, text, parts)) continue;
        // Сумма, похожая на номер, суммой не считается (ни одна часть диапазона); от 10 цифр (миллиард)
        // — тоже: так прячут номер за лишней цифрой («1 935 551 234 сом», «бюджет 5935551234»).
        if (parts.some((p) => isPhoneLikeDigits(p) || isBillionNotRound(p))) continue;
        // Список коротких чисел («93, 555, 12, 34 сом»): вместе похожи на номер — не сумма,
        // кроме ровного «450, 650, 850 тыс».
        if (parts.length > 2 && isPhoneLikeDigits(parts.join("")) && !(/тыс|млн/iu.test(text) && parts.every((p) => p.length === parts[0].length))) continue;
      } else if (kind === "id") {
        // «№ 45», «ОБ-000104» — метка; «№ 935551234», «ОБ-935551234» — номер.
        if (digits.length > 8 || isPhoneLikeDigits(digits)) continue;
      } else if (kind === "cadastre") {
        if (digits.length === 9 || digits.includes("992")) continue;
      } else if (!HARD_KINDS.has(kind) && isPhoneLikeDigits(digits)) {
        continue; // «93, 555, 12, 34», «935/551/234» — номер, а не список и не размеры
      }
      all.push([m.index, m.index + text.length, kind, text]);
    }
  }
  // Миллиард с разрядами исключением не бывает: такие цифры снимаются со всех исключений.
  BIG_GROUPED.lastIndex = 0;
  const big: Array<[number, number]> = [];
  for (let m = BIG_GROUPED.exec(s); m; m = BIG_GROUPED.exec(s)) {
    const groups = m[0].split(/\D+/u);
    // «231 000 156 000» — две цены подряд; «1987 355 000» — год и цена: не миллиард.
    const twoNumbers = groups.some((g, k) => k > 0 && k < groups.length - 1 && g === "000" && groups[k + 1] !== "000");
    const yearAndPrice = groups[0].length === 4 && groups[groups.length - 1] === "000";
    if (isBillionNotRound(m[0].replace(/\D/g, "")) && !twoNumbers && !yearAndPrice) big.push([m.index, m.index + m[0].length]);
  }
  const kept = big.length ? all.filter((r) => !big.some(([a, b]) => r[0] < b && a < r[1])) : all;
  kept.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  return kept;
}

/** Минуты от полуночи у начала «14:30» / «14:30–16:00». */
function timeStart(text: string): { minutes: number; round: boolean } {
  const [h, m] = text.split(":");
  const mm = Number(m.slice(0, 2));
  return { minutes: Number(h) * 60 + mm, round: mm % 5 === 0 };
}

/**
 * Даты и время одной цепочки: до двух — всегда («30.11.2026 14:30»); больше двух времён — только
 * расписание: по возрастанию и кратные 5 минутам («10:00, 11:30, 14:00, 16:30» — да; «9:35 5:51 2:34» —
 * номер, разложенный по «часам», — нет). Больше двух дат — без повторов подряд.
 */
function timesAreSchedule(ranges: Range[]): boolean {
  const dates = ranges.filter((r) => r[2] === "date").map((r) => r[3].replace(/\D/g, ""));
  if (dates.length > 2 && dates.some((d, k) => k > 0 && d === dates[k - 1])) return false;
  const times = ranges.filter((r) => r[2] === "time").map((r) => timeStart(r[3]));
  if (times.length > 2 && !times.every((t, k) => t.round && (k === 0 || t.minutes > times[k - 1].minutes))) return false;
  return true;
}

// ───────────────────────────── проход ─────────────────────────────

interface Scan {
  digits: DigitPos[];
  /** Отмеченные как номер (индексы в digits). */
  phone: boolean[];
}

interface Chain { a: number; b: number; run: number }

function chainsOf(digits: DigitPos[]): Chain[] {
  const out: Chain[] = [];
  for (let a = 0; a < digits.length; ) {
    let b = a;
    while (b + 1 < digits.length && digits[b + 1].run === digits[a].run) b++;
    out.push({ a, b, run: digits[a].run });
    a = b + 1;
  }
  return out;
}

function realDigits(digits: DigitPos[], a: number, b: number): string {
  let out = "";
  for (let d = a; d <= b; d++) if (digits[d].real) out += digits[d].value;
  return out;
}

function scan(s: string): Scan {
  const digits: DigitPos[] = [];
  let col = 0;
  let run = 0;
  let prevSep = false;
  // Слово — знаки между разделителями. Похожие буквы становятся цифрами, только если в слове есть
  // цифра и нет других букв (иначе «Ольга» дала бы цифру). Пачка обычных букв хранится одной меткой
  // с числом букв (n).
  type Entry = { at: number; len: number; col: number; kind: Kind; ch: string; cp: number; n: number };
  let word: Entry[] = [];
  let wordHasDigit = false;
  let wordHasLetter = false;
  let wordStart = 0;
  /** Последнее слово перед этим — цифры (между ними только пробел, дефис, точка): «93 ООО» — нули. */
  let prevDigitWord = false;
  const pushDigit = (w: Entry, real: boolean, value: string) => {
    for (const v of value) digits.push({ at: w.at, len: w.len, col: w.col, run, real, value: v });
  };
  const flushWord = (end: number) => {
    if (!word.length) return;
    const lettersAsDigits = wordHasDigit && !wordHasLetter;
    const isLetter = (w: Entry) => w.kind === "letter" || (w.kind === "look" && !lettersAsDigits);
    if (!wordHasDigit) {
      // «93 ООО 12 34»: слово из 2–4 букв «О/O» сразу после цифр — нули, а не «ООО Ромашка».
      if (prevDigitWord && word.length >= 2 && word.length <= 4 && word.every((w) => w.kind === "look" && LOOKALIKE[w.ch] === "0")) {
        for (const w of word) pushDigit(w, true, "0");
        word = [];
        return;
      }
      // Слово без цифр: из двух и больше букв — разрывает цепочку, одна буква («и», «x», «м») — нет.
      let letters = 0;
      for (const w of word) letters += isLetter(w) ? w.n : 0;
      if (letters >= 2) run++;
      prevDigitWord = false;
    } else if (!wordHasLetter || lettersAsDigits) {
      for (const w of word) pushDigit(w, w.kind !== "mask", w.kind === "look" ? LOOKALIKE[w.ch] : w.kind === "mask" ? MASK : digitValue(w.ch, w.cp));
      prevDigitWord = true;
    } else {
      // Слово из букв и цифр. Буквы ВНУТРИ (между цифрами) цепочку не рвут — так прячут номер
      // («93a555a12a34», «тел93555еще1234»). Буквы с края из 2+ — рвут с этого края («кв45», «12шт»).
      let first = 0;
      while (first < word.length && isLetter(word[first])) first++;
      let last = word.length - 1;
      while (last >= 0 && isLetter(word[last])) last--;
      const lead = word.slice(0, first).reduce((n, w) => n + w.n, 0);
      const trail = word.slice(last + 1).reduce((n, w) => n + w.n, 0);
      const inner = word.slice(first, last + 1);
      const value = (w: Entry) => (w.kind === "look" ? LOOKALIKE[w.ch] : w.kind === "mask" ? MASK : digitValue(w.ch, w.cp));
      const innerDigits = inner.filter((w) => !isLetter(w)).map(value).join("").replace(new RegExp(MASK, "g"), "");
      // Длинный код (base64, id в ссылке) — не номер; цифры, зажатые буквами с обеих сторон
      // («zq08382727x»), — код, если сами на номер не похожи.
      const code = end - wordStart > MIXED_TOKEN_MAX || (first > 0 && last < word.length - 1 && !isPhoneLikeDigits(innerDigits));
      if (code) {
        if (lead + trail >= 2 || end - wordStart > MIXED_TOKEN_MAX) run++;
        prevDigitWord = false;
      } else {
        if (lead >= 2) run++;
        for (const w of inner) if (!isLetter(w)) pushDigit(w, w.kind !== "mask", value(w));
        if (trail >= 2) run++;
        prevDigitWord = trail === 0;
      }
    }
    word = [];
    wordHasDigit = false;
    wordHasLetter = false;
  };

  for (let i = 0; i < s.length; ) {
    const code = s.charCodeAt(i);
    let cp = code >= 0xd800 && code <= 0xdbff ? s.codePointAt(i)! : code;
    let len = cp > 0xffff ? 2 : 1;
    let ch = len === 1 ? s[i] : String.fromCodePoint(cp);
    // HTML-знак «&nbsp;», «&#53;», «&#x35;» — как сам знак (иначе «nbsp» — слово и рвёт цепочку).
    if (code === 0x26) {
      const ent = /^&(?:([a-zA-Z]{2,8})|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/.exec(s.slice(i, i + 12));
      if (ent) {
        const n = ent[1] ? 0x20 : ent[2] ? Number(ent[2]) : parseInt(ent[3], 16);
        if (n > 0 && n <= 0x10ffff) {
          cp = n;
          ch = String.fromCodePoint(n);
          len = ent[0].length;
        }
      }
    }
    // Тег <b>, </a>, <a href="…"> — не занимает места и не прерывает номер; цифры внутри не считаем.
    // Конец тега ищем не дальше 300 знаков: «<a<a<a…» без «>» не превращается в квадрат.
    if (code === 0x3c) {
      const next = s.charCodeAt(i + 1);
      if ((next >= 0x41 && next <= 0x5a) || (next >= 0x61 && next <= 0x7a) || next === 0x2f || next === 0x21) {
        let close = -1;
        for (let k = i + 1; k < s.length && k - i <= 300; k++) {
          const c = s.charCodeAt(k);
          if (c === 0x3e) { close = k; break; }
          if (c === 0x3c) break;
        }
        if (close > 0) {
          flushWord(i);
          i = close + 1;
          continue;
        }
      }
    }
    // «м²», «см³» — единица измерения, а не цифра: ²/³ сразу после буквы не считается вовсе (и «м²» — одна буква).
    const kind: Kind = (cp === 0xb2 || cp === 0xb3) && i > 0 && RE_L.test(s[i - 1]) ? "zero" : kindOf(ch, cp);
    if (kind === "zero") { i += len; continue; }
    if (kind === "sep") {
      flushWord(i);
      if (!/[\s\-.]/u.test(ch)) prevDigitWord = false;
      if (!prevSep) col++;
      prevSep = true;
      i += len;
      continue;
    }
    prevSep = false;
    if (!word.length) wordStart = i;
    if (kind === "letter") {
      wordHasLetter = true;
      const lastEntry = word[word.length - 1];
      if (lastEntry && lastEntry.kind === "letter") lastEntry.n++;
      else word.push({ at: i, len, col, kind, ch, cp, n: 1 });
    } else {
      if (kind === "digit" || kind === "mask") wordHasDigit = true;
      word.push({ at: i, len, col, kind, ch, cp, n: 1 });
    }
    col++;
    i += len;
  }
  flushWord(s.length);

  // Исключения размечают цифры: цифре достаётся исключение с большим весом (сумма важнее списка).
  const ranges = exceptionRanges(s);
  const rangeOf = new Array<number>(digits.length).fill(-1);
  {
    const active: number[] = [];
    let next = 0;
    for (let d = 0; d < digits.length; d++) {
      const at = digits[d].at;
      while (next < ranges.length && ranges[next][0] <= at) active.push(next++);
      let best = -1;
      for (let k = active.length - 1; k >= 0; k--) {
        const r = active[k];
        if (ranges[r][1] <= at) { active.splice(k, 1); continue; }
        if (best < 0 || PRIORITY[ranges[r][2]] > PRIORITY[ranges[best][2]] || (PRIORITY[ranges[r][2]] === PRIORITY[ranges[best][2]] && ranges[r][1] - ranges[r][0] > ranges[best][1] - ranges[best][0])) best = r;
      }
      rangeOf[d] = best;
      // Срезать с края номера можно сумму, дату, площадь — но не «список», «размеры» и метку: это сам номер.
      if (best >= 0 && !["list", "dims", "id"].includes(ranges[best][2])) { digits[d].exc = true; digits[d].excRange = best; }
    }
  }
  const kindAt = (d: number): ExceptionKind | null => (rangeOf[d] >= 0 ? ranges[rangeOf[d]][2] : null);
  const hardAt = (d: number) => { const k = kindAt(d); return k !== null && HARD_KINDS.has(k); };
  /** Между двумя цифрами — «сильный» разделитель описания (запятая, точка с запятой, перенос, «·», «—»). */
  const strongGap = (d: number) => /[,;\n·|—]/u.test(s.slice(digits[d].at + digits[d].len, digits[d + 1].at));

  const chains = chainsOf(digits);
  const excluded = new Array<boolean>(digits.length).fill(false);
  const phone = new Array<boolean>(digits.length).fill(false);
  const isPhoneChain = new Array<boolean>(chains.length).fill(false);
  const mark = (a: number, b: number) => { for (let d = a; d <= b; d++) phone[d] = true; };

  for (let c = 0; c < chains.length; c++) {
    const { a, b } = chains[c];
    // метка номера прямо перед цепочкой — девять цифр с кода 0/1/2 тоже номер (PHONE_LABEL_BEFORE).
    const prevEnd = c > 0 ? digits[chains[c - 1].b].at + digits[chains[c - 1].b].len : 0;
    const labeled = PHONE_LABEL_BEFORE.test(s.slice(Math.max(prevEnd, digits[a].at - 40), digits[a].at));
    if (labeled) for (let d = a; d <= b; d++) digits[d].labeled = true;
    const like = (v: string): boolean => isPhoneLikeDigits(v) || (labeled && v.length === 9);
    // метка сильнее исключений. Цифры от начала цепочки до времени или границы записи (запятая, «;»,
    // перенос) — ровно девять (или 992 + девять) — номер, даже если вид у них суммы («Тел 93 555 20 000»,
    // «Хозяин 102 504 000») или даты. Время («с 9:00») и всё после границы проверяются как обычно.
    let labelHit: [number, number] | null = null;
    if (labeled) {
      let v = "";
      let e = a - 1;
      for (let d = a; d <= b; d++) {
        if (kindAt(d) === "time") break;
        // «Кадастровый номер 0101-0203-04», «Договор № 2025/117» — метка документа, а не номера телефона.
        if (kindAt(d) === "cadastre" || kindAt(d) === "docnum") { v = ""; break; }
        if (digits[d].real) v += digits[d].value;
        e = d;
        if (d < b && strongGap(d)) break;
      }
      // Девять цифр (номер), десять (номер с лишней цифрой: «Тел 93 555 20 000»), 992 + девять.
      if (e >= a && (v.length === 9 || v.length === 10 || (v.length === 12 && v.startsWith("992")))) labelHit = [a, e];
    }
    // «+» перед цепочкой — международный номер: «+247/40/123», «+971, 50, 123, 45, 67» — без исключений.
    let k = digits[a].at - 1;
    while (k >= 0 && k >= digits[a].at - 3 && (s[k] === " " || s[k] === "(")) k--;
    const plus = k >= 0 && (s[k] === "+" || s[k] === "＋");
    const chainReal = realDigits(digits, a, b);
    const usedHard = new Set<number>();
    for (let d = a; d <= b; d++) if (hardAt(d)) usedHard.add(rangeOf[d]);
    if (plus || !timesAreSchedule([...usedHard].map((r) => ranges[r]))) {
      // Плюс впереди или «9:35 5:51 2:34» — цепочка целиком, как без исключений.
      if (chainReal.length >= PHONE_MIN_DIGITS) { mark(a, b); isPhoneChain[c] = true; }
      continue;
    }

    // Куски цепочки: жёсткое исключение (сумма, дата, время) — свой кусок; между ними — мягкие куски.
    type Piece = { a: number; b: number; hard: boolean; phone: boolean };
    const pieces: Piece[] = [];
    for (let d = a; d <= b; ) {
      let e = d;
      if (hardAt(d)) while (e + 1 <= b && rangeOf[e + 1] === rangeOf[d]) e++;
      else while (e + 1 <= b && !hardAt(e + 1)) e++;
      pieces.push({ a: d, b: e, hard: hardAt(d), phone: false });
      d = e + 1;
    }

    for (const p of pieces) {
      if (p.hard) continue;
      const real = realDigits(digits, p.a, p.b);
      let count = 0;
      let uncovered = 0;
      let strong = false;
      for (let d = p.a; d <= p.b; d++) {
        count++;
        if (rangeOf[d] < 0 && digits[d].real) uncovered++;
        if (d < p.b && strongGap(d)) strong = true;
      }
      if (count < PHONE_MIN_DIGITS || real.length < 3) continue;
      // Пять цифр без меток в одной записи — номер; через запятые и «·» («из 11 · 3к · 1973 · 103 мкр») —
      // только от семи цифр без меток («93, 555, 12, 34»; «кв. 192 · 99 м² · 75 мкр» — нет).
      if (uncovered >= 5 && (!strong || uncovered >= PHONE_MIN_DIGITS)) { p.phone = true; continue; }
      // Одно исключение на весь кусок уже проверено на «похоже на номер» при разметке.
      const ids = new Set<number>();
      for (let d = p.a; d <= p.b; d++) ids.add(rangeOf[d]);
      if (uncovered === 0 && ids.size === 1) continue;
      // Рискованные цифры: без меток, площадь, список (из них складывают «93 м 555 м 12 м 34 м»).
      // Год и метка «№/ОБ-» — только внутри своей группы (цифры, разделённые пробелом, дефисом,
      // точкой: «№ 93555 1234», «1935 551 234 м²»); «Евро-3, 72/40/12 м², 7/16, 2023» — группы разные.
      let risky = "";
      let group = "";
      let groupRisky = 0;
      let groupStructs = new Map<number, ExceptionKind>();
      let groupStructDigits = "";
      let block = false;
      const closeGroup = () => {
        // Три этажа или размера одного вида в одной записи («9/35 5/51 2/34») — их цифры тоже в счёт.
        const perKind = new Map<ExceptionKind, number>();
        for (const kind of groupStructs.values()) perKind.set(kind, (perKind.get(kind) ?? 0) + 1);
        const manyStructs = [...perKind.values()].some((n) => n >= 3);
        // Год и метка сами номер не дают («ОБ-000093 2019»): группа в счёт, только если в ней есть цифры без меток.
        if ((groupRisky > 0 && like(group)) || (manyStructs && like(group + groupStructDigits))) block = true;
        group = "";
        groupRisky = 0;
        groupStructs = new Map<number, ExceptionKind>();
        groupStructDigits = "";
      };
      for (let d = p.a; d <= p.b; d++) {
        if (!digits[d].real) continue;
        const kind = kindAt(d);
        const v = digits[d].value;
        if (kind === null || kind === "area" || kind === "list") { risky += v; group += v; groupRisky++; }
        // Код с ведущим нулём («ОБ-001069») номер не начинает: «0» + 9 цифр сложилось бы из кода и площади рядом.
        else if (kind === "year" || (kind === "id" && !/^\D*0/u.test(ranges[rangeOf[d]][3].replace(/^\D+/u, "")))) group += v;
        else { groupStructs.set(rangeOf[d], kind); groupStructDigits += v; } // этаж, размеры — несколько в группе: «9/35 5/51 2/34»
        if (d < p.b && strongGap(d)) closeGroup();
      }
      closeGroup();
      if (block || like(risky)) p.phone = true;
    }

    // Склейка через жёсткую границу. Кусок-номер, сам на номер ещё не похожий («93 555 12» + «34 сом»),
    // забирает соседнюю сумму; мягкий кусок без меток с суммой рядом через пробел («9355 51234 сом»)
    // — номер, если вместе похожи. Через запятую и перенос («кв. 412, 120 000 $») не клеим.
    // Через что можно клеить номер. Дата с годом из 4 цифр — никогда («Блок 4 01.12.2026», «3) 15.11.2026»
    // — описание). Сумма с валютой или меткой на «000» — нет («2 990 000 сом» рядом с «дом 55»);
    // круглая БЕЗ валюты — да: «93 000 12 34» — номер с группой «000».
    const hardJoinable = (q: Piece): boolean => {
      const r = ranges[rangeOf[q.a]];
      if (r[2] === "date") return !/\d{4}/u.test(r[3]);
      // Метка времени, служебный id и uuid — отдельное число, частью номера не бывают.
      if (r[2] === "stamp" || r[2] === "uuid") return false;
      if (r[2] === "money") return !(/[^\d\s.,    ]/u.test(r[3]) && realDigits(digits, q.a, q.b).endsWith("000"));
      return true;
    };
    const isWeakRound = (q: Piece): boolean => {
      const r = ranges[rangeOf[q.a]];
      // Метка цены чуть раньше («цена 112 000 101 мкр») — это цена, а не номер.
      return r[2] === "money" && !/[^\d\s.,]/u.test(r[3]) && !/(?:(?:цен|стоим|бюджет|стоит|прода|аренд)\p{L}*(?:\s{1,2}\p{L}{2,20}){0,2}|(?<!\p{L})за)\s{0,2}[:—–-]?\s{0,2}$/iu.test(s.slice(Math.max(0, r[0] - 50), r[0]));
    };
    /**
     * Цифры от начала мягкого куска: без меток или «год» без слова «г./год» после него. Площадь — тоже
     * хвост номера («93 000 12 34 м-н Сино», «93 000 12 34 м²»), если перед ней в куске уже
     * есть цифры без меток (площадь «12 34 м²» с пробелом внутри не пишут) или это «м.»/«м-н» —
     * метро и микрорайон, а не метры. «350 000 120 м²» — площадь с начала куска — не хвост.
     */
    const yearHead = (q: Piece): string => {
      let out = "";
      for (let d = q.a; d <= q.b; d++) {
        const r = rangeOf[d];
        if (r >= 0) {
          const [, end, kind, text] = ranges[r];
          const year = kind === "year" && !/^\s{0,2}(?:г(?!\p{L})|год|гг|г\.)/iu.test(s.slice(end, end + 8));
          // Голое «м» (не «м²/м2/кв.м»): «м.»/«м-н» — всегда, «1234 м» — от трёх цифр.
          const bareM = /(?<!кв\.?[    ]?)м$/iu.test(text);
          const area = kind === "area" && (out.length > 0 || (bareM && (/^[.-]/u.test(s.slice(end, end + 1)) || text.replace(/\D/gu, "").length >= 3)));
          if (!year && !area) break;
        }
        if (digits[d].real) out += digits[d].value;
        if (d < q.b && strongGap(d)) break;
      }
      return out;
    };
    /** Между кусками только запятая или перенос (не «;», «·», «—»): так режут один номер. */
    const commaGap = (d: number) => /^[\s]*[,\n][\s]*$/u.test(s.slice(digits[d].at + digits[d].len, digits[d + 1].at));
    const edges = new Map<Piece, [string, string]>();
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      if (p.hard) continue;
      const own = realDigits(digits, p.a, p.b);
      // Цифры без меток у самой границы («9355» в «9355 51234 сом»): только они клеятся к сумме.
      const edgeRun = (fromEnd: boolean): string => {
        let out = "";
        for (let d = fromEnd ? p.b : p.a; d >= p.a && d <= p.b && rangeOf[d] < 0; d += fromEnd ? -1 : 1) {
          if (digits[d].real) out = fromEnd ? digits[d].value + out : out + digits[d].value;
          if (fromEnd ? d > p.a && strongGap(d - 1) : d < p.b && strongGap(d)) break;
        }
        return out;
      };
      edges.set(p, [edgeRun(false), edgeRun(true)]);
      // Кусок-номер, сам на номер ещё не похожий («93 555 12» + «34 сом»), забирает соседнюю сумму.
      if (!p.phone || like(own)) continue;
      for (const j of [i - 1, i + 1]) {
        const q = pieces[j];
        // Метка времени, служебный id, uuid и дата с годом соседом номера не становятся (hardJoinable).
        if (!q || !q.hard || !hardJoinable(q) || strongGap((j < i ? q : p).b)) continue;
        q.phone = true;
      }
    }
    // склейка через жёсткие куски — окном до пяти кусков подряд (без запятых и переносов):
    // «93 5:55 1234» (край + время + край), «93 000 12 34 сом» (круглое + цифры + сумма), «992 93 000 12 34».
    // Два жёстких куска подряд в окно не входят («показ 7 12:30 и 14:00» — не номер).
    const full = (p: Piece) => realDigits(digits, p.a, p.b);
    for (let j = 0; j < pieces.length; j++) {
      const first = pieces[j];
      if (first.hard && !hardJoinable(first)) {
        // «93 000$ 12 34» — сумма с валютой на «000», за ней через пробел 4+ цифры без меток,
        // вместе похожие на номер. Цену так не продолжают («350 000 $ 101 мкр» — три цифры и слово).
        const q = pieces[j + 1];
        if (kindAt(first.a) === "money" && q && !q.hard && !strongGap(first.b)) {
          const head = edges.get(q)![0];
          if (head.length >= 4 && like(full(first) + head)) first.phone = q.phone = true;
        }
        continue;
      }
      if (!first.hard && !edges.get(first)![1]) continue;
      let joined = first.hard ? full(first) : edges.get(first)![1];
      for (let k = j + 1; k < pieces.length && k <= j + 4; k++) {
        const q = pieces[k];
        const prev = pieces[k - 1];
        if (strongGap(prev.b)) {
          // «93 000, 12 34», «93 000\n12 34» — круглое без валюты и метки, запятая или перенос,
          // за ними 4+ цифры без меток, вместе — номер. Год («350 000, 2019») и площадь хвостом не идут.
          if (k === j + 1 && prev.hard && isWeakRound(prev) && !q.hard && commaGap(prev.b)) {
            const head = edges.get(q)![0];
            if (head.length >= 4 && like(joined + head)) prev.phone = q.phone = true;
          }
          break;
        }
        if ((prev.hard && q.hard) || (q.hard && !hardJoinable(q))) break;
        // После круглого числа без валюты «год» без слова «г./год» — тоже хвост номера («050 000 1912»).
        const afterRound = !q.hard && prev.hard && isWeakRound(prev);
        const head = q.hard ? full(q) : afterRound ? yearHead(q) : edges.get(q)![0];
        if (!head) break;
        // Круглое число без валюты и метки, за которым через пробел идёт группа из 3+ цифр без меток
        // («90 503 000 11 95», «244 920 000 367», «06 000 3461»), — номер с группой «000», а не цена:
        // цену так не продолжают («1 200 000 15 соток» — группа короче, «350 000 2019 г.» — год).
        const weak = afterRound && head.length >= 3 && (joined + head).length >= PHONE_MIN_DIGITS;
        if (like(joined + head) || weak) for (let m = j; m <= k; m++) pieces[m].phone = true;
        // Дальше окно идёт через этот кусок, только если он целиком без меток.
        if (!q.hard && head !== full(q)) break;
        joined += head;
      }
    }
    // Номер, разложенный по суммам: «$935 $551 $234», «935$ 551$ 234$» — подряд, без запятых, короткие
    // суммы, вместе похожие на номер. Ровный список цен («350$ 450$ 550$») — не номер.
    for (let j = 0; j < pieces.length; j++) {
      if (!pieces[j].hard || kindAt(pieces[j].a) !== "money") continue;
      let e = j;
      while (e + 1 < pieces.length && pieces[e + 1].hard && kindAt(pieces[e + 1].a) === "money" && !strongGap(pieces[e].b)) e++;
      const run = pieces.slice(j, e + 1).map((q) => realDigits(digits, q.a, q.b));
      if (run.length >= 2 && run.every((v) => v.length <= 4) && !run.every((v) => v.endsWith("0")) && isPhoneLikeDigits(run.join(""))) {
        for (let k = j; k <= e; k++) pieces[k].phone = true;
      }
      j = e;
    }
    let any = false;
    let hasException = false;
    for (const p of pieces) {
      if (p.phone) { mark(p.a, p.b); any = true; }
      for (let d = p.a; d <= p.b; d++) if (rangeOf[d] >= 0) hasException = true;
    }
    if (labelHit) { mark(labelHit[0], labelHit[1]); any = true; }
    isPhoneChain[c] = any;
    if (!any && hasException) {
      for (let d = a; d <= b; d++) excluded[d] = true;
    }
  }

  // Номер, разорванный ОДНИМ словом: «935 звоните 551234», «93 позвоните 555 12 34». Склеиваем, если
  // обе части вместе похожи на номер, а правая сама по себе — нет (иначе «Рудаки 45, тел. +992…»
  // утащило бы «45»).
  for (let c = 1; c < chains.length; c++) {
    const A = chains[c - 1];
    const B = chains[c];
    if (B.run - A.run !== 1 || excluded[B.a]) continue;
    const da = realDigits(digits, A.a, A.b);
    // «935 тыс 551 234»: короткая «сумма» слева (до трёх цифр, слово-валюта) — голова номера.
    const oneMoney = excluded[A.b] && kindAt(A.a) === "money" && rangeOf[A.a] === rangeOf[A.b];
    const shortMoneyHead = oneMoney && da.length <= 3;
    const db = realDigits(digits, B.a, B.b);
    // «93 000 сом 12 34», «93 000 тыс 1234»: сумма на «000» и сразу за словом-валютой — ровно четыре цифры
    // без меток, вместе похожие на номер. «Цена 450 000 сом 2019» — год, он сам исключение.
    const roundMoneyHead = oneMoney && da.endsWith("000") && db.length === 4;
    if (excluded[A.b] && !shortMoneyHead && !roundMoneyHead) continue;
    if (!da || !db || !isPhoneLikeDigits(da + db)) continue;
    const bothShort = !isPhoneChain[c - 1] && !isPhoneChain[c] && da.length >= 3 && db.length >= 3;
    const headOfB = isPhoneChain[c] && !isPhoneChain[c - 1] && !isPhoneLikeDigits(db) && da.length <= 4;
    const tailOfA = isPhoneChain[c - 1] && !isPhoneChain[c] && !isPhoneLikeDigits(da) && db.length <= 4;
    if (!bothShort && !headOfB && !tailOfA) continue;
    for (let d = A.a; d <= B.b; d++) phone[d] = true;
    digits[B.a].link = true;
    isPhoneChain[c - 1] = isPhoneChain[c] = true;
  }

  // Второе мнение: libphonenumber (номер любой страны) — на цепочках, которые не отмечены
  // (5–6 цифр). На длинном тексте библиотека медленная, поэтому только короткими кусками и не
  // больше LPN_MAX_CALLS раз: проход остаётся линейным.
  let calls = 0;
  for (let c = 0; c < chains.length && calls < LPN_MAX_CALLS; c++) {
    const { a, b } = chains[c];
    if (isPhoneChain[c] || excluded[a]) continue;
    let unmarked = 0;
    for (let d = a; d <= b; d++) if (digits[d].real) unmarked++;
    if (unmarked < 5) continue;
    const from = Math.max(0, digits[a].at - 2);
    const to = digits[b].at + digits[b].len;
    if (to - from > 64) continue;
    calls++;
    try {
      const piece = s.slice(from, to).normalize("NFKC");
      if (findPhoneNumbersInText(piece, { defaultCountry: "TJ" }).some((f) => f.number.isPossible())) {
        for (let d = a; d <= b; d++) phone[d] = true;
      }
    } catch {
      // Библиотека — второе мнение; первое (цепочка) уже отработало.
    }
  }
  return { digits, phone };
}

// ───────────────────────────── цифры словами ─────────────────────────────

/** Нормализация таджикских и русских букв для словаря: ҳ→х, ҷ→ч, ӯ→у, ӣ→и, қ→к, ғ→г, ё→е. */
function foldWord(w: string): string {
  return w.toLowerCase().replace(/ҳ/g, "х").replace(/ҷ/g, "ч").replace(/ӯ/g, "у").replace(/ӣ/g, "и").replace(/қ/g, "к").replace(/ғ/g, "г").replace(/ё/g, "е");
}

type NumWord = { kind: "u" | "teen" | "t" | "h"; v: number };
const NUM_WORDS = new Map<string, NumWord>();
{
  const add = (kind: NumWord["kind"], words: string[], base = 0, step = 1) =>
    words.forEach((w, k) => w.split("|").forEach((form) => NUM_WORDS.set(form, { kind, v: base + k * step })));
  // Русский.
  add("u", ["ноль|нуль", "один|одна|одно", "два|две", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]);
  add("teen", ["десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать", "пятнадцать", "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать"], 10);
  add("t", ["двадцать", "тридцать", "сорок", "пятьдесят", "шестьдесят", "семьдесят", "восемьдесят", "девяносто"], 20, 10);
  add("h", ["сто", "двести", "триста", "четыреста", "пятьсот", "шестьсот", "семьсот", "восемьсот", "девятьсот"], 100, 100);
  // Таджикский (после foldWord): сифр, як, ду, се, чор, панч, шаш, хафт, хашт, нух.
  add("u", ["сифр|нол", "як", "ду", "се", "чор|чахор", "панч", "шаш", "хафт", "хашт", "нух"]);
  add("teen", ["дах", "ездах|ёздах", "дувоздах", "сенздах", "чордах", "понздах", "шонздах", "хабдах|хафдах", "хаждах", "нуздах"], 10);
  add("t", ["бист", "си", "чил", "панчох", "шаст", "хафтод", "хаштод", "навад"], 20, 10);
  add("h", ["сад|яксад", "дусад", "сесад", "чорсад", "панчсад", "шашсад", "хафтсад", "хаштсад", "нухсад"], 100, 100);
  // Английский.
  add("u", ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]);
  add("teen", ["ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"], 10);
  add("t", ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"], 20, 10);
}

function numWord(raw: string): NumWord | undefined {
  const w = foldWord(raw);
  // Таджикская связка «-у/-ю» на конце («панҷсаду», «навадю») — то же число.
  return NUM_WORDS.get(w) ?? (w.length > 3 && /[уюu]$/.test(w) ? NUM_WORDS.get(w.slice(0, -1)) : undefined);
}

/**
 * Куски текста, где номер продиктован словами («девять три пять пять пять один два три четыре»,
 * «нӯҳ се панҷ…», «девяносто три пятьсот…», вперемешку с цифрами). Номер — от PHONE_MIN_DIGITS цифр,
 * среди них хотя бы два слова-числа (одни цифры ловит scan). Возвращает границы и сами цифры.
 */
function wordNumberSpans(s: string): Array<{ start: number; end: number; digits: string }> {
  const out: Array<{ start: number; end: number; digits: string }> = [];
  const token = /[\p{L}\p{M}]+|\p{Nd}+/gu;
  let start = -1;
  let end = 0;
  let digits = "";
  let words = 0;
  // Текущая группа «сто двадцать три»: значение и сколько цифр она даёт.
  let group: { v: number; width: number; open: "h" | "t" | null } | null = null;
  const closeGroup = () => {
    if (group) digits += String(group.v).padStart(group.width, "0");
    group = null;
  };
  const closeSeq = () => {
    closeGroup();
    if (start >= 0 && words >= 2 && digits.length >= PHONE_MIN_DIGITS) out.push({ start, end, digits });
    start = -1;
    digits = "";
    words = 0;
  };
  let lastEnd = 0;
  for (let m = token.exec(s); m; m = token.exec(s)) {
    const t = m[0];
    // Между словами — только разделители (пробел, запятая, дефис, перенос); буквы-не-числа рвут.
    const gapOk = start >= 0 && !/[\p{L}\p{Nd}]/u.test(s.slice(lastEnd, m.index)) && m.index - lastEnd <= 6;
    if (!gapOk) closeSeq();
    const nw = /^\p{Nd}+$/u.test(t) ? null : numWord(t);
    if (/^\p{Nd}+$/u.test(t)) {
      closeGroup();
      if (start < 0) start = m.index;
      digits += t.length <= 20 ? [...t].map((c) => digitValue(c, c.codePointAt(0)!)).join("") : t;
    } else if (nw) {
      if (start < 0) start = m.index;
      words++;
      if (group && group.open === "h" && (nw.kind === "t" || nw.kind === "teen" || nw.kind === "u")) {
        group.v += nw.v;
        group.open = nw.kind === "t" ? "t" : null;
      } else if (group && group.open === "t" && nw.kind === "u" && nw.v > 0) {
        group.v += nw.v;
        group.open = null;
      } else {
        closeGroup();
        group = { v: nw.v, width: nw.kind === "h" ? 3 : nw.kind === "u" ? 1 : 2, open: nw.kind === "h" ? "h" : nw.kind === "t" ? "t" : null };
      }
    } else {
      closeSeq();
      lastEnd = m.index + t.length;
      continue;
    }
    end = m.index + t.length;
    lastEnd = end;
  }
  closeSeq();
  return out;
}

// ───────────────────────────── куски номера ─────────────────────────────

interface Span { start: number; end: number; digits: DigitPos[]; words?: string }

/**
 * Край куска: если весь кусок на номер не похож («927001122 500», «93 123 45 67, 2»), а без крайних
 * групп цифр — похож (девять с 3–9, 992 и девять…), закрывается только номер: сумма и «2 комнаты»
 * рядом остаются. Не похож ни так, ни так — кусок закрыт целиком (лучше лишнее, чем утечка).
 */
/** Группы из одних «•» по краям («+992910044995 @•••••» — ник, уже закрытый рядом) — не часть номера. */
function dropMaskEdges(span: Span): void {
  while (span.digits.length > 1 && !span.digits[0].real) span.digits.shift();
  while (span.digits.length > 1 && !span.digits[span.digits.length - 1].real) span.digits.pop();
  span.start = span.digits[0].at;
  span.end = span.digits[span.digits.length - 1].at + span.digits[span.digits.length - 1].len;
}

function trimToPhone(span: Span, s: string): void {
  dropMaskEdges(span);
  const real = span.digits.filter((d) => d.real);
  if (real.length === 0) return;
  const labeled = span.digits.some((d) => d.labeled);
  const like = (v: string): boolean => isPhoneLikeDigits(v) || (labeled && v.length === 9);
  const whole = real.map((d) => d.value).join("");
  const exactPhone = (v: string) => v.length === 9 || (v.length === 12 && v.startsWith("992"));
  const scoreOf = (v: string) => (exactPhone(v) ? 100 : 0) + v.length;
  // Похоже на номер и не длиннее 12 цифр — закрыт целиком (у чужих стран 10–11 цифр: «8 (912) 345-67-89»,
  // «(0212) 345 67 89» — их края не режем ничем, кроме целой суммы/даты/площади). От 13 цифр
  // и у непохожего куска ищем номер внутри: цена рядом с номером остаётся («Цена 350 000 93 555 12 34»).
  const wholeLike = like(whole) && whole.length <= 12;
  if (wholeLike && exactPhone(whole)) return;
  const wholeBest = wholeLike ? scoreOf(whole) : -1;
  // Группы — цифры, стоящие вплотную друг к другу.
  const groups: DigitPos[][] = [];
  for (const d of span.digits) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1];
    if (prev && (prev.at + prev.len === d.at || prev.at === d.at)) last.push(d);
    else groups.push([d]);
  }
  // Не больше трёх групп с каждого края и кусок не длиннее 8 групп: проход остаётся линейным.
  if (groups.length > 8) return;
  const realOf = (g: DigitPos[]) => g.filter((d) => d.real).map((d) => d.value).join("");
  /**
   * Перед группой k — граница записи, а не номера: запятая, «;», перенос, «·», «|» или точка с пробелом
   * («1999. 120 м²»). Точка без пробела — разделитель номера («93.555.12.34»), не граница.
   */
  const punctBefore = (k: number): boolean => {
    const p = groups[k - 1][groups[k - 1].length - 1];
    return /[,;\n·|]|\.\s/u.test(s.slice(p.at + p.len, groups[k][0].at));
  };
  /** Срезаемая часть — только целые исключения: половина даты «01.02.» номер не открывает. */
  const wholeExc = (cut: DigitPos[], core: DigitPos[]): boolean => {
    if (!cut.every((d) => d.exc)) return false;
    const inCore = new Set(core.map((d) => d.excRange));
    return cut.every((d) => !inCore.has(d.excRange));
  };
  let best: { part: DigitPos[]; score: number; inner: number; edge: number } | null = null;
  for (let from = 0; from <= 3 && from < groups.length; from++) {
    for (let to = groups.length; to > from && to >= groups.length - 3; to--) {
      if (from === 0 && to === groups.length) continue;
      const part = groups.slice(from, to).flat();
      const value = realOf(part);
      if (value.length < PHONE_MIN_DIGITS) continue;
      // Номер Таджикистана — девять цифр (или 992 + девять): такая середина — номер и с кодом 0/1/2,
      // если края отрезаны знаком препинания или это сумма/дата/площадь («Рудаки 45, 00 534 2019, 2 подъезд»).
      const exact = exactPhone(value);
      if (!like(value) && !exact) continue;
      const left = groups.slice(0, from).flat();
      const right = groups.slice(to).flat();
      // Срезаем: целые суммы, даты, площади (не код страны). Если весь кусок на номер не похож — ещё до четырёх
      // цифр за границей записи («45, …», «…, 2 подъезд», «…. 120 м²») и одну последнюю группу из 1–2 цифр после
      // полного номера («Тел 93 000 1234 3 комнаты»).
      const leftOk = from === 0 || wholeExc(left, part) || (!wholeLike && punctBefore(from) && realOf(left).length <= 4);
      const rightOk =
        to === groups.length ||
        wholeExc(right, part) ||
        (!wholeLike && to === groups.length - 1 && groups[to].length <= 2 && exact && isPhoneLikeDigits(value)) ||
        (!wholeLike && punctBefore(to) && realOf(right).length <= 4);
      if (!leftOk || !rightOk) continue;
      const score = scoreOf(value);
      // При равном счёте — срез по границе записи: номер не стоит по обе стороны запятой («Рудаки 45, 93 555 12 34»
      // — дом «45» остаётся, закрывается номер), и не обрывается перед последней группой без причины.
      let inner = 0;
      for (let k = from + 1; k < to; k++) if (punctBefore(k)) inner++;
      const edge = to === groups.length || punctBefore(to) || wholeExc(right, part) ? 0 : 1;
      if (!best || score > best.score || (score === best.score && (inner < best.inner || (inner === best.inner && edge < best.edge)))) {
        best = { part, score, inner, edge };
      }
    }
  }
  if (best && best.score > wholeBest) {
    span.digits = best.part;
    span.start = best.part[0].at;
    span.end = best.part[best.part.length - 1].at + best.part[best.part.length - 1].len;
  }
}

function digitSpans(s: string): Span[] {
  const { digits, phone } = scan(s);
  const spans: Span[] = [];
  let cur: Span | null = null;
  let lastCol = -Infinity;
  let lastRun = -1;
  for (let d = 0; d < digits.length; d++) {
    if (!phone[d]) continue;
    const p = digits[d];
    // Кусок — одна цепочка; цепочки, склеенные через слово (link), — один кусок вместе со словом.
    if (cur && ((p.run === lastRun && p.col - lastCol < PHONE_WINDOW) || (p.link && p.run === lastRun + 1))) {
      cur.end = p.at + p.len;
      if (cur.digits[cur.digits.length - 1] !== p) cur.digits.push(p);
    } else {
      cur = { start: p.at, end: p.at + p.len, digits: [p] };
      spans.push(cur);
    }
    lastCol = p.col;
    lastRun = p.run;
  }
  // Кусок из одних «•» (уже закрытый номер, «t.me/•••••») не трогаем: закрывать в нём нечего.
  for (let k = spans.length - 1; k >= 0; k--) if (!spans[k].digits.some((d) => d.real)) spans.splice(k, 1);
  for (const span of spans) {
    // «•» по краям срезаются всегда (иначе кусок «+992… @•••••» считался бы уже закрытым — живое падение
    // customer-actions-postgres 30.11.2026); номер с «+» впереди — международный, код страны не срезается.
    dropMaskEdges(span);
    let k = span.start - 1;
    while (k >= 0 && k >= span.start - 3 && (s[k] === " " || s[k] === "(")) k--;
    if (!(k >= 0 && (s[k] === "+" || s[k] === "＋"))) trimToPhone(span, s);
  }
  for (const span of spans) {
    // Плюс перед номером (через пробел или скобку) — часть номера.
    let k = span.start - 1;
    while (k >= 0 && k >= span.start - 3 && /[\s(]/u.test(s[k])) k--;
    if (k >= 0 && (s[k] === "+" || s[k] === "＋")) span.start = k;
    // Скобка кода прямо перед номером «(37) 221-45-67» — тоже его часть.
    else if (span.start > 0 && (s[span.start - 1] === "(" || s[span.start - 1] === "（")) span.start--;
    // Хвост знака цифры-эмодзи (FE0F, 20E3) — тоже часть номера.
    while (span.end < s.length && RE_ZERO_WIDTH.test(s[span.end])) span.end++;
  }
  return spans;
}

/** Все куски номера: цифрами, словами и ИЗВЕСТНЫЕ номера собственников; пересекающиеся сливаются в один. */
function phoneSpans(s: string): Span[] {
  const spans = digitSpans(s);
  const words: Array<{ start: number; end: number; digits: string }> = wordNumberSpans(s);
  // известные номера собственников всей базы (setKnownOwnerPhones) — вторая сетка в КАЖДОЙ маске:
  // группа Telegram, личка без права, проверка «есть ли номер». «Хозяин: Рустам, 105-31-03-48» без метки рядом.
  if (KNOWN_OWNER_KEYS.size) for (const [a, b, digits] of knownRangesBySet(s, KNOWN_OWNER_KEYS)) words.push({ start: a, end: b, digits });
  if (!words.length) return spans;
  const all: Span[] = [...spans, ...words.map((w) => ({ start: w.start, end: w.end, digits: [] as DigitPos[], words: w.digits }))];
  all.sort((x, y) => x.start - y.start);
  const out: Span[] = [];
  for (const span of all) {
    const last = out[out.length - 1];
    if (last && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      last.words = spanDigits(last) + spanDigits(span);
      last.digits = [];
      continue;
    }
    out.push(span);
  }
  return out;
}

/** Цифры куска (для словесного — продиктованные словами). */
function spanDigits(span: Span): string {
  return span.words ?? span.digits.filter((d) => d.real).map((d) => d.value).join("");
}
/** Теги внутри закрытого куска сохраняются (HTML Telegram не ломается), текст — нет. */
function keepTags(segment: string): string {
  return (segment.match(/<[a-zA-Z/!][^<>]{0,300}>/g) ?? []).join("");
}

function applyMask(text: string, render: (span: Span) => string): string {
  const head = hideContacts(text.length > PHONE_SCAN_LIMIT ? text.slice(0, PHONE_SCAN_LIMIT) : text);
  const tail = text.length > PHONE_SCAN_LIMIT ? text.slice(PHONE_SCAN_LIMIT) : "";
  let out = "";
  let pos = 0;
  for (const span of phoneSpans(head)) {
    out += head.slice(pos, span.start) + render(span) + keepTags(head.slice(span.start, span.end));
    pos = span.end;
  }
  out += head.slice(pos);
  // Хвост сверх предела не разбираем: с цифрами — закрыт целиком.
  if (tail) out += tailHasDigits(tail) ? ` ${HIDDEN_TEXT}` : tail;
  return out;
}

function tailHasDigits(tail: string): boolean {
  return /[\p{Nd}•]/u.test(tail);
}

// ───────────────────────────── контакты (ник, ссылка) ─────────────────────────────

const TG_LINK = /\b(?:https?:\/\/)?(?:t(?:elegram)?\.me)\/\+?[a-zA-Z0-9_]{3,32}\b/gi;
const WA_LINK = /\b(?:https?:\/\/)?wa\.me\/\+?\d{6,15}\b/gi;
const MENTION = /(?<![\w@.])@[a-zA-Z0-9_]{3,32}\b/g;

function hideContacts(text: string): string {
  return text
    .replace(TG_LINK, `t.me/${GROUP_PHONE_PLACEHOLDER}`)
    .replace(WA_LINK, `wa.me/${GROUP_PHONE_PLACEHOLDER}`)
    .replace(MENTION, `@${GROUP_PHONE_PLACEHOLDER}`);
}

// ───────────────────────────── публичное ─────────────────────────────

/**
 * Где в тексте номера (для своих масок рядом — например, «кроме середины» в CRM).
 * `likelyOnly` — только то, что само похоже на номер (вид номера, метка рядом, цифры словами, известный номер):
 * для имён и журнала ошибок, где короткие id и метки времени («Клиент 1234567», «сбой 18079822») — не номер,
 * а потеря их ломает поиск причины. Свободный текст, группа и выход наружу идут без него.
 */
export function findPhoneSpans(text: string, options: { likelyOnly?: boolean } = {}): Array<{ start: number; end: number; digits: string }> {
  if (!text) return [];
  const spans = phoneSpans(text.slice(0, PHONE_SCAN_LIMIT));
  const kept = options.likelyOnly
    ? spans.filter((s) => s.words !== undefined || s.digits.some((d) => d.labeled) || isPhoneLikeDigits(spanDigits(s)))
    : spans;
  return kept.map((s) => ({ start: s.start, end: s.end, digits: spanDigits(s) }));
}

/** Есть ли в тексте номер (или ник / ссылка-контакт). Слой 3: проверка готового текста. */
export function textHasPhone(text: string | null | undefined): boolean {
  if (!text) return false;
  if (text.length > PHONE_SCAN_LIMIT && tailHasDigits(text.slice(PHONE_SCAN_LIMIT))) return true;
  const head = text.slice(0, PHONE_SCAN_LIMIT);
  if (hideContacts(head) !== head) return true;
  return phoneSpans(head).length > 0;
}

/** Группа: номер, ник и ссылка-контакт закрыты целиком. */
export function hidePhonesCompletely(text: string): string {
  if (!text) return text;
  return applyMask(text, () => GROUP_PHONE_PLACEHOLDER);
}

/** Личка без права: видны только последние PRIVATE_VISIBLE_DIGITS цифры номера. */
function maskSpanPrivate(span: Span): string {
  const positions = span.digits;
  // Номер словами («девять три пять…») — закрыт целиком: хвост из слов не показать.
  if (span.words !== undefined) return MASK.repeat(6);
  // Кусок номера, разорванного словом («93 позвоните 123 45 67»), закрыт целиком: хвост — только у полного.
  if (positions.filter((d) => d.real).length < PHONE_MIN_DIGITS) return MASK.repeat(Math.max(positions.length, 3));
  const tail = positions.slice(-PRIVATE_VISIBLE_DIGITS).map((d) => (d.real ? d.value : MASK)).join("");
  return MASK.repeat(Math.max(positions.length - PRIVATE_VISIBLE_DIGITS, 6)) + tail;
}

/**
 * ЕДИНАЯ ФУНКЦИЯ: номер в тексте для этого зрителя.
 * Группа — номеров ноль; личка — по праву зрителя (без права — последние три цифры, ник и ссылка закрыты).
 */
export function maskPhonesInText<T extends string | null | undefined>(text: T, options: PhoneMaskOptions): T {
  if (typeof text !== "string" || !text) return text;
  if (options.context === "group") return hidePhonesCompletely(text) as T;
  if (options.viewerCanSee) return text;
  return applyMask(text, maskSpanPrivate) as T;
}

/** Номер (и только номер, без ников) заменяется метой: журналы, цитаты, образцы ответов. */
export function replacePhonesInText(text: string, replacement: string): string {
  if (!text) return text;
  const head = text.length > PHONE_SCAN_LIMIT ? text.slice(0, PHONE_SCAN_LIMIT) : text;
  let out = "";
  let pos = 0;
  for (const span of phoneSpans(head)) {
    out += head.slice(pos, span.start) + replacement + keepTags(head.slice(span.start, span.end));
    pos = span.end;
  }
  out += head.slice(pos);
  const tail = text.slice(head.length);
  return out + (tail && tailHasDigits(tail) ? ` ${HIDDEN_TEXT}` : tail);
}

/**
 * Слово-метка номера, оставшееся без номера («хозяин », «Тел:»), уходит вместе с заглушкой `marker`:
 * в тексте, откуда номер вырезан совсем (сайт, карточка), пустая метка ни к чему.
 */
export function dropBarePhoneLabels(text: string, marker: string): string {
  if (!text.includes(marker)) return text;
  const m = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(String.raw`(?<!\p{L})${PHONE_LABEL_WORD}(?!\p{L})[\s:.\-–—]{0,3}(?=${m})`, "giu"), "");
}

/** Номер убран из текста совсем, вместе с пустой меткой: поля карточки объекта. */
export function removePhonesFromText(text: string): string {
  if (!text) return text;
  const marker = "\u0001";
  const out = replacePhonesInText(text, marker);
  if (out === text) return text;
  return dropBarePhoneLabels(out, marker)
    .replaceAll(marker, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.;:])/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/gu, "$1")
    .replace(/^[\s,;:.]+|[\s,;:]+$/gu, "");
}

// ───────────────────────────── известный номер (вторая сетка) ─────────────────────────────

/**
 * Номера из поля контакта собственника («Рустам +992 019-13-05-43, 2-й: 11 467 20 01») — по девять последних
 * цифр каждого (или все, если их 7–8). Поле режется по запятой, «;», «/» и переносу: соседние номера не склеиваются.
 */
export function knownPhoneDigits(contact: string | null | undefined): string[] {
  if (!contact) return [];
  const out = new Set<string>();
  for (const chunk of contact.split(/[,;\n/]+/u)) {
    for (const m of chunk.matchAll(/\d(?:[\s().\-‐-―]{0,3}\d)*/gu)) {
      const d = m[0].replace(/\D/gu, "");
      if (d.length >= PHONE_MIN_DIGITS) out.add(d.length > 9 ? d.slice(-9) : d);
    }
  }
  return [...out];
}

/**
 * ВТОРАЯ СЕТКА: ИЗВЕСТНЫЙ номер собственника (контакт из карточки) убирается из текста при ЛЮБЫХ
 * разделителях между цифрами («019.13.05.43», «0 1 9 1 3 0 5 4 3», «019;130;543», «019 — 130 — 543»,
 * «+992 (019) 130-543»). Детектор выше угадывает номер по виду и может промолчать о коде на 0/1/2, похожем
 * на дату; здесь угадывать нечего — цифры известны. Между цифрами — только знаки (не буквы), до четырёх подряд.
 * Соседние цифры (цена, этаж) остаются: заменяются ровно цифры номера (и «+992» перед ними).
 */
export function replaceKnownPhones(text: string, contact: string | null | undefined, replacement: string): string {
  if (!text) return text;
  const cuts = knownPhoneRanges(text, contact);
  if (!cuts.length) return text;
  let out = "";
  let at = 0;
  for (const [a, b] of cuts) {
    if (b <= at) continue;
    out += text.slice(at, Math.max(at, a)) + (a >= at ? replacement : "");
    at = b;
  }
  return out + text.slice(at);
}

/** Где в тексте цифры известного номера (с «+992» перед ними) — по возрастанию начала. */
export function knownPhoneRanges(text: string, contact: string | null | undefined): Array<[number, number]> {
  if (!text) return [];
  const keys = new Set(knownPhoneDigits(contact));
  if (!keys.size) return [];
  return knownRangesBySet(text, keys).map(([a, b]) => [a, b] as [number, number]);
}

/**
 * ИЗВЕСТНЫЕ НОМЕРА СОБСТВЕННИКОВ ВСЕЙ БАЗЫ. Вторая сетка в каждой маске (phoneSpans): номер из
 * карточки ловится в любом тексте — группа Telegram, ответ бота, превью — даже без метки и при виде, который
 * детектор сам не отнёс к номерам. Заполняет lib/knownOwnerPhones.ts (база, раз в несколько минут
 * и при записи карточки); номера сотрудников и агентства туда не попадают. Пусто — работает один детектор.
 */
const KNOWN_OWNER_KEYS = new Set<string>();

export function setKnownOwnerPhones(contacts: Iterable<string | null | undefined>, exclude: Iterable<string> = []): number {
  const skip = new Set<string>();
  for (const e of exclude) for (const k of knownPhoneDigits(e)) skip.add(k);
  KNOWN_OWNER_KEYS.clear();
  for (const c of contacts) for (const k of knownPhoneDigits(c)) if (!skip.has(k)) KNOWN_OWNER_KEYS.add(k);
  return KNOWN_OWNER_KEYS.size;
}

/** Только известные номера собственников базы (без детектора): строка концовки агента в подписи. */
export function replaceKnownOwnerPhones(text: string, replacement: string): string {
  const cuts = knownRangesBySet(text, KNOWN_OWNER_KEYS);
  if (!cuts.length) return text;
  let out = "";
  let at = 0;
  for (const [a, b] of cuts) {
    if (a < at) { at = Math.max(at, b); continue; }
    out += text.slice(at, a) + replacement;
    at = b;
  }
  return out + text.slice(at);
}

/** Номер новой/изменённой карточки — сразу, не дожидаясь следующего обновления списка. */
export function addKnownOwnerPhone(contact: string | null | undefined): void {
  for (const k of knownPhoneDigits(contact)) KNOWN_OWNER_KEYS.add(k);
}

function knownRangesBySet(text: string, keys: ReadonlySet<string>): Array<[number, number, string]> {
  if (!text || !keys.size) return [];
  const lengths = [...new Set([...keys].map((k) => k.length))].sort((x, y) => y - x);
  const pos: Array<{ at: number; len: number; v: string }> = [];
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const len = ch.length;
    if (RE_ND.test(ch)) pos.push({ at: i, len, v: digitValue(ch, cp) });
    i += len;
  }
  const cuts: Array<[number, number, string]> = [];
  for (let r = 0; r < pos.length; ) {
    let e = r;
    while (e + 1 < pos.length) {
      const gap = text.slice(pos[e].at + pos[e].len, pos[e + 1].at);
      if (gap.length > 4 || /[\p{L}]/u.test(gap)) break;
      e++;
    }
    const run = pos.slice(r, e + 1).map((p) => p.v).join("");
    for (let idx = 0; idx < run.length; ) {
      const L = lengths.find((n) => idx + n <= run.length && keys.has(run.slice(idx, idx + n)));
      if (L === undefined) { idx++; continue; }
      let first = r + idx;
      const last = r + idx + L - 1;
      if (idx >= 3 && run.slice(idx - 3, idx) === "992") first -= 3;
      let start = pos[first].at;
      let k = start - 1;
      while (k >= 0 && k >= start - 3 && (text[k] === " " || text[k] === "(")) k--;
      if (k >= 0 && (text[k] === "+" || text[k] === "＋")) start = k;
      cuts.push([start, pos[last].at + pos[last].len, run.slice(idx, idx + L)]);
      idx += L;
    }
    r = e + 1;
  }
  return cuts.sort((x, y) => x[0] - y[0]);
}

/** Прежнее имя единой функции — оставлено для вызовов по коду. */
export const maskPhonesForViewer = maskPhonesInText;

/** HTML (сообщения Telegram): теги не считаются и не портятся, номер через тег ловится целиком. */
export function maskPhonesInHtmlForViewer(html: string, options: PhoneMaskOptions): string {
  return maskPhonesInText(html, options);
}

/** Где идёт разговор помощника: только явная группа Telegram считается группой. */
export function phoneMaskContextOf(surface: string | undefined): PhoneMaskContext {
  return surface === "telegram-group" ? "group" : "private";
}

/**
 * СЛОЙ 1. ТЕКСТ ОБЪЕКТА (название, адрес, ориентир, описание, заметки) ДЛЯ ЭТОГО ЗРИТЕЛЯ.
 * Номер в таком тексте почти всегда — собственника, право то же, что у `ownerContact`:
 * `properties.viewOwners` (lib/ownerContact.ts). С правом в личке — текст как есть.
 * В группе и без права — текст уходит, только если детектор чист; иначе «[текст скрыт]»
 * целиком, не по кускам (кусок с остатком номера — та же утечка).
 */
export function propertyTextFor<T extends string | null | undefined>(
  text: T,
  viewer: { surface?: string; permissions?: ReadonlySet<string> | Set<string> },
): T {
  if (typeof text !== "string" || !text) return text;
  const group = phoneMaskContextOf(viewer.surface) === "group";
  if (!group && (viewer.permissions?.has("properties.viewOwners") ?? false)) return text;
  return (textHasPhone(text) ? HIDDEN_TEXT : text) as T;
}

/** Уведомление (пуш, лента, Telegram сотруднику) получателю БЕЗ права на номер. */
export function maskPhonesForUnprivileged(text: string): string {
  return maskPhonesInText(text, { context: "private", viewerCanSee: false });
}

/** Ключи, где лежат служебные значения (id, токены, ссылки CRM), а не текст для людей. */
const SERVICE_KEY = /(?:^id$|Id$|Ids$|^token$|Token$|^url$|Url$|^href$|^path$|Path$|^key$|Key$|^sha\d*$|Hash$)/u;

/**
 * Результат инструмента для ОБЩЕЙ группы: любой строковый лист ответа — маской группы.
 * Одна точка на все инструменты (ai/assistant.ts → runAuditedTool).
 */
export function hidePhonesDeep(value: unknown, key = ""): unknown {
  if (typeof value === "string") return SERVICE_KEY.test(key) ? value : hidePhonesCompletely(value);
  if (Array.isArray(value)) return value.map((item) => hidePhonesDeep(item, key));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, hidePhonesDeep(v, k)]));
  }
  return value;
}
