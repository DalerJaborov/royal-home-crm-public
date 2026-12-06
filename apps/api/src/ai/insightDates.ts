import { dushanbeWallClock } from "../lib/dushanbeTime.js";

/**
 * ДАТЫ В СВОДКЕ «ВСЁ О КЛИЕНТЕ» — ИЗ БАЗЫ, А НЕ ОТ МОДЕЛИ (06.12.2026).
 *
 * Живой случай: у клиента, пришедшего 05.12, сводка сообщила «Откуда: WhatsApp, 20.12.2026» — дата в будущем.
 * Модель получает в «ФАКТАХ О КЛИЕНТЕ» дату строкой «2026-12-05 10:30» и пересказывает её как придётся; просьба
 * в промпте «не выдумывай» — не гарантия (та же грабля, что с запретами боту). Два слоя в коде:
 *  1. строка «Откуда: источник, дата прихода» собирается кодом из `createdAt` по Душанбе и ЗАМЕНЯЕТ строку модели;
 *  2. любая другая дата в тексте, которой не было во входе модели, вырезается: неверная дата хуже отсутствующей.
 */

const MONTHS_GENITIVE = [
  "января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря",
];
const MONTH_ALT = MONTHS_GENITIVE.join("|");

/** `05.12.2026`, `5.12.26` — с годом; `05.12` — только если обе части двузначные (иначе «2.5 млн» сошло бы за дату). */
const NUMERIC_DATE = /(?<![\d.,])(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})(?![\d])|(?<![\d.,])(\d{2})\.(\d{2})(?![\d.,]\d)(?!\.\d)/gu;
const ISO_DATE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/gu;
const WORD_DATE = new RegExp(`(?<!\\d)(\\d{1,2})\\s+(${MONTH_ALT})(?:\\s+(\\d{4}))?`, "giu");

interface DateRef {
  day: number;
  month: number;
  year: number | null;
}

const fullYear = (y: string): number => (y.length === 2 ? 2000 + Number(y) : Number(y));
const valid = (d: number, m: number): boolean => d >= 1 && d <= 31 && m >= 1 && m <= 12;

function collect(text: string, re: RegExp, toRef: (m: RegExpExecArray) => DateRef | null): DateRef[] {
  const out: DateRef[] = [];
  const rx = new RegExp(re.source, re.flags);
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text))) {
    const ref = toRef(m);
    if (ref && valid(ref.day, ref.month)) out.push(ref);
  }
  return out;
}

function numericRefs(text: string): DateRef[] {
  return collect(text, NUMERIC_DATE, (m) =>
    m[1] ? { day: Number(m[1]), month: Number(m[2]), year: fullYear(m[3]) } : { day: Number(m[4]), month: Number(m[5]), year: null },
  );
}
const isoRefs = (text: string): DateRef[] => collect(text, ISO_DATE, (m) => ({ day: Number(m[3]), month: Number(m[2]), year: Number(m[1]) }));
const wordRefs = (text: string): DateRef[] =>
  collect(text, WORD_DATE, (m) => ({ day: Number(m[1]), month: MONTHS_GENITIVE.indexOf(m[2].toLowerCase()) + 1, year: m[3] ? Number(m[3]) : null }));

/** Какие даты вообще были во входе модели (ФАКТЫ, хронология, переписка). */
export function datesInInput(input: string): { dayMonth: Set<string>; full: Set<string> } {
  const dayMonth = new Set<string>();
  const full = new Set<string>();
  for (const r of [...numericRefs(input), ...isoRefs(input), ...wordRefs(input)]) {
    dayMonth.add(`${r.day}.${r.month}`);
    if (r.year != null) full.add(`${r.day}.${r.month}.${r.year}`);
  }
  return { dayMonth, full };
}

/** «05.12.2026» по Душанбе. */
export function formatDushanbeDate(at: Date): string {
  const d = dushanbeWallClock(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}`;
}

/** Строка «Откуда» целиком из базы: источник и день обращения. */
export function buildOriginLine(sourceLabel: string, createdAt: Date): string {
  return `Откуда: ${sourceLabel}, ${formatDushanbeDate(createdAt)}`;
}

// Модель иногда пишет «**Откуда:** …» или «- Откуда: …»: разметка перед словом и вокруг двоеточия не мешает узнать строку.
const ORIGIN_LINE = /^[\s*_`>#-]*Откуда\s*[*_`]*\s*:/iu;
const SEARCH_LINE = /^[\s*_`>#-]*Ищет\s*[*_`]*\s*:/iu;

/**
 * Подставляет строку «Откуда» из базы (заменяет строку модели, а если её нет — ставит второй строкой после
 * «Ищет», иначе первой).
 */
export function withOriginLine(insight: string, originLine: string): string {
  const lines = insight.split("\n");
  const at = lines.findIndex((l) => ORIGIN_LINE.test(l));
  if (at >= 0) {
    lines[at] = originLine;
    return lines.join("\n");
  }
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first >= 0 && SEARCH_LINE.test(lines[first])) {
    lines.splice(first + 1, 0, originLine);
    return lines.join("\n");
  }
  return [originLine, ...lines].join("\n");
}

const PREFIX_BEFORE = /\s+(?:от|на|с|до|в|к)$/iu;
const SUFFIX_AFTER = /^\s*г(?:ода|\.)?(?!\p{L})/iu;

/**
 * Вырезает из сводки даты, которых не было во входе модели. Дата с годом должна совпасть целиком, без года — по
 * числу и месяцу. Приставка («от», «на») и «г.»/«года» уходят вместе с датой; остальной текст не трогается,
 * кроме подчистки оставшихся запятых и пробелов.
 */
export function stripForeignDates(insight: string, input: string, keep: ReadonlyArray<string> = []): string {
  const allowed = datesInInput([input, ...keep].join("\n"));
  const isAllowed = (r: DateRef): boolean =>
    r.year != null ? allowed.full.has(`${r.day}.${r.month}.${r.year}`) : allowed.dayMonth.has(`${r.day}.${r.month}`);

  const spans: { start: number; end: number }[] = [];
  const scan = (re: RegExp, toRef: (m: RegExpExecArray) => DateRef | null): void => {
    const rx = new RegExp(re.source, re.flags);
    let m: RegExpExecArray | null;
    while ((m = rx.exec(insight))) {
      const ref = toRef(m);
      if (!ref || !valid(ref.day, ref.month) || isAllowed(ref)) continue;
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  };
  scan(NUMERIC_DATE, (m) =>
    m[1] ? { day: Number(m[1]), month: Number(m[2]), year: fullYear(m[3]) } : { day: Number(m[4]), month: Number(m[5]), year: null },
  );
  scan(ISO_DATE, (m) => ({ day: Number(m[3]), month: Number(m[2]), year: Number(m[1]) }));
  scan(WORD_DATE, (m) => ({ day: Number(m[1]), month: MONTHS_GENITIVE.indexOf(m[2].toLowerCase()) + 1, year: m[3] ? Number(m[3]) : null }));

  let text = insight;
  for (const span of spans.sort((a, b) => b.start - a.start)) {
    let { start, end } = span;
    const before = PREFIX_BEFORE.exec(text.slice(0, start));
    if (before) start -= before[0].length;
    const after = SUFFIX_AFTER.exec(text.slice(end));
    if (after) end += after[0].length;
    text = text.slice(0, start) + text.slice(end);
  }
  return text
    .replace(/[^\S\n]+([,.;:])/gu, "$1")
    .replace(/,[^\S\n]*(?=,)/gu, "")
    .replace(/[,;][^\S\n]*$/gmu, "")
    .replace(/\([^\S\n]*\)/gu, "")
    .replace(/[^\S\n]{2,}/gu, " ")
    .replace(/[^\S\n]+$/gmu, "");
}

/** Всё вместе: строка «Откуда» из базы, затем вырезание чужих дат. */
export function groundInsightDates(params: { insight: string; sourceLabel: string; createdAt: Date; input: string }): string {
  const origin = buildOriginLine(params.sourceLabel, params.createdAt);
  const withOrigin = withOriginLine(params.insight, origin);
  // Дата строки «Откуда» — наша, из базы: пропускаем её через список разрешённых.
  return stripForeignDates(withOrigin, params.input, [origin]);
}
