import { keepSentences } from "./priceGuard.js";
import { BW, EW } from "./wordBoundary.js";

/**
 * ТОРГ ПОД ПОСТОМ: МОЖНО, НО С ОГОВОРКОЙ ПРО ХОЗЯИНА (владелец 06.12.2026; заменяет запрет из аудита недели, К4, #590).
 *
 * Владелец: «торг можно всегда сделать просто надо согласовывать с хозяином квартиры». Значит, под постом бот может
 * сказать «торг возможен», но всегда с оговоркой, что цену согласуем с хозяином. Запрещено только обещать исход:
 * конкретную скидку («уступят 5 000 $», «скидка 10%»), уверенность («торг точно будет», «ҳатман арзон мекунем»)
 * или скидку как уже решённое («сделаем скидку», «скидка будет»).
 *
 * Что делает фильтр:
 *  - обещание исхода вырезается (часть предложения после запятой или предложение целиком), а в конце встаёт
 *    полная фраза «Торг возможен, но цену всегда согласуем с хозяином.»;
 *  - «торг есть / савдо мешавад» без слова о хозяине или согласовании получает короткую оговорку в конце;
 *  - ответ, где оговорка уже есть или о торге не сказано, уходит как есть.
 * «Торговый центр» и «маркази савдо» — место, не торг; «торга нет», «без торга» — не обещание.
 * Двери: `cleanPublicCommentReply` (прежний путь: Instagram/Facebook под постом, YouTube, комментарии Telegram-группы) и
 * публичный ответ ядра до запечатывания (lib/customerPublicAgentTurn.ts). В личке скидки сторожит ai/priceGuard.ts.
 */
const BARGAIN_STEM =
  `торг(?:а|у|ом|е)?${EW}|поторг\\p{L}*|торгу(?:ем|ет|ют)ся|торговат\\p{L}*|скид(?:к\\p{L}*|ок)|уступ\\p{L}*|` +
  `(?<!маркази\\s)(?<!маркази\\s\\s)савдо(?!гар)\\p{L}*|тахфиф\\p{L}*|арзон\\p{L}*`;
const BARGAIN_WORD = new RegExp(`${BW}(?:${BARGAIN_STEM})`, "iu");
const AFFIRM_WORD = new RegExp(
  `${BW}(?:есть|будет|бывает|возмож\\p{L}*|уместен|уместна|всегда|обязательно|[ҳх]аст${EW}|мешава\\p{L}*|меша${EW}|мекун\\p{L}*|` +
    `дорем|мумкин|[ҳх]амеша|сделаем|сделают|дадим|дадут|уступ(?:им|ят|ит)${EW}|медиҳ\\p{L}*)`,
  "iu"
);
/** Отрицание при самом слове о торге (до трёх слов между), в обе стороны. */
const BARGAIN_NEGATED = new RegExp(
  `${BW}(?:торг\\p{L}*|скид(?:к\\p{L}*|ок)|уступ\\p{L}*|савдо\\p{L}*|тахфиф\\p{L}*)(?:\\s+\\p{L}+){0,2}?\\s+(?:нет|не\\s+будет|не\\s+бывает|невозмож\\p{L}*|нест|намешава\\p{L}*|нашава\\p{L}*|намекун\\p{L}*|надорем|не\\s+предусмотр\\p{L}*)${EW}` +
    `|${BW}(?:нет|без|бе)\\s+(?:\\p{L}+\\s+)?(?:торг\\p{L}*|скид(?:к\\p{L}*|ок)|уступ\\p{L}*|савдо\\p{L}*|тахфиф\\p{L}*)`,
  "iu"
);
/** Уверенность в исходе торга: «точно», «обязательно», «гарантируем», «ҳатман», «аниқ», «100%». */
const CERTAIN_WORD = new RegExp(
  `${BW}(?:точно|обязательно|непременно|гарант\\p{L}*|[ҳх]атман|аниқ|аник|бешубҳа|кафолат\\p{L}*)${EW}|100\\s*%`,
  "iu"
);
/** Сумма или процент при самом слове о торге: «скидка 5 000 $», «уступят до 60 000», «торг 10%», «10% скидки». */
const AMOUNT_NEAR = new RegExp(
  String.raw`${BW}(?:${BARGAIN_STEM})\s+(?:в|на|до|около|примерно|аз|то|ба)?\s*\d` +
    String.raw`|${BW}(?:${BARGAIN_STEM})[^.!?,:;\n]{0,15}?\d[\d\s]*(?:%|процент\p{L}*|фоиз\p{L}*)` +
    String.raw`|\d[\d\s]*(?:%|процент\p{L}*|фоиз\p{L}*)[^.!?,:;\n]{0,15}?${BW}(?:${BARGAIN_STEM})`,
  "iu"
);
/** Скидка как решённое дело: «сделаем скидку», «скидка будет», «уступим», «тахфиф медиҳем», «арзон мекунем». */
const DISCOUNT_COMMIT = new RegExp(
  String.raw`${BW}(?:скид(?:к\p{L}*|ок)|уступ\p{L}*|тахфиф\p{L}*)[^.!?\n]{0,25}?${BW}(?:будет|сделаем|сделают|дадим|дадут|медиҳ\p{L}*|мекун(?:ем|анд))${EW}` +
    String.raw`|${BW}(?:сделаем|сделают|дадим|дадут|медиҳ\p{L}*)\s+(?:\p{L}+\s+)?(?:скид(?:к\p{L}*|ок)|тахфиф\p{L}*)` +
    String.raw`|${BW}уступ(?:им|ят|ит)${EW}|${BW}арзон\s+(?:мекун(?:ем|анд)|карда\s+меди[ҳх]\p{L}*)${EW}`,
  "iu"
);
/** Оговорка уже есть: цену согласуют/обсуждают (с хозяином). Просто «хозяин адекватный» оговоркой не считается. */
const OWNER_CAVEAT = new RegExp(
  String.raw`${BW}(?:согласу\p{L}*|согласов\p{L}*|обсуд\p{L}*|обсужда\p{L}*|му[ҳх]окима\p{L}*|мувофи[қк]\p{L}*|келиш\p{L}*)`,
  "iu"
);
/** Остаток, который без вырезанной части ничего не значит: «Да.», «Конечно!», «Ҳа.». */
const FILLER_ONLY = new RegExp(`^\\s*(?:(?:да|конечно|ага|ну|ҳа|ха|бале|хоп|албатта|ҳатман|хатман)${EW}[\\s,.!?]*)+$`, "iu");
const TAJIK_LETTERS = /[ӣӯҳқғҷ]/giu;
/** Таджикский, набранный без особых букв («Савдо хаст», «нархаш мешавад»). */
const TAJIK_WORD = new RegExp(
  `${BW}(?:[ҳх]аст|мешава\\p{L}*|меша|мекун\\p{L}*|нарх\\p{L}*|савдо\\p{L}*|тахфиф\\p{L}*|шумо|аст|хона\\p{L}*|бале|албатта|кадом|чанд)${EW}`,
  "iu"
);

/** Полная фраза: вместо вырезанного обещания исхода или когда от ответа ничего не осталось. */
export const PUBLIC_BARGAIN_FALLBACK = {
  ru: "Торг возможен, но цену всегда согласуем с хозяином.",
  tg: "Савдо мумкин аст, вале нархро ҳамеша бо соҳибхона мувофиқа мекунем.",
} as const;

/** Короткая оговорка к «торг есть», сказанному без хозяина. */
export const PUBLIC_BARGAIN_CAVEAT = {
  ru: "Окончательную цену согласуем с хозяином.",
  tg: "Нархи ниҳоиро бо соҳибхона мувофиқа мекунем.",
} as const;

/** Части предложения: «Торга нет, но скидка будет» — отрицание действует только на свою часть. */
const CLAUSE_SPLIT = /\s*[,;]\s*(?:(?:но|а|вале|лекин)\s+)?|\s+(?:но|вале|лекин)\s+/u;

function clauseRule(sentence: string, rule: (part: string) => boolean): boolean {
  if (!BARGAIN_WORD.test(sentence)) return false;
  const clauses = sentence.split(CLAUSE_SPLIT).filter((part) => part.trim());
  if (clauses.some((part) => BARGAIN_WORD.test(part) && !BARGAIN_NEGATED.test(part) && rule(part))) return true;
  // «Торг, конечно, есть»: по частям нет, а вместе есть — если ни одна часть не отрицает торг.
  return !clauses.some((part) => BARGAIN_NEGATED.test(part)) && rule(sentence);
}

const softRule = (part: string) => AFFIRM_WORD.test(part);
const outcomeRule = (part: string) => DISCOUNT_COMMIT.test(part) || AMOUNT_NEAR.test(part) ||
  (AFFIRM_WORD.test(part) && CERTAIN_WORD.test(part));

/** Слово о торге с утверждением, что он есть или будет, без отрицания при самом слове. */
export function promisesBargain(sentence: string): boolean {
  return clauseRule(sentence, softRule);
}

/** Обещание исхода торга: скидка как решённое дело, сумма/процент или уверенность. Под постом это запрещено. */
export function promisesBargainOutcome(sentence: string): boolean {
  return clauseRule(sentence, outcomeRule);
}

function cutOutcome(sentence: string): string {
  if (!promisesBargainOutcome(sentence)) return sentence;
  const trimmed = sentence.trimEnd();
  const end = /[.!?]+$/u.exec(trimmed)?.[0] ?? "";
  const body = trimmed.slice(0, trimmed.length - end.length);
  const clauses = body.split(/,\s*/u).filter((clause) => clause.trim() && !promisesBargainOutcome(clause));
  if (!clauses.length) return "";
  const rest = `${clauses.join(", ")}${end || "."}`.trimStart();
  // «Торг, точно, будет»: по частям обещания нет, а вместе есть; «Да, скидку сделаем» → «Да.» — тоже целиком.
  if (promisesBargainOutcome(rest) || FILLER_ONLY.test(rest)) return "";
  return rest.charAt(0).toLocaleUpperCase("ru") + rest.slice(1);
}

/** Новое предложение после ответа: точка, если ответ кончился без знака («…директ)», смайлик). */
function appendSentence(text: string, sentence: string): string {
  return /[.!?…]$/u.test(text) ? `${text} ${sentence}` : `${text}. ${sentence}`;
}

function sentencesOf(text: string): string[] {
  return text.split("\n").flatMap((line) => line.split(/(?<=[.!?])[ \t]+/));
}

/**
 * Приводит публичный ответ к правилу владельца: торг возможен, но цену согласуем с хозяином; исход не обещаем.
 * Ответ без слов о торге возвращается как есть.
 */
export function guardPublicBargain(text: string): string {
  if (!text.trim() || !BARGAIN_WORD.test(text)) return text;
  // Одна особая буква — ещё не таджикский ответ («проспект Рудакӣ»): нужны таджикские слова или несколько букв.
  const language = TAJIK_WORD.test(text) || (text.match(TAJIK_LETTERS)?.length ?? 0) >= 3 ? "tg" : "ru";
  const cut = text
    .split("\n")
    .map((line) => line.split(/(?<=[.!?])[ \t]+/).map(cutOutcome).join(" "))
    .join("\n");
  const kept = keepSentences(cut, (sentence) => !!sentence.trim()).trim();
  if (!kept || FILLER_ONLY.test(kept)) return PUBLIC_BARGAIN_FALLBACK[language];
  const removedOutcome = sentencesOf(text).some(promisesBargainOutcome);
  const softPromise = sentencesOf(kept).some(promisesBargain);
  // Вырезали обещание исхода, а в остатке о торге ни слова: скажем, что он возможен, и про хозяина.
  // В остатке «торга нет» — второй фразой «торг возможен» себе не противоречим.
  if (removedOutcome && !softPromise && !BARGAIN_NEGATED.test(kept)) return appendSentence(kept, PUBLIC_BARGAIN_FALLBACK[language]);
  if (softPromise && !OWNER_CAVEAT.test(kept)) return appendSentence(kept, PUBLIC_BARGAIN_CAVEAT[language]);
  return kept;
}
