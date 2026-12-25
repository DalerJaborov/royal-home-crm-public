import { FALLBACK_USD_TO_TJS } from "@royal-home/shared";
import { MIN_REAL_PURCHASE_TJS } from "../ai/moneyThresholds.js";

/**
 * СУММА СЛОВАМИ КЛИЕНТА И БЮДЖЕТ ПОКУПКИ — ОДНА ДВЕРЬ для подписи чата, досье и промпта бота (25.12.2026; разбор суммы
 * перенесён из lib/chatInterest.ts).
 *
 * Замер досье: `budgetMax = 0` у 21 человека («не назвал» модель записывала нулём), пара «от 509 300 до 430 000», а
 * «бюджет» покупателя бывал «до 8 тыс.» и «до 20 тыс.» — это взнос, плата в месяц или цена за метр. Отсюда правила:
 * ноль — не бюджет; «от» больше «до» — верим только «до»; сумма ниже порога покупки (`MIN_REAL_PURCHASE_TJS`, тот же,
 * что в приёме заявок) бюджетом не называется, но и не теряется: «20 тыс. (взнос?)».
 */

/** Больше этого бюджет или цена не бывают: «931234567» — это номер, а не «до 931235 тыс.» (ревью 24.12.2026). */
const AMOUNT_LIMIT = 50_000_000;
/**
 * «6001 ҳазор» — скорее всего цельное «6001» с приписанным «тысяч» (цена метра, плата), и множитель давал «до 6001 тыс.»,
 * шесть миллионов. Признак: от двух миллионов, ровно тысячи, и их число не кратно пяти. Что имелось в виду, неизвестно: не
 * пишем. Настоящие «2 705 000», «2 345 678» и «2,75 млн» под это правило не попадают.
 */
const glued = (n: number) => n >= 2_000_000 && n % 1000 === 0 && (n / 1000) % 5 !== 0;
export const saneAmount = (n: number | null): number | null => (n && n > 0 && n <= AMOUNT_LIMIT ? n : null);

/** От двух миллионов — до пяти тысяч: точнее бюджет не бывает, а повторное чтение нашей же фразы не примет её за `glued`. */
const thousands = (n: number) => (n >= 2_000_000 ? Math.round(n / 5000) * 5 : Math.round(n / 1000));
const fmt = (n: number) => (n >= 1000 ? `${thousands(n)} тыс.` : String(Math.round(n)));
const DOUBT = "(взнос?)";
/**
 * Клиент сам назвал сумму взносом: сколько бы ни было, это не вся цена. Слово стоит вплотную к сумме («взнос 100 тыс»,
 * «100 ҳазор пешпардохт»); «500 тыс, есть первоначальный взнос» и «500 тыс без предоплаты» — это бюджет и условие.
 */
const DOWN_WORD = "(?:первонач\\p{L}*\\s+)?(?:взнос|предоплат|пешпардохт|пешпул)\\p{L}*";
const DOWN_BEFORE = new RegExp(`(?<!без\\s+)(?<!\\p{L})${DOWN_WORD}\\s*(?:[:=—–-]|до|то|от|аз|будет|есть)?\\s*$`, "iu");
const DOWN_AFTER = new RegExp(`^\\s*[(—–-]?\\s*(?:на\\s+)?${DOWN_WORD}(?!\\p{L})(?!\\s*(?:дорам|дорем|ҳаст|хаст|есть|имеется))`, "iu");
/** Цена за квадратный метр: «8 тыс за метр», «650$/м²», «барои як метр». Площадь («60 м2») сюда не попадает. */
const PER_METRE = /(?:за|\/|барои|нархи|[ҳх]ар)\s*(?:1|один|як|каждый)?\s*(?:кв(?!арт)\p{L}*\.?\s*(?:м(?!\p{L})|метр)?|метр|м2|м²)|(?<!\p{L})як\s+(?:метр|квадрат)/iu;

/** Число и единица из слов клиента: «650 тыс», «1,2 млн», «1 миллион», «600 ҳазор», «55k». */
const AMOUNT_RE = /(\d+(?:[.,]\d+)?)\s*(млн|миллион[а-я]*|mln|million|тыс[а-я]*\.?|ҳазор|хазор|hazor|k(?![a-z])|к(?![а-яёҳқғӯӣҷ]))?/giu;
/** Между двумя числами диапазона: «500-700», «500 – 700», «от 500 до 700», «500 то 700». */
const RANGE_GAP = /^\s*(?:-|–|—|до|то|to|\.\.\.?)\s*$/iu;
const unitFactor = (unit: string | undefined): number | null =>
  !unit ? null : /^(млн|миллион|mln|million)/iu.test(unit) ? 1_000_000 : 1000;

export interface AmountWords {
  text: string;
  bound: "range" | "min" | "max" | "unclear";
  /** Верхняя (или единственная) сумма в сомони, грубо по запасному курсу: только для сравнения с порогом покупки. */
  topTjs: number;
  /** Клиент сам назвал эту сумму взносом. */
  downPayment: boolean;
}

/**
 * Сумма словами клиента из памяти оператора — коротко, или null, если разобрать УВЕРЕННО нельзя (ревью 24.12.2026, п. 4:
 * «от 500 до 700 тыс» давало «до 500», «600 ҳазор» и «1 миллион» — «до 600» и «до 1»). Факт уходит в досье, а досье читают
 * старый бот и телефонный робот: лучше не написать ничего, чем написать неправду.
 *  - одно число или диапазон из двух («500-700 тыс», «от 500 до 700 тыс»: единица последнего числа — на оба);
 *  - число меньше тысячи без единицы и без валюты («500», «500-700») — неизвестно, сомони это или тысячи: null;
 *  - три числа и больше, два числа без связки «до/-», диапазон наоборот, больше предела (номер телефона) — null;
 *  - цена за метр и «6001 тыс.» (см. glued) — null.
 */
export function amountWords(value: unknown): AmountWords | null {
  if (typeof value !== "string" || PER_METRE.test(value)) return null;
  const flat = value.replace(/(\d)[\s\u00a0](?=\d{3}(\D|$))/g, "$1");
  const found = [...flat.matchAll(AMOUNT_RE)];
  if (found.length === 0 || found.length > 2) return null;
  const dollars = /\$|долл|usd|dollar/iu.test(value);
  const units = found.map(m => unitFactor(m[2]));
  if (found.length === 2) {
    const gap = flat.slice(found[0]!.index! + found[0]![0].length, found[1]!.index!);
    if (!RANGE_GAP.test(gap)) return null;
    units[0] ??= units[1]!;
    units[1] ??= units[0];
  }
  const amounts: number[] = [];
  for (const [i, m] of found.entries()) {
    const base = Number(m[1]!.replace(",", "."));
    if (!Number.isFinite(base) || base <= 0) return null;
    const n = Math.round(base * (units[i] ?? 1));
    if (!units[i] && !dollars && n < 1000) return null;
    if (!saneAmount(n) || glued(n)) return null;
    amounts.push(n);
  }
  const cur = dollars ? " $" : "";
  const last = found[found.length - 1]!;
  const downPayment = DOWN_BEFORE.test(flat.slice(0, found[0]!.index)) || DOWN_AFTER.test(flat.slice(last.index! + last[0].length));
  const topTjs = amounts[amounts.length - 1]! * (dollars ? FALLBACK_USD_TO_TJS : 1);
  if (amounts.length === 1) return { text: `${fmt(amounts[0]!)}${cur}`, bound: singleBound(flat, found[0]!), topTjs, downPayment };
  if (amounts[0]! >= amounts[1]!) return null;
  return { text: `от ${fmt(amounts[0]!)} до ${fmt(amounts[1]!)}${cur}`, bound: "range", topTjs, downPayment };
}

/**
 * Одно число: потолок или нижняя граница? «От 500 тыс» и «больше 500» — это «от», а не «до» (ревью 24.12.2026).
 * Таджикские «аз», «зиёд», «кам», «боло» без второго числа читаются и так и так («аз 500 ҳазор зиёд не» — не больше) — не пишем.
 */
function singleBound(flat: string, found: RegExpMatchArray): "min" | "max" | "unclear" {
  const before = flat.slice(0, found.index).toLowerCase();
  const after = flat.slice(found.index! + found[0].length).toLowerCase();
  if (/(?:^|[^а-яёҳқғӯӣҷ])(?:аз|зиёд|кам|боло)(?![а-яёҳқғӯӣҷ])/u.test(`${before} | ${after}`)) return "unclear";
  if (/не\s+(?:больше|более|выше|дороже)(?:\s+чем)?\s*$/u.test(before)) return "max";
  if (/(?:^|[^а-яё])(?:от|больше|более|выше|дороже|свыше|минимум|не\s+(?:меньше|менее|ниже|дешевле))(?:\s+чем)?\s*$/u.test(before)) return "min";
  if (/^\s*[^\d,.;]{0,12}?(?:\+|и\s+(?:больше|более|выше|дороже)|минимум)/u.test(after)) return "min";
  return "max";
}

export interface BudgetPhrase {
  /** Готовая фраза: «до 650 тыс.», «от 500 тыс. до 700 тыс.», «20 тыс. (взнос?)». */
  text: string;
  /** Сумма названа, но бюджетом покупки её считать нельзя. */
  doubtful: boolean;
}

/** Бюджет словами клиента: одно число — «до X» или «от X», диапазон — как сказал, неясно — null. У аренды порога покупки нет. */
export function budgetPhraseFromWords(value: unknown, opts: { rent?: boolean } = {}): BudgetPhrase | null {
  const amount = amountWords(value);
  if (!amount || amount.bound === "unclear") return null;
  if (!opts.rent && (amount.topTjs < MIN_REAL_PURCHASE_TJS || amount.downPayment)) return { text: `${amount.text} ${DOUBT}`, doubtful: true };
  if (amount.bound === "range") return { text: amount.text, doubtful: false };
  return { text: `${amount.bound === "min" ? "от" : "до"} ${amount.text}`, doubtful: false };
}

/** Границы бюджета числом: ноль и отрицательное — «не назвал», «от» больше «до» — остаётся только «до». */
export function budgetBounds(min: unknown, max: unknown): { min?: number; max?: number } {
  const positive = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);
  const top = positive(max);
  const bottom = positive(min);
  return { ...(bottom !== undefined && !(top !== undefined && bottom > top) ? { min: bottom } : {}), ...(top !== undefined ? { max: top } : {}) };
}

/** Бюджет числом (сомони) — короткой фразой: потолок главнее нижней границы. */
export function budgetPhraseFromBounds(rawMin: number | null, rawMax: number | null, opts: { rent?: boolean } = {}): BudgetPhrase | null {
  const { min, max } = budgetBounds(saneAmount(rawMin), saneAmount(rawMax));
  const amount = max ?? min;
  if (amount === undefined) return null;
  if (!opts.rent && amount < MIN_REAL_PURCHASE_TJS) return { text: `${fmt(amount)} ${DOUBT}`, doubtful: true };
  return { text: `${max ? "до" : "от"} ${fmt(amount)}`, doubtful: false };
}
