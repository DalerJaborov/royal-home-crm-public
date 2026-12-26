import { foldTajikLetters } from "./geoText.js";
import { propertyPriceTjs } from "./money.js";
import { russianOrdinal, spokenNumeralWord } from "./spokenNumber.js";
import { tajikOrdinal } from "./tajikSpeechNumbers.js";

/**
 * ЦЕНА В ГОЛОСЕ = ЦЕНА В КАРТОЧКЕ (26.12.2026, ОБ-211, 253, 268, 279).
 *
 * Агент просил «поставьте 1 290 000, озвучьте и выложите», текст с новой ценой уходил в озвучку, а карточка, сайт и
 * подпись оставались со старой: ролик называл одну сумму, всё вокруг — другую. Здесь — единственный разбор «какую цену
 * называет текст» и сверка с карточкой. Его зовут экран, Шабнам и сервер (lib/propertyNarration.ts), второй копии нет.
 *
 * Ответ честный: MISMATCH — сумма точно названа ценой и карточке не равна (не озвучиваем и не выпускаем); UNSURE — сумма
 * есть, но это может быть взнос, цена за метр или прежняя цена (человеку показывают обе суммы, решает он).
 */
export type NarrationPriceCard = {
  price?: string | number | null; currency?: string | null;
  /** Курсы, по которым долларовая карточка могла прозвучать в сомони: из снимка версии и нынешний. */
  usdToTjs?: number | null | ReadonlyArray<number | null | undefined>;
  /** Цена карточки, когда версию заказывали (снимок фактов). Она звучит, а карточка уже другая — стоп без «сомнений». */
  snapshot?: { price?: string | number | null; currency?: string | null; usdToTjs?: number | null } | null;
};
export type NarrationPriceVerdict =
  | { status: "NONE" }
  | { status: "MATCH"; spoken: number; card: number }
  | { status: "MISMATCH" | "UNSURE"; spoken: number; card: number | null };

type Token = { raw: string; word: string; kind: "digits" | "word" | "gap" };
/** `decimal` — «1,02 млн»: записано коротко, до сотых, а не вся сумма. */
type Amount = { values: number[]; from: number; to: number; scaled: boolean; decimal: boolean; digitsOnly: string | null };

/** Одинаковое написание: строчные, без «ё» и таджикских букв, пробелы обычные. */
const normal = (text: string) => foldTajikLetters(text.toLowerCase().replace(/ё/g, "е").replace(/[\u00a0\u202f\u2009]/g, " "));

function tokenize(text: string): Token[] {
  // Группы по три («1 290 000», «1.290.000») — одно число; дальше число с дробью, слово и всё между ними.
  // Слитно («1миллиону», «290тыс», «ҳазорсомона») разделяем: иначе «1» прочиталась бы отдельной суммой.
  // «1мл 363ҳазор», «290т» и «полмиллиона» — чат пишет и так; миллилитров в объявлении о квартире не бывает.
  const spaced = normal(text).replace(/(\d) ?мл(?!\p{L})/gu, "$1 млн").replace(/(\d)т(?!\p{L})/gu, "$1 тыс").replace(/(\d)(?=мил|млн|млрд|тыс|тыщ|хазор|лям)/gu, "$1 ")
    .replace(/хазор(?=сомон)/gu, "хазор ").replace(/(^|[^\p{L}])пол(?=миллион|тысяч)/gu, "$1ним ");
  const parts = spaced.match(/\d{1,3}(?:([ .,'’])\d{3})(?:\1\d{3})*(?!\d)|\d+(?:[.,]\d+)?|\p{L}+|[^\p{L}\d]+/gu) ?? [];
  return parts.map((raw) => ({ raw, word: raw, kind: /^\d/u.test(raw) ? "digits" : /^\p{L}/u.test(raw) ? "word" : "gap" }));
}
/** «1 290» → 1290; «1.29» → 1.29; одна группа через точку или запятую («1.290») — и так и так, решает множитель следом. */
function digitValue(raw: string, nextScale: number | null): number {
  if (/^\d{1,3}[.,]\d{3}$/u.test(raw) && nextScale !== null && nextScale >= 1_000_000) return Number(raw.replace(",", "."));
  if (/^\d{1,3}(?:[ .,'’]\d{3})+$/u.test(raw)) return Number(raw.replace(/\D/gu, ""));
  return Number(raw.replace(",", "."));
}
const isSpace = (t: Token | undefined) => !!t && t.kind === "gap" && /^ +$/u.test(t.raw);
/** «тыс. сомони», «млн.» — точка сокращения числа не рвёт. */
const isJoin = (t: Token | undefined) => !!t && t.kind === "gap" && /^(?: +|\. *)$/u.test(t.raw);

function numeral(t: Token | undefined): { value: number } | { scale: number } | null {
  if (t?.kind !== "word") return null;
  return /^лям(?:а|ов)?$/u.test(t.word) ? { scale: 1_000_000 } : spokenNumeralWord(t.word);
}
function scaleAt(tokens: Token[], i: number): number | null {
  // «850к» — буква сразу за цифрами; «850 тыс» и «1 миллион» — через пробел.
  const direct = tokens[i];
  if (direct?.kind === "word" && /^[кk]$/u.test(direct.word)) return 1000;
  const n = numeral(isSpace(tokens[i]) ? tokens[i + 1] : tokens[i]);
  return n && "scale" in n ? n.scale : null;
}

/** Одно число с места `start`: цифры, слова или смесь («1 миллиону 290 ҳазор»). Несколько прочтений — несколько значений. */
function readAmount(tokens: Token[], start: number): Amount | null {
  let total = 0, current = 0, place = 1000, lastScale = Infinity, seen = false, scaled = false, digits = 0, words = 0, end = start, i = start;
  let decimal = false;
  let tail = false; // после миллионов идёт группа без «тысяч»: «миллион двести»
  for (;;) {
    const t = tokens[i];
    const n = numeral(t);
    if (t?.kind === "digits") {
      if (current !== 0 || place !== 1000) break;
      const value = digitValue(t.raw, scaleAt(tokens, i + 1));
      if (value >= lastScale) break;
      if (!Number.isInteger(value)) decimal = true;
      current = value; place = 1; digits++; seen = true; tail = lastScale !== Infinity;
      if (tokens[i + 1]?.kind === "word" && /^[кk]$/u.test(tokens[i + 1]!.word)) { total += current * 1000; current = 0; place = 1000; lastScale = 1000; scaled = true; tail = false; end = i + 1; break; }
    } else if (n && "value" in n) {
      const value = n.value;
      if (value === 0.5) { // «яку ним миллион» = 1,5; «ним миллион» = 0,5
        // «ду миллиону ним» = 2,5 млн: половина от уже названного множителя, если своего у неё нет.
        if (current === 0 && lastScale !== Infinity && scaleAt(tokens, i + 1) === null) { total += lastScale / 2; words++; end = i; break; }
        current += 0.5; place = 0;
      } else if (value === 100 && place === 1 && current % 100 >= 1 && current % 100 <= 9 && digits === 0) { // «панҷ сад»
        current = current - (current % 100) + (current % 100) * 100; place = 100;
      } else {
        const own = value >= 100 ? 100 : value >= 10 ? 10 : 1;
        if (own >= place || (own === 1 && place === 1)) break;
        current += value; place = value >= 10 && value < 20 ? 1 : own;
      }
      words++; seen = true; tail = lastScale !== Infinity;
    } else if (n) {
      if (n.scale >= lastScale) break;
      total += (current || 1) * n.scale; current = 0; place = 1000; lastScale = n.scale; scaled = true; seen = true; tail = false;
    } else break;
    end = i;
    // «миллион с половиной», «62 с половиной тысячи».
    if (isSpace(tokens[i + 1]) && tokens[i + 2]?.word === "с" && isSpace(tokens[i + 3]) && /^половин\p{L}*$/u.test(tokens[i + 4]?.word ?? "")) {
      if (n && "scale" in n) total += n.scale / 2; else { current += 0.5; place = 0; }
      end = i + 4; i += 4;
    }
    let next = i + 1;
    if (!isJoin(tokens[next])) break;
    next++;
    // «як миллион ва 290 ҳазор» — союз внутри числа, только после множителя.
    if (n && "scale" in n && /^(?:ва|и|у)$/u.test(tokens[next]?.word ?? "") && isSpace(tokens[next + 1]) && (numeral(tokens[next + 2]) || tokens[next + 2]?.kind === "digits")) next += 2;
    // «ду ва ним миллион» — половина к только что названному числу.
    else if (/^(?:ва|у)$/u.test(tokens[next]?.word ?? "") && isSpace(tokens[next + 1]) && /^(?:ним|нисф)$/u.test(tokens[next + 2]?.word ?? "")) next += 2;
    if (tokens[next]?.kind !== "digits" && !numeral(tokens[next])) break;
    if (tokens[i + 1]!.raw.includes(".") && !(n && "scale" in n)) break;
    i = next;
  }
  if (!seen) return null;
  const values = [total + current];
  // «Миллион двести» в живой речи — 1 200 000, буквально — 1 000 200: годится любое прочтение.
  if (tail && lastScale >= 1_000_000 && current > 0 && current < 1000) values.unshift(total + current * (lastScale / 1000));
  return { values: values.map((v) => Math.round(v)), from: start, to: end, scaled, decimal: decimal && scaled, digitsOnly: digits === 1 && words === 0 && !scaled ? tokens[start]!.raw : null };
}

const PRICE_WORD = /^(?:цен(?!тр)\p{L}*|стоимост\p{L}*|стоит|стоят|нарх\p{L}*|арзиш\p{L}*|кимат\p{L}*|бахо(?:и|яш|аш)?)$/u;
const MONEY_AFTER = /^(?:сомон\p{L}*|сом|смн|tjs|somon\p{L}*)$/u;
/** Единица сразу за числом: это не деньги. */
const UNIT_AFTER = /^(?:м|м2|кв|метр\p{L}*|квадрат\p{L}*|сот\p{L}*|этаж\p{L}*|ошен\p{L}*|комнат\p{L}*|хучра\p{L}*|хона\p{L}*|санузел|санузл\p{L}*|год\p{L}*|г|сол\p{L}*|процент\p{L}*|фоиз\p{L}*|минут\p{L}*|дакика\p{L}*|км|километр\p{L}*|шаг\p{L}*|кадам\p{L}*|балкон\p{L}*|квартир\p{L}*|дом\p{L}*|раз|бор|нафар|человек\p{L}*)$/u;
/** Часть суммы или другой платёж: рядом с таким словом сумма меньше цены — это не цена объекта. */
const PART_MONEY = /^(?:взнос\p{L}*|пешпардохт\p{L}*|пардохт\p{L}*|задат\p{L}*|аванс\p{L}*|байъона\p{L}*|залог\p{L}*|гарав\p{L}*|остат\p{L}*|остальн\p{L}*|бокимонда\p{L}*)$/u;
/** Условия и траты: «с ремонтом» и «ипотека» говорят и рядом с самой ценой, поэтому решает размер суммы. */
const SIDE_MONEY = /^(?:рассрочк\p{L}*|насия\p{L}*|карз\p{L}*|ипотек\p{L}*|кредит\p{L}*|месяц\p{L}*|мес|ежемесячн\p{L}*|мох|мохи|моха\p{L}*|скидк\p{L}*|тахфиф\p{L}*|комисси\p{L}*|коммунал\p{L}*|аренд\p{L}*|ичора\p{L}*|\p{L}*ремонт\p{L}*|таъмир\p{L}*)$/u;
/** «Код 12345», «тел 555666»: одно число сразу за таким словом — не деньги. */
const CODE_WORD = /^(?:тел|телефон\p{L}*|ракам\p{L}*|номер\p{L}*|whatsapp|ватсап\p{L}*|код|id|лот|об)$/u;
const CUT_WORD = /^(?:сниж\p{L}*|сниз\p{L}*|упал\p{L}*|\p{L}*дешев\p{L}*|\p{L}*дешевле|уступ\p{L}*|скин\p{L}*|арзон\p{L}*|паст|кам)$/u;
/** Прежняя и новая цена: ближайшее из этих слов решает, какая из двух сумм звучит нынешней. */
const OLD_BEFORE = /^(?:было|была|был|раньше|прежн\p{L}*|стар(?:ая|ой|ую)|вместо|пештар\p{L}*|пешина|кухна|собик\p{L}*)$/u;
const NEW_BEFORE = /^(?:нов(?:ая|ой|ую)|стало|стала|теперь|сейчас|ныне|хозир\p{L}*|холо|акнун|нав)$/u;
const OLD_AFTER = /^(?:буд|будааст|было|была|раньше|прежде)$/u;
/** «Почти», «қариб»: число названо приблизительно и сверяется с допуском, а не до сомони. */
const ABOUT = /^(?:почти|около|примерно|приблизительно|порядка|чуть|более|больше|менее|меньше|свыше|кариб\p{L}*|такриб\p{L}*|такрибан|зиеда|зиед|беш|камтар|наздик\p{L}*)$/u;
const SENTENCE_END = /[!?;\n]|\.(?: |$)/u;

/** Слова вокруг числа в пределах предложения; `clause` — ещё и до запятой. */
function around(tokens: Token[], from: number, step: 1 | -1, count: number, clause = false): Token[] {
  const found: Token[] = [];
  for (let i = from + step; i >= 0 && i < tokens.length && found.length < count; i += step) {
    const t = tokens[i]!;
    if (t.kind === "gap") {
      const abbreviation = step === 1 ? t.raw.startsWith(".") && /^(?:тыс|млн|млрд|кв)$/u.test(tokens[i - 1]?.word ?? "") : /^(?:тыс|млн|млрд|кв|сом|с)$/u.test(tokens[i - 1]?.word ?? "");
      if ((SENTENCE_END.test(t.raw) && !abbreviation) || (clause && /[,:()—–]/u.test(t.raw))) break;
      continue;
    }
    found.push(t);
  }
  return found;
}
/** Телефон: 9–12 цифр подряд группами («92 777 00 11», «927 770 011») или с «+». Сумма с «сомонӣ» телефоном не бывает. */
function phoneLike(tokens: Token[], a: Amount): boolean {
  if (/\+ *$/u.test(tokens[a.from - 1]?.raw ?? "")) return true;
  const count = (t: Token) => t.raw.replace(/\D/gu, "").length;
  const joined = (gap: Token | undefined, other: Token | undefined) => gap?.kind === "gap" && /^[ \-–—()/]*$/u.test(gap.raw) && other?.kind === "digits";
  if (tokens[a.from]!.kind !== "digits" || a.scaled) return false;
  let total = count(tokens[a.from]!), lone = true;
  for (let i = a.from; joined(tokens[i - 1], tokens[i - 2]); i -= 2) { total += count(tokens[i - 2]!); lone = false; }
  for (let i = a.to; joined(tokens[i + 1], tokens[i + 2]); i += 2) { total += count(tokens[i + 2]!); lone = false; }
  // Рядом с готовой суммой может стоять метраж («1 290 000 - 64 м²»): телефон начинается с короткой группы.
  return total >= 9 && total <= 12 && (lone || count(tokens[a.from]!) < 6);
}

/** `named` — слово цены стоит прямо к этой сумме; `sure` — уверены, что это цена объекта; `old` — названа прежней; `part` — взнос или остаток. */
type Mention = { values: number[]; sure: boolean; old: boolean; part: boolean; about: boolean; decimal: boolean };
function priceMentions(text: string, cards: number[]): Mention[] {
  const tokens = tokenize(text);
  const found: Mention[] = [];
  const low = Math.min(...cards), high = Math.max(...cards);
  /** Похожа ли сумма на цену ЭТОЙ карточки: опечатка и новая цена рядом, взнос и ремонт — нет. Цены нет — судить не с чем. */
  const near = (v: number, from: number, to: number) => cards.length > 0 && v >= low * from && v <= high * to;
  let priceWordUsed = -1; // слово «цена» относится к первому подходящему числу после него
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.kind === "gap") continue;
    const a = readAmount(tokens, i);
    if (!a) continue;
    i = a.to;
    const value = a.values[0]!;
    if (!(value > 0)) continue;
    const next = around(tokens, a.to, 1, 6), before = around(tokens, a.from, -1, 6);
    const after = tokens[a.to + 1];
    // «сомонӣ» — сразу за числом; «Исмоили Сомонӣ» — улица, она стоит не после числа. «1 290 000 с.» — сокращение, «2 с балконом» — нет.
    const money = MONEY_AFTER.test(next[0]?.word ?? "") || (next[0]?.word === "с" && value >= 1_000 && !/^ /u.test(tokens[tokens.indexOf(next[0]) + 1]?.raw ?? "."));
    if (!money && (UNIT_AFTER.test(next[0]?.word ?? "") || after?.raw.startsWith("²") || after?.raw.trimStart().startsWith("%"))) continue;
    if (!money && /^[-–—]$/u.test(after?.raw ?? "") && tokens[a.to + 2]?.kind === "word" && value < 10_000) continue; // «2-комнатная», «279-а»
    if (!money && (phoneLike(tokens, a) || /^(?:сол\p{L}*|год\p{L}*)$/u.test(before[0]?.word ?? ""))) continue;
    const head = nearestHead(tokens, a.from, priceWordUsed);
    if (!money && a.digitsOnly && /^\d+$/u.test(a.digitsOnly) && CODE_WORD.test(before[0]?.word ?? "")) continue;
    // Без «сомони», тысяч и миллионов число до 10 000 — этаж, год, дом. Исключение — аренда: цена карточки сама такая же.
    if (!money && !a.scaled && value < 10_000 && !(head?.kind === "PRICE" && head.close && value >= 100 && low < 30_000 && near(value, 1 / 3, 3))) continue;
    if (!money && !head && value < 10_000) continue;
    const named = head?.kind === "PRICE";
    if (head && head.price > priceWordUsed) priceWordUsed = head.price;

    // «12 000 сомони за метр» — цена метра, «1 290 000 за 64 метра» — цена квартиры.
    const rest = next.slice(money ? 1 : 0, money ? 5 : 4);
    const perMeter = (/^(?:за|барои|хар|1|як|один|кв)$/u.test(rest[0]?.word ?? "") && !rest.some((t) => t.kind === "digits" && t.raw !== "1") && rest.some((t) => /^(?:м|м2|метр|метри|метра|квадратн\p{L}*|квадрат|сотк\p{L}*)$/u.test(t.word)))
      || before.slice(0, 4).some((t, k) => /^(?:метр\p{L}*|квадрат\p{L}*|квадратура\p{L}*|сотк\p{L}*)$/u.test(t.word) && before.slice(k + 1, k + 3).some((b) => /^(?:за|хар|як|один|1)$/u.test(b.word)));
    const tail = around(tokens, a.to, 1, money ? 6 : 5, true).map((t) => t.word);
    const without = (list: string[], k: number) => /^(?:без|бе)$/u.test(list[k] ?? "");
    const lead = before.map((t) => t.word);
    const has = (word: RegExp) => lead.some((w, k) => word.test(w) && !without(lead, k + 1) && !without(lead, k + 2)) || tail.some((w, k) => word.test(w) && !without(tail, k - 1));
    // Слово цены прямо к сумме сильнее всего вокруг. Иначе рядом взнос и ремонт, и решает размер: 1 290 000 при карточке
    // 1 292 000 — цена и «с ремонтом», 120 000 — сам ремонт.
    const part = !named && has(PART_MONEY);
    const side = !named && has(SIDE_MONEY) && !near(value, 0.5, 2);
    // «Цена снижена на 40 000», «40 ҳазор арзон шуд» — насколько, а не сколько.
    const cut = !near(value, 0.5, 2) && ((before[0]?.word === "на" && before.slice(1, 4).some((t) => CUT_WORD.test(t.word))) || CUT_WORD.test(next[money ? 1 : 0]?.word ?? ""));
    const tiny = !named && cards.length > 0 && value < low / 10;
    const loose = !named && !money && cards.length > 0 && !near(value, 1 / 3, 3);
    const other = (perMeter && !near(value, 0.5, 2)) || (part && !near(value, 0.9, 3)) || side || cut || tiny || loose;
    found.push({ values: a.values, sure: !other, old: saidAsOld(tokens, a, before, next.slice(money ? 1 : 0)), part, about: before.slice(0, 2).some((t) => ABOUT.test(t.word)) || /^(?:зиед|зиедтар|камтар|атроф\p{L}*)$/u.test(next[money ? 1 : 0]?.word ?? ""), decimal: a.decimal });
  }
  return found;
}
type Head = { kind: "PRICE" | "OTHER"; price: number; close: boolean };
/** Ближайшее слева слово, к которому относится сумма: «цена» или «взнос» (в предложении, не дальше шести слов). */
function nearestHead(tokens: Token[], from: number, used: number): Head | null {
  let kind: Head["kind"] | null = null, comma = false, closeWord = true;
  for (let i = from - 1, words = 0; i > used && i >= 0 && words < 6; i--) {
    const t = tokens[i]!;
    if (t.kind === "gap") { if (SENTENCE_END.test(t.raw)) break; if (t.raw.includes(",")) comma = true; continue; }
    if (PRICE_WORD.test(t.word)) return { kind: kind ?? "PRICE", price: i, close: closeWord && !comma };
    if (!kind && (PART_MONEY.test(t.word) || SIDE_MONEY.test(t.word)) && !/^(?:без|бе)$/u.test(tokens[i - 2]?.word ?? "")) kind = "OTHER";
    if (++words > 2) closeWord = false;
  }
  return kind ? { kind, price: -1, close: false } : null;
}
/** «Старая 1 400 000, новая 1 290 000», «…400 ҳазор буд», «с 1 400 000 до 1 290 000»: сумма названа прежней ценой. */
function saidAsOld(tokens: Token[], a: Amount, before: Token[], after: Token[]): boolean {
  if (OLD_AFTER.test(after[0]?.word ?? "") && !NEW_BEFORE.test(before[0]?.word ?? "")) return true;
  if (/^(?:с|со|аз)$/u.test(before[0]?.word ?? "") && /^(?:до|ба|то)$/u.test(after[0]?.word ?? "") && (after[1]?.kind === "digits" || !!numeral(after[1]))) return true;
  // «ба ҷои 1 400 000» — вместо; просто «ҷои тиҷоратӣ» — помещение.
  if (before[0]?.word === "чои" && before[1]?.word === "ба") return true;
  const mark = before.find((t) => OLD_BEFORE.test(t.word) || NEW_BEFORE.test(t.word) || /^(?:до|ба)$/u.test(t.word));
  return !!mark && OLD_BEFORE.test(mark.word);
}

/** Точно ли сумма — цена карточки; «почти миллион» и «1,02 млн» — в пределах точности самой записи. */
function fits(m: Mention, card: number): "EXACT" | "ROUNDED" | null {
  if (m.values.includes(card)) return "EXACT";
  const value = m.values[0]!;
  let unit = 1;
  while (value % (unit * 10) === 0) unit *= 10;
  const gap = Math.abs(value - card);
  if (m.about && gap <= Math.min(unit / 2, card * 0.05)) return "EXACT";
  // Коротко, но не «почти»: голос говорит уверенно, поэтому не равно, а «посмотрите»; дальше 1 % — уже другая цена.
  return m.decimal && gap <= Math.min(unit / 2, card * 0.01) ? "ROUNDED" : null;
}

/**
 * РЕШЕНИЕ. Верная цена в тексте есть — прочие суммы только показываем человеку. Верной нет — уверенная чужая сумма
 * останавливает. Два случая сильнее обоих: звучит цена из снимка версии, а карточка уже другая; и верная сумма названа
 * прежней, а нынешней — чужая.
 */
export function narrationSpokenPrice(script: string, card: NarrationPriceCard): NarrationPriceVerdict {
  const rates: ReadonlyArray<number | null | undefined> = Array.isArray(card.usdToTjs) ? card.usdToTjs : [card.usdToTjs as number | null | undefined];
  const cards = [...new Set(rates.map((rate) => propertyPriceTjs(card.price, card.currency, rate)).filter((v): v is number => v !== null))];
  const shown = cards[0] ?? null;
  const mentions = priceMentions(script, cards);
  if (!mentions.length) return { status: "NONE" };
  const exact = (m: Mention) => cards.some((c) => fits(m, c) === "EXACT");
  const foreign = mentions.filter((m) => !exact(m));
  const stop = (m: Mention): NarrationPriceVerdict => ({ status: "MISMATCH", spoken: m.values[0]!, card: shown });

  const before = card.snapshot ? propertyPriceTjs(card.snapshot.price, card.snapshot.currency, card.snapshot.usdToTjs) : null;
  if (before !== null && shown !== null && !cards.includes(before)) {
    const stale = mentions.find((m) => m.values.includes(before) && !m.old);
    if (stale) return stop(stale);
  }
  // Цена карточки не названа числом, которое можно сверить: доллары без курса.
  const unknown = shown === null && Number(card.price) > 0;
  const sure = foreign.filter((m) => m.sure && !cards.some((c) => fits(m, c) === "ROUNDED"));
  const right = mentions.filter(exact);
  // Верная сумма — взнос или прежняя цена, а ценой объекта сейчас названа чужая: верной она не считается.
  const current = sure.find((m) => !m.old);
  const held = right.length ? right.every((m) => m.old || m.part || !m.sure) && current : current ?? sure[0];
  if (held && !unknown) return stop(held);
  if (foreign.length) return { status: "UNSURE", spoken: foreign[0]!.values[0]!, card: shown };
  const match = right[0]!;
  return { status: "MATCH", spoken: match.values.find((v) => cards.includes(v)) ?? match.values[0]!, card: cards.find((c) => fits(match, c) === "EXACT")! };
}

const sum = (n: number) => `${n.toLocaleString("ru-RU").replace(/[\u00a0\u202f]/g, " ")} сомони`;
/** Одна фраза отказа для экрана, Шабнам и журнала: обе суммы и что сделать. */
export function narrationPriceMismatchText(v: { status: "MISMATCH" | "UNSURE"; spoken: number; card: number | null }): string {
  const card = v.card === null ? "в карточке цена не указана" : `в карточке ${sum(v.card)}`;
  return v.status === "MISMATCH"
    ? `В тексте озвучки цена ${sum(v.spoken)}, а ${card}. Голос и карточка должны называть одну цену: сначала поменяйте цену в карточке, озвучка с новой ценой соберётся сама, или исправьте сумму в тексте`
    : `В тексте есть сумма ${sum(v.spoken)}, а ${card}. Проверьте: если это цена объекта, сначала поменяйте её в карточке`;
}

/** Замечание к тексту озвучки прямо в редакторе (мастер и карточка): `block` — сервер такой текст не примет. */
export function narrationTextNotice(script: string, facts: { price?: string | null; currency?: string | null; usdToTjs?: number | null; rooms: number | null; floor: number | null; areaSqm: string; district: string | null }): { block: boolean; text: string } | null {
  const price = narrationSpokenPrice(script, facts);
  // На узком экране сумма не рвётся по строкам («1 292 / 000»).
  const whole = (line: string) => line.replace(/(\d) (?=\d{3}(?!\d))/gu, "$1\u00a0");
  if (price.status === "MISMATCH") return { block: true, text: whole(`${narrationPriceMismatchText({ ...price, status: "MISMATCH" })}.`) };
  const doubt = price.status === "UNSURE" ? `${narrationPriceMismatchText({ ...price, status: "UNSURE" })}.` : null;
  const text = [doubt, narrationFactWarningsLine(narrationFactWarnings(script, facts, []))].filter(Boolean).join(" ");
  return text ? { block: false, text: whole(text) } : null;
}

/** ДРУГИЕ ФАКТЫ В ТЕКСТЕ (26.12.2026): район, этаж, комнаты, площадь не те, что в карточке. Только предупреждение человеку. */
export type NarrationFactWarning = { field: "rooms" | "floor" | "areaSqm" | "district"; label: string; spoken: string; card: string };

const ORDINALS = new Map<string, number>();
for (let n = 1; n <= 40; n++) {
  ORDINALS.set(normal(tajikOrdinal(n)), n);
  const ru = normal(russianOrdinal(n));
  if (!ru.includes(" ")) for (const form of [ru, ru.replace(/(?:ый|ой|ий)$/u, "ом"), ru.replace(/(?:ый|ой|ий)$/u, "ого"), n === 3 ? "третьем" : ru]) ORDINALS.set(form, n);
}
const RU_ROOM_PREFIX: Array<[string, number]> = [["одно", 1], ["двух", 2], ["трех", 3], ["четырех", 4], ["пяти", 5], ["шести", 6], ["семи", 7], ["восьми", 8]];

function roomsIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(\d{1,2})[ -]*(?:х|ти)?[ -]*(?:комн|хучра)/gu)) out.push(Number(m[1]));
  for (const m of text.matchAll(/(\p{L}{1,20})комнатн/gu)) { const hit = RU_ROOM_PREFIX.find(([w]) => w === m[1]); if (hit) out.push(hit[1]); }
  for (const m of text.matchAll(/(\p{L}{1,20}?) ?хучра/gu)) { const n = spokenNumeralWord(m[1]!); if (n && "value" in n && n.value < 20) out.push(n.value); }
  for (const m of text.matchAll(/(\p{L}{1,20}) комнат/gu)) { const n = spokenNumeralWord(m[1]!); if (n && "value" in n && n.value < 20) out.push(n.value); }
  return out;
}
function floorsIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(\d{1,2})(?:[ -]*(?:й|ый|ом|м))? этаж(?!н)/gu)) out.push(Number(m[1]));
  for (const m of text.matchAll(/этаж[ :]+(\d{1,2})/gu)) out.push(Number(m[1]));
  for (const m of text.matchAll(/(\p{L}{1,20}) этаж(?:е|а)?(?!\p{L})/gu)) { const n = ORDINALS.get(m[1]!); if (n) out.push(n); }
  for (const m of text.matchAll(/ошенаи (?:(\d{1,2})|(\p{L}+(?: \p{L}+)?))/gu)) {
    const n = m[1] ? Number(m[1]) : ORDINALS.get(m[2]!) ?? ORDINALS.get(m[2]!.split(" ")[0]!);
    if (n) out.push(n);
  }
  return out;
}
function areasIn(text: string, card: number): number[] {
  const tokens = tokenize(text);
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.kind === "gap") continue;
    const digitStart = tokens[i]!.kind === "digits";
    const a = readAmount(tokens, i);
    if (!a) continue;
    i = a.to;
    const after = tokens.slice(a.to + 1, a.to + 5).map((t) => t.raw).join("");
    if (!/^ *(?:м²|м2|м ?кв|кв|квадрат|метр)/u.test(after)) continue;
    // Кухня, потолок, «до остановки 200 метров» — не площадь объекта.
    if (around(tokens, a.from, -1, 3).some((t) => /^(?:кухн\p{L}*|ошхона\p{L}*|балкон\p{L}*|потол\p{L}*|зал\p{L}*|до|от|аз|то|сакф\p{L}*|через|хамагi)$/u.test(t.word))) continue;
    const value = digitStart && a.digitsOnly ? digitValue(a.digitsOnly, null) : a.values[0]!;
    if (value >= card * 0.3 && value <= card * 3) out.push(value);
  }
  return out;
}

export function narrationFactWarnings(script: string, facts: { rooms: number | null; floor: number | null; areaSqm: string | number | null; district: string | null }, districtNames: readonly string[]): NarrationFactWarning[] {
  const text = normal(script).replace(/ +/gu, " ");
  const warnings: NarrationFactWarning[] = [];
  const rooms = roomsIn(text);
  if (facts.rooms && rooms.length && !rooms.includes(facts.rooms)) warnings.push({ field: "rooms", label: "комнат", spoken: String(rooms[0]), card: String(facts.rooms) });
  const floors = floorsIn(text);
  if (facts.floor && floors.length && !floors.includes(facts.floor)) warnings.push({ field: "floor", label: "этаж", spoken: String(floors[0]), card: String(facts.floor) });
  const area = Number(facts.areaSqm);
  if (area > 0) {
    const areas = areasIn(script, area);
    if (areas.length && !areas.some((v) => Math.abs(v - area) <= 1)) warnings.push({ field: "areaSqm", label: "площадь", spoken: String(areas[0]), card: String(facts.areaSqm) });
  }
  if (facts.district) {
    // Основа названия («Фирдавс», «Шохмансур»): падеж и таджикская «ӣ» на конце не мешают.
    const stem = (name: string) => normal(name).replace(/ +район\p{L}*$/u, "").replace(/[аеиоуыюя]$/u, "");
    const own = stem(facts.district);
    const named = (name: string) => { const s = stem(name); return s.length >= 3 && new RegExp(`(?:^|[^\\p{L}])${s.replace(/[^\p{L}\d ]/gu, ".")}`, "u").test(text); };
    // Улица и проспект («проспекти Исмоили Сомонӣ») районом не считаются: предупреждаем, только когда сказано «район» или «ноҳия».
    const other = districtNames.find((name) => stem(name) !== own && named(name));
    if (other && !named(facts.district) && /район|нохия/u.test(text)) warnings.push({ field: "district", label: "район", spoken: other, card: facts.district });
  }
  return warnings;
}
/** «в тексте комнат: 2, в карточке: 3; …» — одна строка на карточку подтверждения и на экран; нечего сказать — null. */
export function narrationFactWarningsLine(warnings: readonly NarrationFactWarning[]): string | null {
  return warnings.length ? `В тексте не так, как в карточке: ${warnings.map((w) => `${w.label} ${w.spoken} (в карточке ${w.card})`).join(", ")}. Проверьте перед озвучкой.` : null;
}
