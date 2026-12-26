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
};
export type NarrationPriceVerdict =
  | { status: "NONE" }
  | { status: "MATCH"; spoken: number; card: number }
  | { status: "MISMATCH" | "UNSURE"; spoken: number; card: number | null };

type Token = { raw: string; word: string; kind: "digits" | "word" | "gap" };
type Amount = { values: number[]; from: number; to: number; scaled: boolean; digitsOnly: string | null };

/** Одинаковое написание: строчные, без «ё» и таджикских букв, пробелы обычные. */
const normal = (text: string) => foldTajikLetters(text.toLowerCase().replace(/ё/g, "е").replace(/[\u00a0\u202f\u2009]/g, " "));

function tokenize(text: string): Token[] {
  // Группы по три («1 290 000», «1.290.000») — одно число; дальше число с дробью, слово и всё между ними.
  // Слитно («1миллиону», «290тыс», «ҳазорсомона») разделяем: иначе «1» прочиталась бы отдельной суммой.
  const spaced = normal(text).replace(/(\d)(?=мил|млн|млрд|тыс|тыщ|хазор)/gu, "$1 ").replace(/хазор(?=сомон)/gu, "хазор ");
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
  return t?.kind === "word" ? spokenNumeralWord(t.word) : null;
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
  let tail = false; // после миллионов идёт группа без «тысяч»: «миллион двести»
  for (;;) {
    const t = tokens[i];
    const n = numeral(t);
    if (t?.kind === "digits") {
      if (current !== 0 || place !== 1000) break;
      const value = digitValue(t.raw, scaleAt(tokens, i + 1));
      if (value >= lastScale) break;
      current = value; place = 1; digits++; seen = true; tail = lastScale !== Infinity;
      if (tokens[i + 1]?.kind === "word" && /^[кk]$/u.test(tokens[i + 1]!.word)) { total += current * 1000; current = 0; place = 1000; lastScale = 1000; scaled = true; tail = false; end = i + 1; break; }
    } else if (n && "value" in n) {
      const value = n.value;
      if (value === 0.5) { // «яку ним миллион» = 1,5; «ним миллион» = 0,5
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
    if (tokens[next]?.kind !== "digits" && !numeral(tokens[next])) break;
    if (tokens[i + 1]!.raw.includes(".") && !(n && "scale" in n)) break;
    i = next;
  }
  if (!seen) return null;
  const values = [total + current];
  // «Миллион двести» в живой речи — 1 200 000, буквально — 1 000 200: годится любое прочтение.
  if (tail && lastScale >= 1_000_000 && current > 0 && current < 1000) values.unshift(total + current * (lastScale / 1000));
  return { values: values.map((v) => Math.round(v)), from: start, to: end, scaled, digitsOnly: digits === 1 && words === 0 && !scaled ? tokens[start]!.raw : null };
}

const PRICE_WORD = /^(?:цен(?!тр)\p{L}*|стоимост\p{L}*|стоит|стоят|нарх\p{L}*|арзиш\p{L}*|кимат\p{L}*|бахо(?:и|яш|аш)?)$/u;
const MONEY_AFTER = /^(?:сомон\p{L}*|сом|смн|с|tjs|somon\p{L}*)$/u;
/** Единица сразу за числом: это не деньги. */
const UNIT_AFTER = /^(?:м|м2|кв|метр\p{L}*|квадрат\p{L}*|сот\p{L}*|этаж\p{L}*|ошен\p{L}*|комнат\p{L}*|хучра\p{L}*|хона\p{L}*|год\p{L}*|сол\p{L}*|процент\p{L}*|фоиз\p{L}*|минут\p{L}*|дакика\p{L}*|км|километр\p{L}*|шаг\p{L}*|балкон\p{L}*|квартир\p{L}*|дом\p{L}*|раз|бор|нафар|человек\p{L}*)$/u;
/** Рядом с такими словами сумма — взнос, платёж, скидка, комиссия, а не цена объекта. */
const OTHER_MONEY = /^(?:взнос\p{L}*|рассрочк\p{L}*|пешпардохт\p{L}*|пардохт\p{L}*|насия\p{L}*|карз\p{L}*|ипотек\p{L}*|кредит\p{L}*|месяц\p{L}*|ежемесячн\p{L}*|мох\p{L}*|моха\p{L}*|скидк\p{L}*|тахфиф\p{L}*|комисси\p{L}*|коммунал\p{L}*|аренд\p{L}*|ичора\p{L}*|задат\p{L}*|аванс\p{L}*|байъона\p{L}*|залог\p{L}*|ремонт\p{L}*|таъмир\p{L}*)$/u;
const OLD_PRICE = /^(?:было|была|раньше|прежн\p{L}*|вместо|сниж\p{L}*|пеш|пештар\p{L}*|пешина|буд|чои|чойи|арзон\p{L}*|подешев\p{L}*|от|аз)$/u;
const SENTENCE_END = /[!?;\n]|\.(?: |$)/u;

/** Слова вокруг числа в пределах предложения. */
function around(tokens: Token[], from: number, step: 1 | -1, count: number): Token[] {
  const found: Token[] = [];
  for (let i = from + step; i >= 0 && i < tokens.length && found.length < count; i += step) {
    const t = tokens[i]!;
    if (t.kind === "gap") {
      const abbreviation = step === 1 ? t.raw.startsWith(".") && /^(?:тыс|млн|млрд|кв)$/u.test(tokens[i - 1]?.word ?? "") : /^(?:тыс|млн|млрд|кв|сом|с)$/u.test(tokens[i - 1]?.word ?? "");
      if (SENTENCE_END.test(t.raw) && !abbreviation) break;
      continue;
    }
    found.push(t);
  }
  return found;
}
/** Соседнее число вплотную («92 777 00 11») — это телефон или код, а не сумма. */
function touchesNumber(tokens: Token[], a: Amount): boolean {
  const near = (gap: Token | undefined, other: Token | undefined) => !!gap && gap.kind === "gap" && /^[ \-–—()/:]*$/u.test(gap.raw) && other?.kind === "digits";
  return near(tokens[a.from - 1], tokens[a.from - 2]) || near(tokens[a.to + 1], tokens[a.to + 2]) || /\+ *$/u.test(tokens[a.from - 1]?.raw ?? "");
}

type Mention = { values: number[]; sure: boolean; oldPrice: boolean };
function priceMentions(text: string, cards: number[]): Mention[] {
  const tokens = tokenize(text);
  const found: Mention[] = [];
  let priceWordUsed = -1; // слово «цена» относится к первому подходящему числу после него
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.kind === "gap") continue;
    const a = readAmount(tokens, i);
    if (!a) continue;
    i = a.to;
    const value = a.values[0]!;
    if (!(value > 0)) continue;
    const next = around(tokens, a.to, 1, 6), before = around(tokens, a.from, -1, 6);
    // «сомонӣ» — сразу за числом; «Исмоили Сомонӣ» — улица, она стоит не после числа.
    const money = MONEY_AFTER.test(next[0]?.word ?? "");
    if (!money && UNIT_AFTER.test(next[0]?.word ?? "")) continue;
    if (!money && tokens[a.to + 1]?.raw.startsWith("²")) continue;
    if (!money && tokens[a.to + 1]?.raw.trimStart().startsWith("%")) continue;
    if (!money && /^[-–—]$/u.test(tokens[a.to + 1]?.raw ?? "") && tokens[a.to + 2]?.kind === "word" && value < 10_000) continue; // «2-комнатная», «279-а»
    let priceWord = false;
    const wordAt = lastPriceWord(tokens, a.from);
    if (wordAt > priceWordUsed) { priceWord = true; }
    const phoneLike = touchesNumber(tokens, a) || (a.digitsOnly !== null && a.digitsOnly.length >= 9 && /^\d+$/u.test(a.digitsOnly));
    if (phoneLike && !money) continue;
    // Без слова «цена» и без «сомони» деньгами считаем только крупную сумму: у квартиры, дома и участка других таких чисел нет.
    if (!money && !priceWord && value < 10_000) continue;
    if (priceWord) priceWordUsed = wordAt;
    const nearby = [...before.slice(0, 5), ...next.slice(0, 5)].map((t) => t.word);
    const perMeter = /^(?:за|барои|хар|1|як|один|кв)$/u.test(next[money ? 1 : 0]?.word ?? "") && next.slice(1, 5).some((t) => /^(?:м|м2|метр\p{L}*|квадрат\p{L}*|сот\p{L}*)$/u.test(t.word))
      || before.slice(0, 4).some((t, k) => /^(?:метр\p{L}*|квадрат\p{L}*|квадратура\p{L}*)$/u.test(t.word) && before.slice(k + 1, k + 3).some((b) => /^(?:за|хар|як|один|1)$/u.test(b.word)));
    const other = perMeter || nearby.some((w) => OTHER_MONEY.test(w));
    // «200 сомони» рядом с ценой в сотни тысяч — не цена, если её так не назвали.
    const tiny = !priceWord && cards.length > 0 && value < Math.min(...cards) / 10;
    found.push({ values: a.values, sure: !other && !tiny, oldPrice: before.slice(0, 5).some((t) => OLD_PRICE.test(t.word)) });
  }
  return found;
}
/** Место ближайшего слова «цена» слева в том же предложении (не дальше шести слов); нет — -1. */
function lastPriceWord(tokens: Token[], from: number): number {
  for (let i = from - 1, words = 0; i >= 0 && words < 6; i--) {
    const t = tokens[i]!;
    if (t.kind === "gap") { if (SENTENCE_END.test(t.raw)) return -1; continue; }
    if (PRICE_WORD.test(t.word)) return i;
    words++;
  }
  return -1;
}

export function narrationSpokenPrice(script: string, card: NarrationPriceCard): NarrationPriceVerdict {
  const rates: ReadonlyArray<number | null | undefined> = Array.isArray(card.usdToTjs) ? card.usdToTjs : [card.usdToTjs as number | null | undefined];
  const cards = [...new Set(rates.map((rate) => propertyPriceTjs(card.price, card.currency, rate)).filter((v): v is number => v !== null))];
  const shown = cards[0] ?? null;
  const mentions = priceMentions(script, cards);
  if (!mentions.length) return { status: "NONE" };
  const matched = mentions.find((m) => m.values.some((v) => cards.includes(v)));
  const foreign = mentions.filter((m) => m !== matched && !m.values.some((v) => cards.includes(v)));
  // Цена карточки не названа числом, которое можно сверить: доллары без курса.
  const unknown = shown === null && Number(card.price) > 0;
  const wrong = foreign.find((m) => m.sure && !(matched && m.oldPrice));
  if (wrong && !unknown) return { status: "MISMATCH", spoken: wrong.values[0]!, card: shown };
  if (foreign.length) return { status: "UNSURE", spoken: foreign[0]!.values[0]!, card: shown };
  return { status: "MATCH", spoken: matched!.values.find((v) => cards.includes(v))!, card: matched!.values.find((v) => cards.includes(v))! };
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
  if (price.status === "MISMATCH") return { block: true, text: `${narrationPriceMismatchText({ ...price, status: "MISMATCH" })}.` };
  const doubt = price.status === "UNSURE" ? `${narrationPriceMismatchText({ ...price, status: "UNSURE" })}.` : null;
  const text = [doubt, narrationFactWarningsLine(narrationFactWarnings(script, facts, []))].filter(Boolean).join(" ");
  return text ? { block: false, text } : null;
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
