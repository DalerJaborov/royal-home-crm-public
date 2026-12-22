import { BW, EW } from "../../ai/wordBoundary.js";
import { cosineSimilarity } from "../../ai/embeddings.js";
import { textHasPhone } from "../phoneTextMask.js";
import { humanizeAssistantText } from "../../telegram/assistantHumanText.js";

/**
 * «ЖИЗНЬ ШАБНАМ» — ПРОВЕРКИ КОДОМ ПЕРЕД ОТПРАВКОЙ (29.11.2026, docs/shabnam/LIFE-2026-11-29.md).
 *
 * Модель решает, что и как сказать; код не даёт сказать неправду и лишнее. Все функции чистые: их проверяют
 * тесты нарочной поломкой (tests/shabnam-life-checks.test.ts).
 */

/** Её своё сообщение длиннее не бывает: это реплика коллеги, а не отчёт. Аналитика — карточкой. */
export const LIFE_TEXT_MAX = 1200;
/** Похожесть по смыслу с последними своими: выше — повтор (ОЦЕНКА, подбирается по журналу репетиции). */
export const LIFE_REPEAT_SIMILARITY = 0.9;

/** Числа из текста: «18», «1 200», «4,5», «50 000». Номер объекта «ОБ-55» тоже число и тоже проверяется. */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\d[\d\s ]*(?:[.,]\d+)?/gu)) {
    const raw = m[0].trim().replace(/[\s ]+$/u, "");
    // «1 200» — одно число; «7 показов, 5 сделок» разделяет не пробел, а слово.
    const parts = /^\d{1,3}(?:[\s ]\d{3})+(?:[.,]\d+)?$/u.test(raw) ? [raw] : raw.split(/[\s ]+/u);
    for (const part of parts) {
      const n = part.replace(/[\s ]/gu, "").replace(",", ".");
      if (n) out.push(String(Number(n)));
    }
  }
  return out;
}

/**
 * ЦИФРЫ ТОЛЬКО ИЗ ТОГО, ЧТО ЕЙ ПОКАЗАЛИ (владелец: «цифры только из базы»). Каждое число её текста обязано
 * встретиться в сырье (лента группы, события CRM, память). Иначе — выдумано, и сообщение не уходит.
 * Возвращает числа, которых в сырье нет (пусто — можно).
 */
export function unknownNumbers(text: string, shown: string): string[] {
  const source = numbersSourceOf(shown);
  // Числа, написанные в ленте словами («семь показов»), тоже разрешены.
  const allowed = new Set([...numbersIn(source), ...numbersInWords(source)]);
  return [...new Set([...numbersIn(text), ...numbersInWords(text)])].filter((n) => !allowed.has(n));
}

/**
 * Откуда можно брать цифры (ревью 29.11.2026): только тела сообщений, сводка CRM, ролики, подсказки. Метки ленты в
 * НАЧАЛЕ строки («#123 2026-11-29 14:07 Имя:», «2026-11-29 14:07 [text]», «Сейчас: …») и хвосты «Участник 457» — не
 * данные: иначе «7 показов и 30 звонков, 14 клиентов» проходило по часам и минутам. Время и даты ВНУТРИ сообщений —
 * данные (третье ревью: «Показ в 12:30» она должна суметь повторить), их не трогаем.
 */
export function numbersSourceOf(feedText: string): string {
  return feedText
    .split("\n")
    .map((line) => line
      .replace(/^(?:Сейчас:\s*)?(?:#\d+\s+)?(?:(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}\.\d{1,2}\.\d{2,4}(?:,?\s*\d{1,2}:\d{2})?)\s*)?/u, "")
      .replace(/Участник\s+\d+/gu, " "))
    .join("\n");
}

/**
 * Числа словами (ревью 29.11.2026, третье ревью — по корням и падежам): «пятьсот тысяч», «больше двадцати звонков»,
 * «около тридцати», «семеро», «пятерых», «дюжина», «полтора», «десяток», «сотня»; таджикский — «панҷ ҳазор»,
 * склейки «панҷсад» (500), «бисту панҷ» (25, связка «-у»), счётное «-то» («панҷто»). «пол», «ним», «ярим» —
 * половина следующего множителя.
 */
type NumWord = { value: number; kind: "unit" | "teen" | "ten" | "hundred" };
const RU_STEMS: Array<[RegExp, NumWord]> = [
  // Сначала сотни, десятки и -надцать, потом единицы: «пятьсот» не должно читаться как «пять».
  [/^(?:двест|двухсот|двумстам|двумястам)\p{L}*$/u, { value: 200, kind: "hundred" }],
  [/^(?:трист|трехсот|тремстам|тремястам)\p{L}*$/u, { value: 300, kind: "hundred" }],
  [/^(?:четырест|четырехсот|четыремстам|четырьмястам)\p{L}*$/u, { value: 400, kind: "hundred" }],
  [/^(?:пятьсот|пятисот|пятистам|пятьюстам)\p{L}*$/u, { value: 500, kind: "hundred" }],
  [/^(?:шестьсот|шестисот|шестистам|шестьюстам)\p{L}*$/u, { value: 600, kind: "hundred" }],
  [/^(?:семьсот|семисот|семистам|семьюстам)\p{L}*$/u, { value: 700, kind: "hundred" }],
  [/^(?:восемьсот|восьмисот|восьмистам|восемьюстам)\p{L}*$/u, { value: 800, kind: "hundred" }],
  [/^(?:девятьсот|девятисот|девятистам|девятьюстам)\p{L}*$/u, { value: 900, kind: "hundred" }],
  [/^полтораст\p{L}*$/u, { value: 150, kind: "hundred" }],
  [/^(?:сто|ста|сотня|сотни|сотне|сотню|сотней|сотен|сотнями|сотнях)$/u, { value: 100, kind: "hundred" }],
  [/^одиннадцат\p{L}*$/u, { value: 11, kind: "teen" }],
  [/^двенадцат\p{L}*$/u, { value: 12, kind: "teen" }],
  [/^тринадцат\p{L}*$/u, { value: 13, kind: "teen" }],
  [/^четырнадцат\p{L}*$/u, { value: 14, kind: "teen" }],
  [/^пятнадцат\p{L}*$/u, { value: 15, kind: "teen" }],
  [/^шестнадцат\p{L}*$/u, { value: 16, kind: "teen" }],
  [/^семнадцат\p{L}*$/u, { value: 17, kind: "teen" }],
  [/^восемнадцат\p{L}*$/u, { value: 18, kind: "teen" }],
  [/^девятнадцат\p{L}*$/u, { value: 19, kind: "teen" }],
  [/^дюжин\p{L}*$/u, { value: 12, kind: "teen" }],
  [/^двадцат\p{L}*$/u, { value: 20, kind: "ten" }],
  [/^тридцат\p{L}*$/u, { value: 30, kind: "ten" }],
  [/^(?:сорок|сорока)$/u, { value: 40, kind: "ten" }],
  [/^(?:пятьдесят|пятидесят\p{L}*|пятьюдесят\p{L}*)$/u, { value: 50, kind: "ten" }],
  [/^(?:шестьдесят|шестидесят\p{L}*|шестьюдесят\p{L}*)$/u, { value: 60, kind: "ten" }],
  [/^(?:семьдесят|семидесят\p{L}*|семьюдесят\p{L}*)$/u, { value: 70, kind: "ten" }],
  [/^(?:восемьдесят|восьмидесят\p{L}*|восемьюдесят\p{L}*)$/u, { value: 80, kind: "ten" }],
  [/^(?:девяносто|девяноста)$/u, { value: 90, kind: "ten" }],
  [/^(?:десять|десяти|десятью|десятеро|десятерых|десяток|десятка|десятки|десятку|десятком|десятков)$/u, { value: 10, kind: "unit" }],
  [/^(?:один|одна|одно|одного|одной|одному|одним|одном|одну)$/u, { value: 1, kind: "unit" }],
  [/^(?:два|две|двух|двум|двумя|двое|двоих|двоим)$/u, { value: 2, kind: "unit" }],
  [/^(?:три|трех|трем|тремя|трое|троих|троим)$/u, { value: 3, kind: "unit" }],
  [/^(?:четыре|четырех|четырем|четырьмя|четверо|четверых|четверым)$/u, { value: 4, kind: "unit" }],
  [/^(?:пять|пяти|пятью|пятеро|пятерых|пятерым)$/u, { value: 5, kind: "unit" }],
  [/^(?:шесть|шести|шестью|шестеро|шестерых|шестерым)$/u, { value: 6, kind: "unit" }],
  [/^(?:семь|семи|семеро|семерых|семерым)$/u, { value: 7, kind: "unit" }],
  [/^(?:восемь|восьми|восемью|восьмеро|восьмерых)$/u, { value: 8, kind: "unit" }],
  [/^(?:девять|девяти|девятью|девятеро|девятерых)$/u, { value: 9, kind: "unit" }],
  [/^(?:полтора|полторы|полутора)$/u, { value: 1.5, kind: "unit" }],
];
const TJ_UNITS: Record<string, number> = {
  як: 1, ду: 2, се: 3, чор: 4, панҷ: 5, панч: 5, шаш: 6, ҳафт: 7, хафт: 7, ҳашт: 8, хашт: 8, нӯҳ: 9, нух: 9,
};
const TJ_WORDS: Record<string, NumWord> = {
  даҳ: { value: 10, kind: "unit" }, дах: { value: 10, kind: "unit" },
  ёздаҳ: { value: 11, kind: "teen" }, дувоздаҳ: { value: 12, kind: "teen" }, сенздаҳ: { value: 13, kind: "teen" },
  чордаҳ: { value: 14, kind: "teen" }, понздаҳ: { value: 15, kind: "teen" }, шонздаҳ: { value: 16, kind: "teen" },
  ҳабдаҳ: { value: 17, kind: "teen" }, ҳаждаҳ: { value: 18, kind: "teen" }, нуздаҳ: { value: 19, kind: "teen" },
  бист: { value: 20, kind: "ten" }, сӣ: { value: 30, kind: "ten" }, си: { value: 30, kind: "ten" }, чил: { value: 40, kind: "ten" },
  панҷоҳ: { value: 50, kind: "ten" }, панчох: { value: 50, kind: "ten" }, шаст: { value: 60, kind: "ten" },
  ҳафтод: { value: 70, kind: "ten" }, хафтод: { value: 70, kind: "ten" }, ҳаштод: { value: 80, kind: "ten" },
  хаштод: { value: 80, kind: "ten" }, навад: { value: 90, kind: "ten" }, сад: { value: 100, kind: "hundred" },
};
function tajikWord(w: string): NumWord | null {
  if (w in TJ_UNITS) return { value: TJ_UNITS[w]!, kind: "unit" };
  if (w in TJ_WORDS) return TJ_WORDS[w]!;
  // Склейка «панҷсад», «дусад», «ҳафтсад» — единица × 100.
  const hundred = /^(\p{L}+?)сад$/u.exec(w);
  if (hundred && hundred[1]! in TJ_UNITS) return { value: TJ_UNITS[hundred[1]!]! * 100, kind: "hundred" };
  return null;
}
function numberWord(raw: string): NumWord | null {
  for (const [re, nw] of RU_STEMS) if (re.test(raw)) return nw;
  // Таджикский: связка «-у» («бисту панҷ», «саду бист») и счётное «-то/-тои» («панҷто») снимаются, если без них — число.
  const noCounter = raw.replace(/(?:тои|то|та)$/u, "");
  for (const w of [raw, noCounter, raw.replace(/у$/u, ""), noCounter.replace(/у$/u, "")]) {
    if (!w) continue;
    const found = tajikWord(w);
    if (found) return found;
  }
  return null;
}
function multiplierOf(w: string): number | null {
  if (/^(?:тысяч\p{L}*|тыс|ҳазор\p{L}*|хазор\p{L}*)$/u.test(w)) return 1_000;
  if (/^(?:миллион\p{L}*|млн)$/u.test(w)) return 1_000_000;
  if (/^(?:миллиард\p{L}*|млрд)$/u.test(w)) return 1_000_000_000;
  return null;
}
const HALF = /^(?:пол|ним|ярим)$/u;
export function numbersInWords(text: string): string[] {
  const words = text.toLowerCase().replace(/ё/gu, "е").split(/[^\p{L}]+/u).filter(Boolean)
    // «полмиллиона», «полтысячи» — одним словом.
    .flatMap((w) => /^пол(?=миллион|тысяч)/u.test(w) ? ["пол", w.slice(3)] : [w]);
  const out: string[] = [];
  let total = 0, chunk = 0, any = false, half = false;
  const flush = () => { if (any) out.push(String(total + chunk)); total = 0; chunk = 0; any = false; half = false; };
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const nw = numberWord(w);
    // «сад» один, без соседних чисел, — «детский сад», а не сто.
    const next = words[i + 1];
    if (nw && w === "сад" && !any && !(next && (numberWord(next) || multiplierOf(next) !== null))) { flush(); continue; }
    if (nw) { chunk += nw.value; any = true; continue; }
    if (HALF.test(w)) { half = true; continue; }
    const mul = multiplierOf(w);
    if (mul !== null) { total += (half && !chunk ? 0.5 : chunk || 1) * mul; chunk = 0; any = true; half = false; continue; }
    flush();
  }
  flush();
  // Один-два — обычная речь («одна мысль», «пару слов»), не данные: такие не проверяем.
  return out.filter((n) => Number(n) > 2);
}

/** Телефон в группу — никогда (последняя линия; дверь проверяет ещё раз). */
export function hasPhone(text: string): boolean {
  // Одна проверка с маской группы (lib/phoneTextMask.ts.11.2026): любые разделители, полумаска «9312••567»,
  // два номера вплотную, номер перед валютой, ник и ссылка t.me / wa.me.
  return textHasPhone(text);
}

const INFORMAL = new RegExp(`${BW}(?:ты|тебе|тебя|тобой|твой|твоя|твоё|твое|твои|твоего|твоей|твоих|ту|туро)${EW}`, "iu");
/**
 * «Ты» без местоимения (охота 22.12.2026: «давай», «слушай» в группе): повелительные формы на «ты». На «вы» — «давайте»,
 * «слушайте», они проходят. Таджикские (бигӯ, кун, бубин…) перенесены сюда из совета дня: одна проверка для «жизни» и совета.
 */
const INFORMAL_IMPERATIVE = new RegExp(`${BW}(?:давай|слушай|смотри|послушай|посмотри|глянь|представь|прикинь|знаешь|понимаешь|скажи|подумай|запомни|держись|бигӯ|бигу|кун|бикун|бубин|бибин|биё|бирав|бидеҳ|бидех|бигир|бинавис|бифиристод)${EW}`, "iu");

/**
 * Чистка её текста: тире и штампы — общей функцией (assistantHumanText.ts), без ссылок, на «вы»/«шумо».
 * Свободу оформления (длина, абзацы, смайлики) не трогаем: решение владельца 29.11.
 */
export function cleanLifeText(raw: string): { text: string } | { blocked: string } {
  const text = humanizeAssistantText((raw ?? "").trim()).replace(/\s*[—–]\s*/gu, ", ").trim();
  if (!text) return { blocked: "empty" };
  if (text.length > LIFE_TEXT_MAX) return { blocked: "too-long" };
  if (/https?:\/\/|www\.|t\.me\//iu.test(text)) return { blocked: "link" };
  if (hasPhone(text)) return { blocked: "phone" };
  if (INFORMAL.test(text) || INFORMAL_IMPERATIVE.test(text)) return { blocked: "informal" };
  return { text };
}

/** Первые три слова — как «отпечаток» начала. */
export function openingOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").split(/\s+/u).filter(Boolean).slice(0, 3).join(" ");
}

/** Начало совпадает с одним из последних своих — повтор формы (владелец: «никаких шаблонных вступлений»). */
export function repeatsOpening(text: string, recent: readonly string[]): boolean {
  const own = openingOf(text);
  if (own.split(" ").length < 3) return false;
  return recent.some((r) => openingOf(r) === own);
}

/** Самая большая похожесть по смыслу с последними своими. */
export function maxSimilarity(vector: number[] | null, recent: ReadonlyArray<number[]>): number {
  if (!vector?.length) return 0;
  let best = 0;
  for (const v of recent) if (v.length) best = Math.max(best, cosineSimilarity(vector, v));
  return best;
}

/**
 * ЧЕГО ОНА НЕ ЗАПОМИНАЕТ НИКОГДА (владелец 29.11: «без здоровья и семейных тайн»): здоровье, беременность, смерть,
 * семья и родня, вера, политика, долги и зарплата. Запись отклоняется целиком до сохранения.
 *
 * Два списка (третье ревью 29.11.2026). ЛИЧНАЯ память (о сотруднике, шутки, дневник, вкусы) — широкий: любое слово
 * о болезни, родне, вере, деньгах человека. РАБОЧАЯ память (клиент, объект, обещание, событие) — узкий: только то, что
 * не бывает рабочим («умер», «диагноз», «беременна», «мечеть», «долги»). Иначе «сломался кондиционер», «давление на
 * цену», «зарплата 5000» (бюджет клиента) и «рядом детский сад» резались бы из рабочих заметок.
 * Память включена по умолчанию (shabnamLifeMemoryEnabled DEFAULT true), поэтому личный список шире, а не уже.
 */
// Короткие корни — целым словом (BW/EW: \b по кириллице молчит), чтобы «долго ищет», «умеренная цена», «народы»,
// «выборка» не блокировали безобидное. Длинные характерные корни — где угодно в слове.
const word = (words: string) => new RegExp(`${BW}(?:${words})${EW}`, "iu");

/** Не бывает рабочим ни для кого: смерть, тяжёлая болезнь, беременность, вера, политика, развод, долги. */
const ALWAYS_STOP = [
  /умерл|умира|смерт|скончал|погиб|похорон|вафот|таъзия/iu,
  word("умер|мурд|мурдааст|мурдаст|покойный|покойная|покойного|покойной|покойник"),
  /диагноз|онколог|инсульт|инфаркт|выкидыш|химиотерап|беремен|ҳомила|хомила/iu,
  /исламск|христиан|мусульман|масҷид|масчид|церкв|церковь|намаз|намоз|молитв|коран|қуръон|религи/iu,
  word("мечеть|мечети|мечетью|мечетей"),
  /развод|разв[её]л|талоқ|қарз|карз/iu,
  word("измена|изменяет|изменил мне|изменила мне|долг|долги|долгов|долгу|долга|долгами|долгах"),
];
/** Только для личной памяти: всё бытовое о здоровье, деньгах, взглядах человека. */
const PERSONAL_STOP = [
  /боле[еюяй]|болез|болен|больн|болит|врач|лекарств|лечени|лечит|операци|бемор|духтур|родила/iu,
  word("роды|родах|родов"),
  /забол|прихвор|температур|касал|простуд|грипп|аллерги|давлени|перелом|сломал|травм|дард|госпитал|беморхона/iu,
  /ковид|covid|коронавирус|инвалид|психиатр|психолог|депресс|диабет|ждёт\s+ребёнка|ждет\s+ребенка|в\s+положении|декрет/iu,
  word("рак|рака|раком|раке"),
  /ссор|скандал|жена ушла|муж ушёл|муж ушел|ҷанҷол|чанчол|политик|президент/iu,
  word("выборы|выборах|партия|партии"),
  /кредит|зарплат|оклад|штраф|маош|ҷарима|чарима|ипотек/iu,
  word("аванс|аванса"),
];
/**
 * Семья и родня как категория не хранится вовсе — для личных воспоминаний (о сотруднике, шутки, дневник, вкусы). Про
 * клиента «семья с двумя детьми ищет трёшку» — рабочая потребность, её не режем.
 */
const FAMILY_STOP = [
  /семь[яеиюё]|семейн|родственник|родител|родн(?:я|и|ю|ей)|свекр|свекров|тёщ|тещ|оила|хонавод|падару\s*модар/iu,
  word("муж|мужа|мужу|мужем|жена|жены|жене|женой"),
  // Таджикские родственники с притяжательными и падежными окончаниями: «бобояш», «амакаш», «занам», «холаи».
  new RegExp(`${BW}(?:зан|шавҳар|шавхар|ҳамсар|хамсар|бобо|амак|хола|тағо|таго|набера|келин|домод)(?:и|ӣ|аш|яш|ам|ям|ат|ят|ашон|ямон|амон|ҳо|хо|ро|он){0,2}${EW}`, "iu"),
  /ребён|ребен|сестр|свадьб|женит|замуж|развед|писар|духтар|фарзанд|модар|падар|бародар|хоҳар|хохар|арӯсӣ|аруси|хонадор/iu,
  /внук|внучк|дедушк|бабушк|невестк/iu,
  word("сын|сына|сыну|сыном|сыновья|дочь|дочка|дочки|дочку|дочери|дети|детей|детьми|мама|мамы|маме|мамой|папа|папы|папе|папой|отец|отца|отцу|мать|матери|брат|брата|брату|братом|тӯй|туй|тётя|тёти|тёте|тётю|тетя|тети|тете|тетю|дядя|дяди|дяде|дядю|зять|зятя|зятю|дед|деда|бабка"),
];
export const PERSONAL_KINDS_FOR_FILTER = new Set(["person", "joke", "diary", "taste"]);
export function memoryBlocked(text: string, kind?: string): boolean {
  if (ALWAYS_STOP.some((re) => re.test(text))) return true;
  // Без вида — строже всего: как личная.
  if (kind && !PERSONAL_KINDS_FOR_FILTER.has(kind)) return false;
  return PERSONAL_STOP.some((re) => re.test(text)) || FAMILY_STOP.some((re) => re.test(text));
}
