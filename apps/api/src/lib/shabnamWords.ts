import { BW, EW } from "../ai/wordBoundary.js";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * СЛОВА ШАБНАМ — ОДНО МЕСТО ПОПРАВОК НАПИСАНИЯ (22.12.2026).
 *
 * Модель пишет по-таджикски «миҷоз» вместо «мизоҷ» (клиент) раз за разом: коллеги поправляли дважды за неделю, она
 * благодарила и повторяла. Просьба в промпте не гарантия, поэтому готовый текст исправляет код, перед отправкой:
 *  · вшитые пары (BASE_WORD_FIXES) — подтверждённые людьми ошибки, действуют всегда;
 *  · выученные пары — поправки коллег (lib/shabnamWordLearning.ts), лежат в ShabnamMemory с видом WORD_MEMORY_KIND,
 *    действуют при включённом shabnamWordLearningEnabled.
 *
 * Двери: telegram/assistantDelivery.ts (ответы и живые реплики), lib/shabnamRoles/groupDoor.ts (свои сообщения в группу),
 * telegram/assistantVoice.ts (всё, что звучит голосом), telegram/assistantBot.ts (фраза над карточкой с кнопкой),
 * ai/assistant/adScript.ts (тексты для озвучки). telegram/staffNotice.ts (личные уведомления) — только вшитые пары: там
 * имена, адреса и цитаты из CRM, выученное слово их касаться не должно. Меняется только само слово: окончание и заглавная
 * буква остаются.
 */

export interface WordFix {
  wrong: string;
  right: string;
  /** Других слов с таким началом нет: исправлять с любым продолжением и с заглавной буквы где угодно. Только для вшитых. */
  anyForm?: true;
}

/** Только ошибки, на которые указали люди. Новую пару сюда — с источником, наугад не добавлять. */
export const BASE_WORD_FIXES: readonly WordFix[] = [
  // «Шабнам мичоз не мизоч» (группа команды, 22.12.2026). Узбекское «мижоз» сюда нельзя: по-узбекски это верное слово.
  { wrong: "миҷоз", right: "мизоҷ", anyForm: true },
];

/** Вид записи в ShabnamMemory. В MEMORY_KINDS его нет нарочно: тот список уходит модели в схему ночного разбора. */
export const WORD_MEMORY_KIND = "word";
const PAIR_SEPARATOR = " → ";
export const wordFixText = (fix: WordFix): string => `${fix.wrong}${PAIR_SEPARATOR}${fix.right}`;
const WORD = /^\p{L}{4,30}$/u;
export function parseWordFix(text: string): WordFix | null {
  const [wrong, right, ...rest] = text.split(PAIR_SEPARATOR).map((part) => part.trim().toLowerCase());
  // Разница только в таджикских буквах («рахмат» и «раҳмат») — обычное письмо, а не ошибка: такая пара правила бы и фамилии.
  return wrong && right && !rest.length && WORD.test(wrong) && WORD.test(right) && foldWord(wrong) !== foldWord(right) ? { wrong, right } : null;
}

// Посимвольно и без изменения длины: по длине свёрнутой основы режется настоящее слово (fold в customerAgentSay.ts
// выбрасывает «ъ» и сюда не годится).
const LETTERS: Record<string, string> = { ӣ: "и", ӯ: "у", ҳ: "х", қ: "к", ғ: "г", ҷ: "ч", ё: "е" };
/** Без таджикских букв и регистра: коллеги пишут «мичоз», она — «миҷоз», это одно и то же написание. */
export const foldWord = (word: string): string => word.toLowerCase().replace(/[ӣӯҳқғҷё]/gu, (c) => LETTERS[c]!);

/** Окончания таджикские (намоишҳоро, намоишҳоямон) и русские; в свёрнутых буквах. */
const TAJIK_ENDING = /^(?:он|гон|хо)?(?:и|е|я(?:м|т|ш|мон|тон|шон)|ам|ат|аш|амон|атон|ашон)?(?:ро|у|ю)?(?:аст|анд|ем|ед)?$/u;
const RUSSIAN_ENDING = /^(?:а|у|ы|и|е|о|я|ю|ом|ем|ой|ей|ам|ям|ами|ями|ах|ях|ов|ев|ый|ий|ая|ое|ые|ие|ого|его|ому|ему|ую|ым|им|ых|их|ыми|ими)?$/u;
export const isWordEnding = (rest: string): boolean => TAJIK_ENDING.test(foldWord(rest)) || RUSSIAN_ENDING.test(foldWord(rest));

/** Слово текста — это `word` с окончанием? Возвращает основу так, как она написана в тексте. */
export function stemOf(token: string, word: string, anyForm = false): string | null {
  const head = token.slice(0, word.length);
  return foldWord(head) === foldWord(word) && (anyForm || isWordEnding(token.slice(word.length))) ? head : null;
}

function withCaseOf(sample: string, word: string): string {
  if (sample.length > 1 && sample === sample.toUpperCase()) return word.toUpperCase();
  return sample[0] === sample[0]?.toUpperCase() ? word[0]!.toUpperCase() + word.slice(1) : word;
}

const TOKEN = /\p{L}+/gu;
const QUOTE_OPEN = String.raw`(?:[«"“„]|&(?:quot|laquo|ldquo|bdquo);)`;
const NOT_BEFORE = new RegExp(`${BW}(?:не|на|вместо|ба\\s+ҷои|ба\\s+чои)${EW}\\s*${QUOTE_OPEN}?$`, "iu");
const QUOTED_BEFORE = new RegExp(`${QUOTE_OPEN}$`, "u");
const QUOTED_AFTER = /^(?:[»"”“]|&(?:quot|raquo|rdquo|ldquo);)/u;
/** Теги HTML, моноширинное (коды, номера) и ссылки не трогаем. */
const UNTOUCHED = /<(code|pre)\b[^>]*>[^<]*<\/\1>|<[^>]*>|https?:\/\/\S+/gu;
const SENTENCE_START = /(?:^|[.!?…])$/u;
/** Заглавная буква не в начале фразы («Клиент: Самон», «1) Самон») — скорее имя, улица или ЖК, чем слово. */
function looksLikeName(token: string, before: string): boolean {
  return token[0] !== token[0]!.toLowerCase() && !SENTENCE_START.test(before.replace(/<[^>]*>/gu, "").replace(/[\s«“„]+$/u, ""));
}

/** Чистая функция: исправляет написание по парам. */
export function applyWordFixes(text: string, fixes: readonly WordFix[]): string {
  if (!text) return text;
  let out = text;
  for (const fix of fixes) {
    // Разговор о самом слове: «не «миҷоз», а мизоҷ». Верная форма уже рядом — отрицаемую или взятую в кавычки не правим.
    const talksAboutWord = (out.match(TOKEN) ?? []).some((token) => stemOf(token, fix.right) !== null);
    const protectedRanges = [...out.matchAll(UNTOUCHED)].map((m) => [m.index, m.index + m[0].length] as const);
    out = out.replace(TOKEN, (token: string, at: number, whole: string) => {
      const stem = stemOf(token, fix.wrong, fix.anyForm);
      if (stem === null || protectedRanges.some(([from, to]) => at >= from && at < to)) return token;
      const before = whole.slice(0, at);
      if (!fix.anyForm && looksLikeName(token, before)) return token;
      if (talksAboutWord && (NOT_BEFORE.test(before) || (QUOTED_BEFORE.test(before) && QUOTED_AFTER.test(whole.slice(at + token.length))))) return token;
      return withCaseOf(stem, fix.right) + token.slice(stem.length);
    });
  }
  return out;
}

/** Только вшитые пары: для текстов с данными CRM (имена, адреса, цитаты). */
export const fixBaseWords = (text: string): string => applyWordFixes(text, BASE_WORD_FIXES);

const CACHE_MS = 60_000;
const LEARNED_LIMIT = 300;
let cache: { at: number; fixes: WordFix[] } | null = null;
/** Выучили или удалили слово: следующее сообщение читает базу заново (второй процесс — в пределах минуты). */
export function resetWordFixCache(): void {
  cache = null;
}

/** Действующие пары: вшитые, затем выученные. Сбой базы не мешает отправке: остаются вшитые. */
export async function currentWordFixes(now = Date.now()): Promise<readonly WordFix[]> {
  if (!cache || now - cache.at >= CACHE_MS) {
    try {
      const on = await automationSwitchOn("shabnamWordLearningEnabled");
      const rows = on ? await prisma.shabnamMemory.findMany({
        where: { kind: WORD_MEMORY_KIND }, orderBy: { createdAt: "desc" }, take: LEARNED_LIMIT, select: { text: true },
      }) : [];
      // Новые сверху: на одно ошибочное слово действует последняя поправка. Вшитую пару выученная не отменяет.
      const seen = new Set(BASE_WORD_FIXES.flatMap((fix) => [foldWord(fix.wrong), foldWord(fix.right)]));
      const fixes: WordFix[] = [];
      for (const row of rows) {
        const fix = parseWordFix(row.text);
        const key = fix && foldWord(fix.wrong);
        if (!fix || !key || seen.has(key)) continue;
        seen.add(key);
        fixes.push(fix);
      }
      cache = { at: now, fixes };
    } catch {
      return BASE_WORD_FIXES;
    }
  }
  return [...BASE_WORD_FIXES, ...cache.fixes];
}

/** Дверь для отправки: готовый текст Шабнам с исправленными словами. */
export async function fixShabnamWords(text: string): Promise<string> {
  return text ? applyWordFixes(text, await currentWordFixes()) : text;
}
