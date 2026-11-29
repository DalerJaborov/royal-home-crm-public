import { BW, EW } from "../../ai/wordBoundary.js";
import { cosineSimilarity } from "../../ai/embeddings.js";
import { maskAssistantContacts } from "../assistantContacts.js";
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
  const allowed = new Set(numbersIn(numbersSourceOf(shown)));
  return [...new Set([...numbersIn(text), ...numbersInWords(text)])].filter((n) => !allowed.has(n));
}

/**
 * Откуда можно брать цифры (ревью 29.11.2026): только тела сообщений, сводка CRM, ролики, подсказки. Метки времени и
 * даты строк ленты («30.11.2026 14:07», «2026-11-29»), номера сообщений («#123») и хвосты «Участник 457» — не данные:
 * иначе «7 показов и 30 звонков, 14 клиентов» проходило по часам и минутам.
 */
export function numbersSourceOf(feedText: string): string {
  return feedText
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?/gu, " ")
    .replace(/\d{1,2}\.\d{1,2}\.\d{2,4}(?:,?\s*\d{1,2}:\d{2})?/gu, " ")
    .replace(/(?<![\d.,])\d{1,2}:\d{2}(?![\d])/gu, " ")
    .replace(/#\d+/gu, " ")
    .replace(/Участник\s+\d+/gu, " ");
}

/**
 * Числа словами (ревью 29.11.2026): «пятьсот тысяч», «семь показов», «ярим миллион», «панҷ ҳазор». Простой разбор
 * самых частых форм (единицы, десятки, сотни, тысячи, миллионы; «пол», «ним», «ярим» = половина следующего).
 */
const RU_WORDS: Record<string, number> = {
  ноль: 0, один: 1, одна: 1, одно: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
  десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16,
  семнадцать: 17, восемнадцать: 18, девятнадцать: 19, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50,
  шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90, сто: 100, двести: 200, триста: 300, четыреста: 400,
  пятьсот: 500, шестьсот: 600, семьсот: 700, восемьсот: 800, девятьсот: 900,
  як: 1, ду: 2, се: 3, чор: 4, панҷ: 5, панч: 5, шаш: 6, ҳафт: 7, хафт: 7, ҳашт: 8, хашт: 8, нӯҳ: 9, нух: 9, даҳ: 10, дах: 10,
  бист: 20, сӣ: 30, си: 30, чил: 40, панҷоҳ: 50, панчох: 50, шаст: 60, ҳафтод: 70, хафтод: 70, ҳаштод: 80, хаштод: 80, навад: 90, сад: 100,
};
const MULTIPLIERS: Array<[RegExp, number]> = [[/^(?:тысяч\p{L}*|ҳазор|хазор)$/u, 1_000], [/^(?:миллион\p{L}*|млн)$/u, 1_000_000]];
const HALF = /^(?:пол|ним|ярим)$/u;
export function numbersInWords(text: string): string[] {
  const words = text.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  const out: string[] = [];
  let total = 0, chunk = 0, any = false, half = false;
  const flush = () => { if (any) out.push(String(total + chunk)); total = 0; chunk = 0; any = false; half = false; };
  for (const w of words) {
    if (w in RU_WORDS) { chunk += RU_WORDS[w]!; any = true; continue; }
    if (HALF.test(w)) { half = true; continue; }
    const mul = MULTIPLIERS.find(([re]) => re.test(w));
    if (mul && (any || half)) { total += (half && !any ? 0.5 : chunk || 1) * mul[1]; chunk = 0; any = true; half = false; continue; }
    if (mul && !any) { total += mul[1]; any = true; continue; }
    flush();
  }
  flush();
  // Один-два — обычная речь («одна мысль», «пару слов»), не данные: такие не проверяем.
  return out.filter((n) => Number(n) > 2);
}

/** Телефон в группу — никогда (последняя линия; дверь проверяет ещё раз). */
export function hasPhone(text: string): boolean {
  return /(?:\+?992[\s-]?)?\b\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}\b/u.test(text) || maskAssistantContacts(text) !== text;
}

const INFORMAL = new RegExp(`${BW}(?:ты|тебе|тебя|тобой|твой|твоя|твоё|твое|твои|твоего|твоей|твоих|ту|туро)${EW}`, "iu");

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
  if (INFORMAL.test(text)) return { blocked: "informal" };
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
 * семейные ссоры и развод, вера, политика, долги и зарплата. Запись отклоняется целиком до сохранения.
 */
// Короткие корни — целым словом (BW/EW: \b по кириллице молчит), чтобы «долго ищет», «умеренная цена», «народы»,
// «выборка» не блокировали безобидное. Длинные характерные корни — где угодно в слове.
const word = (words: string) => new RegExp(`${BW}(?:${words})${EW}`, "iu");
const MEMORY_STOP = [
  /боле[еюя]|болез|болен|больн|болит|врач|лекарств|операци|диагноз|беремен|родила|умерл|смерт|похорон|бемор|духтур|вафот|таъзия|ҳомила/iu,
  word("умер|роды|родах|бемор|беморам|беморӣ"),
  /развод|разв[её]л|ссор|скандал|жена ушла|муж ушёл|муж ушел|талоқ|ҷанҷол|чанчол/iu,
  word("измена|изменяет|изменил мне|изменила мне"),
  /ислам|христиан|намаз|молитв|коран|қуръон|религи|политик|президент/iu,
  word("выборы|выборах|партия|партии"),
  /кредит|зарплат|оклад|штраф|қарз|карз|маош|ҷарима|чарима/iu,
  word("долг|долги|долгов|долгу|долга|долгами|аванс|аванса"),
  // Ревью 29.11.2026: болезнь словоформами, беременность иначе (RU+TJ).
  /забол|прихвор|температур|касал|бемор|ҳомиладор|хомиладор|ждёт\s+ребёнка|ждет\s+ребенка|в\s+положении|декрет/iu,
  // Второе ревью 29.11.2026: болезни и травмы.
  /диабет|депресс|давлени|перелом|сломал|травм|инсульт|инфаркт|онколог|дард/iu,
];
/**
 * Семья человека как категория не хранится вовсе (ревью 29.11.2026) — для личных воспоминаний (о сотруднике, шутки,
 * дневник). Про клиента «семья с двумя детьми ищет трёшку» — рабочая потребность, её не режем.
 */
const FAMILY_STOP = [
  /семь[яеиюё]|семейн|родственник|родител|свекров|тёщ|тещ|оила|хонавод|падару\s*модар/iu,
  word("муж|мужа|мужу|мужем|жена|жены|жене|женой|зан|шавҳар|шавхар"),
  // Второе ревью 29.11.2026: дети, родители, братья-сёстры, свадьба, развод (RU+TJ), словоформами.
  /ребён|ребен|сестр|свадьб|женит|замуж|развед|писар|духтар|фарзанд|модар|падар|бародар|хоҳар|хохар|арӯсӣ|аруси|хонадор/iu,
  word("сын|сына|сыну|сыном|сыновья|дочь|дочка|дочки|дочку|дочери|дети|детей|детьми|мама|мамы|маме|мамой|папа|папы|папе|папой|отец|отца|отцу|мать|матери|брат|брата|брату|братом|тӯй|туй"),
];
export const PERSONAL_KINDS_FOR_FILTER = new Set(["person", "joke", "diary", "taste"]);
export function memoryBlocked(text: string, kind?: string): boolean {
  if ((!kind || PERSONAL_KINDS_FOR_FILTER.has(kind)) && FAMILY_STOP.some((re) => re.test(text))) return true;
  return MEMORY_STOP.some((re) => re.test(text));
}
