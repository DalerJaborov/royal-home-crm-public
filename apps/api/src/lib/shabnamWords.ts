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
 * telegram/staffNotice.ts (личные уведомления), telegram/assistantBot.ts (фраза над карточкой с кнопкой),
 * ai/assistant/adScript.ts (тексты для озвучки). Меняется только само слово: окончание и заглавная буква остаются.
 */

export interface WordFix { wrong: string; right: string }

/** Только ошибки, на которые указали люди. Новую пару сюда — с источником, наугад не добавлять. */
export const BASE_WORD_FIXES: readonly WordFix[] = [
  // «Шабнам мичоз не мизоч» (группа команды, 22.12.2026). «мижоз» — та же узбекская форма русскими буквами.
  { wrong: "миҷоз", right: "мизоҷ" },
  { wrong: "мижоз", right: "мизоҷ" },
];

/** Вид записи в ShabnamMemory. В MEMORY_KINDS его нет нарочно: тот список уходит модели в схему ночного разбора. */
export const WORD_MEMORY_KIND = "word";
const PAIR_SEPARATOR = " → ";
export const wordFixText = (fix: WordFix): string => `${fix.wrong}${PAIR_SEPARATOR}${fix.right}`;
const WORD = /^\p{L}{4,30}$/u;
export function parseWordFix(text: string): WordFix | null {
  const [wrong, right, ...rest] = text.split(PAIR_SEPARATOR).map((part) => part.trim().toLowerCase());
  return wrong && right && !rest.length && wrong !== right && WORD.test(wrong) && WORD.test(right) ? { wrong, right } : null;
}

// Посимвольно и без изменения длины: по длине свёрнутой основы режется настоящее слово (fold в customerAgentSay.ts
// выбрасывает «ъ» и сюда не годится).
const LETTERS: Record<string, string> = { ӣ: "и", ӯ: "у", ҳ: "х", қ: "к", ғ: "г", ҷ: "ч", ё: "е" };
/** Без таджикских букв и регистра: коллеги пишут «мичоз», она — «миҷоз», это одно и то же написание. */
export const foldWord = (word: string): string => word.toLowerCase().replace(/[ӣӯҳқғҷё]/gu, (c) => LETTERS[c]!);

/** Окончания таджикские (миҷозонро, миҷозамон) и русские; в свёрнутых буквах. */
const TAJIK_ENDING = /^(?:он|гон|хо)?(?:и|е|ам|ат|аш|амон|атон|ашон)?(?:ро|у|ю)?(?:аст|анд|ем|ед)?$/u;
const RUSSIAN_ENDING = /^(?:а|у|ы|и|е|о|я|ю|ом|ем|ой|ей|ам|ям|ами|ями|ах|ях|ов|ев|ый|ий|ая|ое|ые|ие|ого|его|ому|ему|ую|ым|им|ых|их|ыми|ими)?$/u;
export const isWordEnding = (rest: string): boolean => TAJIK_ENDING.test(foldWord(rest)) || RUSSIAN_ENDING.test(foldWord(rest));

/** Слово текста — это `word` с любым окончанием? Возвращает основу так, как она написана в тексте. */
export function stemOf(token: string, word: string, exactLetters = false): string | null {
  const view = exactLetters ? (s: string) => s.toLowerCase() : foldWord;
  const head = token.slice(0, word.length);
  return view(head) === view(word) && isWordEnding(token.slice(word.length)) ? head : null;
}

/** Пара отличается только таджикскими буквами («хамкор» → «ҳамкор»): сравнивать приходится точными буквами. */
const lettersOnly = (fix: WordFix): boolean => foldWord(fix.wrong) === foldWord(fix.right);

function withCaseOf(sample: string, word: string): string {
  if (sample.length > 1 && sample === sample.toUpperCase()) return word.toUpperCase();
  return sample[0] === sample[0]?.toUpperCase() ? word[0]!.toUpperCase() + word.slice(1) : word;
}

const TOKEN = /\p{L}+/gu;
const NOT_BEFORE = new RegExp(`${BW}(?:не|на|вместо|ба\\s+ҷои|ба\\s+чои)${EW}\\s*[«"“„]?$`, "iu");
/** Теги HTML и ссылки не трогаем. */
const UNTOUCHED = /<[^>]*>|https?:\/\/\S+/gu;

/** Чистая функция: исправляет написание по парам. */
export function applyWordFixes(text: string, fixes: readonly WordFix[]): string {
  if (!text) return text;
  let out = text;
  for (const fix of fixes) {
    const exact = lettersOnly(fix);
    // Разговор о самом слове: «не «миҷоз», а мизоҷ». Верная форма уже рядом — отрицаемую или взятую в кавычки не правим.
    const talksAboutWord = (out.match(TOKEN) ?? []).some((token) => stemOf(token, fix.right, exact) !== null);
    const protectedRanges = [...out.matchAll(UNTOUCHED)].map((m) => [m.index, m.index + m[0].length] as const);
    out = out.replace(TOKEN, (token: string, at: number, whole: string) => {
      const stem = stemOf(token, fix.wrong, exact);
      if (stem === null || protectedRanges.some(([from, to]) => at >= from && at < to)) return token;
      if (talksAboutWord) {
        const before = whole.slice(0, at);
        const after = whole.slice(at + token.length);
        if (NOT_BEFORE.test(before) || (/[«"“„]$/u.test(before) && /^[»"”“]/u.test(after))) return token;
      }
      return withCaseOf(stem, fix.right) + token.slice(stem.length);
    });
  }
  return out;
}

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
        const key = fix && (lettersOnly(fix) ? fix.wrong : foldWord(fix.wrong));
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
