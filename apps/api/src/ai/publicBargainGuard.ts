import { keepSentences } from "./priceGuard.js";
import { BW } from "./wordBoundary.js";

/**
 * ПОД ПОСТОМ ТОРГ НЕ ОБЕЩАЮТ (аудит недели 06.12.2026, К4).
 *
 * В личке правило агентства — «торг есть, обсуждаем с собственником» (ai/salesPlaybook.ts): это разговор с одним
 * человеком, который уже смотрит объект. Под постом тот же текст читают все подписчики и сам собственник, и правило
 * публичного ответа уже говорит другое: «в директ зови за тем, чего в карточке нет: фото, торг, документы»
 * (knownPropertyRules в messengers/comments.ts). Модель это правило нарушала: старый генератор комментариев выдавал
 * «торг всегда есть» в публичных ответах. Запрет боту — промт плюс фильтр в коде, поэтому здесь фильтр.
 *
 * Режется ПРЕДЛОЖЕНИЕ, где рядом слово о торге/скидке и утверждение, что он есть или будет. «Торга нет», «про цену
 * напишем в личку» и «цена 65 000 $» остаются. Съели весь ответ — нейтральная фраза без обещания на языке ответа.
 * Одна дверь: зовётся из `cleanPublicCommentReply`, через которую идут все публичные ответы (Instagram/Facebook под
 * постом, YouTube, комментарии Telegram-группы).
 */
const BARGAIN_WORD = new RegExp(`${BW}(?:торг|скидк|уступ|савдо|тахфиф|арзон)`, "iu");
const AFFIRM_WORD = new RegExp(
  `${BW}(?:есть|будет|бывает|возмож|уместен|уместна|всегда|обязательно|[ҳх]аст|мешава|меша|мекун|дорем|мумкин|ҳамеша|хамеша)`,
  "iu"
);
const NEGATED = new RegExp(`${BW}(?:нет|не\\s+будет|невозмож|нест|намешава|нашава|намекун)`, "iu");
const TAJIK_LETTER = /[ӣӯҳқғҷ]/iu;

export const PUBLIC_BARGAIN_FALLBACK = {
  ru: "Цену агент обсуждает с собственником.",
  tg: "Нархро агенти мо бо соҳибхона муҳокима мекунад.",
} as const;

export function promisesBargain(sentence: string): boolean {
  return BARGAIN_WORD.test(sentence) && AFFIRM_WORD.test(sentence) && !NEGATED.test(sentence);
}

/**
 * Предложение с обещанием: сперва режется только часть после запятой («Цена 65 000 $, торг есть.» → «Цена 65 000 $.»),
 * и лишь если обещание в каждой части — предложение уходит целиком.
 */
function dropPromiseClauses(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?])[ \t]+/)
        .map((sentence) => {
          if (!promisesBargain(sentence)) return sentence;
          const end = /[.!?]+$/u.exec(sentence.trimEnd())?.[0] ?? "";
          const body = sentence.trimEnd().slice(0, sentence.trimEnd().length - end.length);
          const clauses = body.split(/,\s*/u).filter((clause) => clause.trim() && !promisesBargain(clause));
          if (!clauses.length) return "";
          const rest = `${clauses.join(", ")}${end || "."}`.trimStart();
          return rest.charAt(0).toLocaleUpperCase("ru") + rest.slice(1);
        })
        .join(" ")
    )
    .join("\n");
}

/** Убирает из публичного ответа обещания торга. Ответ без них возвращается как есть. */
export function stripPublicBargainPromise(text: string): string {
  if (!text.trim() || !BARGAIN_WORD.test(text)) return text;
  const kept = keepSentences(dropPromiseClauses(text), (sentence) => !!sentence.trim()).trim();
  if (kept) return kept;
  return TAJIK_LETTER.test(text) ? PUBLIC_BARGAIN_FALLBACK.tg : PUBLIC_BARGAIN_FALLBACK.ru;
}
