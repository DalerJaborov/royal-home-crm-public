import { keepSentences } from "./priceGuard.js";
import { BW, EW } from "./wordBoundary.js";

/**
 * ПОД ПОСТОМ ТОРГ НЕ ОБЕЩАЮТ (аудит недели 06.12.2026, К4; ревью #590).
 *
 * В личке правило агентства — «торг есть, обсуждаем с собственником» (ai/salesPlaybook.ts): это разговор с одним
 * человеком, который уже смотрит объект. Под постом тот же текст читают все подписчики и сам собственник, и правило
 * публичного ответа уже говорит другое: «в директ зови за тем, чего в карточке нет: фото, торг, документы»
 * (knownPropertyRules в messengers/comments.ts). Модель это правило нарушала: старый генератор комментариев выдавал
 * «торг всегда есть» в публичных ответах. Запрет боту — промт плюс фильтр в коде, поэтому здесь фильтр.
 *
 * Обещание — слово о торге/скидке и утверждение, что он есть или будет, без отрицания при САМОМ слове о торге: «торга нет»,
 * «без торга», «савдо нест» — не обещание, а «торг есть, нет проблем» — обещание. «Торговый центр» и «маркази савдо» — это
 * место, не торг. Режется часть предложения после запятой («Цена 65 000 $, торг есть.» → «Цена 65 000 $.»); осталось одно
 * «Да» / «Конечно» / «Ҳа» или обещание держится на всём предложении — предложение уходит целиком. Съели весь ответ —
 * нейтральная фраза без обещания на языке ответа.
 * Двери: `cleanPublicCommentReply` (прежний путь: Instagram/Facebook под постом, YouTube, комментарии Telegram-группы) и
 * публичный ответ ядра до запечатывания (lib/customerPublicAgentTurn.ts).
 */
const BARGAIN_WORD = new RegExp(
  `${BW}(?:торг(?:а|у|ом|е)?${EW}|поторг\\p{L}*|торгу(?:ем|ет|ют)ся|торговат\\p{L}*|скид(?:к\\p{L}*|ок)|уступ\\p{L}*|` +
    `(?<!маркази\\s)(?<!маркази\\s\\s)савдо(?!гар)\\p{L}*|тахфиф\\p{L}*|арзон\\p{L}*)`,
  "iu"
);
const AFFIRM_WORD = new RegExp(
  `${BW}(?:есть|будет|бывает|возмож\\p{L}*|уместен|уместна|всегда|обязательно|[ҳх]аст${EW}|мешава\\p{L}*|меша${EW}|мекун\\p{L}*|` +
    `дорем|мумкин|[ҳх]амеша)`,
  "iu"
);
/** Отрицание при самом слове о торге (до трёх слов между), в обе стороны. */
const BARGAIN_NEGATED = new RegExp(
  `${BW}(?:торг\\p{L}*|скид(?:к\\p{L}*|ок)|уступ\\p{L}*|савдо\\p{L}*|тахфиф\\p{L}*)(?:\\s+\\p{L}+){0,2}?\\s+(?:нет|не\\s+будет|не\\s+бывает|невозмож\\p{L}*|нест|намешава\\p{L}*|нашава\\p{L}*|намекун\\p{L}*|надорем|не\\s+предусмотр\\p{L}*)${EW}` +
    `|${BW}(?:нет|без|бе)\\s+(?:\\p{L}+\\s+)?(?:торг\\p{L}*|скид(?:к\\p{L}*|ок)|уступ\\p{L}*|савдо\\p{L}*|тахфиф\\p{L}*)`,
  "iu"
);
/** Остаток, который без вырезанной части ничего не значит: «Да.», «Конечно!», «Ҳа.». */
const FILLER_ONLY = new RegExp(`^\\s*(?:(?:да|конечно|ага|ну|ҳа|ха|бале|хоп|албатта|ҳатман|хатман)${EW}[\\s,.!?]*)+$`, "iu");
const TAJIK_LETTER = /[ӣӯҳқғҷ]/iu;
/** Таджикский, набранный без особых букв («Савдо хаст», «нархаш мешавад»). */
const TAJIK_WORD = new RegExp(
  `${BW}(?:[ҳх]аст|мешава\\p{L}*|меша|мекун\\p{L}*|нарх\\p{L}*|савдо\\p{L}*|тахфиф\\p{L}*|шумо|аст|хона\\p{L}*|бале|албатта|кадом|чанд)${EW}`,
  "iu"
);

export const PUBLIC_BARGAIN_FALLBACK = {
  ru: "Цену специалист обсуждает с собственником.",
  tg: "Нархро мутахассиси мо бо соҳибхона муҳокима мекунад.",
} as const;

export function promisesBargain(sentence: string): boolean {
  return BARGAIN_WORD.test(sentence) && AFFIRM_WORD.test(sentence) && !BARGAIN_NEGATED.test(sentence);
}

function cutSentence(sentence: string): string {
  if (!promisesBargain(sentence)) return sentence;
  const trimmed = sentence.trimEnd();
  const end = /[.!?]+$/u.exec(trimmed)?.[0] ?? "";
  const body = trimmed.slice(0, trimmed.length - end.length);
  const clauses = body.split(/,\s*/u).filter((clause) => clause.trim() && !promisesBargain(clause));
  if (!clauses.length) return "";
  const rest = `${clauses.join(", ")}${end || "."}`.trimStart();
  // «Торг, конечно, есть»: по частям обещания нет, а вместе есть; «Да, торг есть» → «Да.» — тоже целиком.
  if (promisesBargain(rest) || FILLER_ONLY.test(rest)) return "";
  return rest.charAt(0).toLocaleUpperCase("ru") + rest.slice(1);
}

/** Убирает из публичного ответа обещания торга. Ответ без них возвращается как есть. */
export function stripPublicBargainPromise(text: string): string {
  if (!text.trim() || !BARGAIN_WORD.test(text)) return text;
  const cut = text
    .split("\n")
    .map((line) => line.split(/(?<=[.!?])[ \t]+/).map(cutSentence).join(" "))
    .join("\n");
  const kept = keepSentences(cut, (sentence) => !!sentence.trim()).trim();
  if (kept && !FILLER_ONLY.test(kept)) return kept;
  return TAJIK_LETTER.test(text) || TAJIK_WORD.test(text) ? PUBLIC_BARGAIN_FALLBACK.tg : PUBLIC_BARGAIN_FALLBACK.ru;
}
