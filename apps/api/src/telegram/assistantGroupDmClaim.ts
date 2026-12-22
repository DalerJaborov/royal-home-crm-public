import { BW, EW } from "../ai/wordBoundary.js";

/**
 * «ОТВЕТИЛА В ЛИЧКУ» БЕЗ ЛИЧКИ (ревью 22.12.2026). Модель в группе иногда пишет «Ответила вам в личку» или «Отправила
 * в личные сообщения», хотя в этом ходе ничего в личку не уходило: человек ждёт ответ, которого нет. Правило владельца
 * «запрет боту = промпт + код»: в промпте это сказано (promptSections.ts), здесь проверяется кодом. Перед отправкой в группу,
 * если в личку в этом ходе ничего не отправлено (`privateSent`), предложение с таким заявлением заменяется на «Спросите
 * меня в личке» (по-таджикски «Дар паёми шахсӣ аз ман пурсед»). Таджикский узнаётся и без таджикских букв.
 */
export const ASK_ME_PRIVATELY: Record<"ru" | "tg", string> = {
  ru: "Спросите меня в личке.",
  tg: "Дар паёми шахсӣ аз ман пурсед.",
};

const SENTENCE_END = /(?<=[.!?\n])/u;

/**
 * Только слова Шабнам О СЕБЕ: женский род («отправила») или «отправлено вам», по-таджикски первое лицо («навиштам»).
 * «Клиент написал в личку», «в личку написали 12 клиентов», «мизоҷ ба личка навишт» — рассказ о других, его не трогаем.
 */
const RU_VERB = "(?:ответила|отправила|написала|прислала|скинула|переслала|выслала|отослала|направила)";
const RU_PASSIVE = "(?:отправлен|выслан|переслан|скинут)[аоы]?";
const RU_PRIVATE = "(?:в\\s+(?:личк\\p{L}*|лс|личные\\s+сообщения|личные|личный\\s+чат|личном\\s+чате)|лично\\s+(?:вам|тебе))";
const RU_CLAIMS = [
  new RegExp(`${BW}${RU_VERB}${EW}[^.!?\\n]*${BW}${RU_PRIVATE}${EW}`, "iu"),
  new RegExp(`${BW}${RU_PRIVATE}${EW}[^.!?\\n]*${BW}${RU_VERB}${EW}`, "iu"),
  new RegExp(`${BW}${RU_PASSIVE}\\s+(?:вам|тебе)${EW}[^.!?\\n]*${BW}${RU_PRIVATE}${EW}`, "iu"),
];
/** Перед глаголом назван кто-то другой: «Мадина отправила…» (имя без запятой), «она», «клиентка», «кто». Обращение «Мадина, …» — не он. */
const RU_OTHER_ACTOR = new RegExp(`${BW}(?:она|кто|клиентка|покупательница|продавщица|хозяйка|коллега|стажёрка|стажерка)${EW}[^.!?\\n]*${BW}${RU_VERB}${EW}`, "iu");
const RU_NAMED_ACTOR = new RegExp(`${BW}\\p{Lu}\\p{Ll}+[ая]\\s+(?:[^,.!?\\n]*\\s)?${RU_VERB}${EW}`, "u");
const TG_CLAIM = new RegExp(
  `(?:ба|дар)\\s+(?:паём(?:и|и\\s+шахс[иӣ])|чат(?:и)?\\s+шахс[иӣ]|лич?к\\p{L}*)[^.!?\\n]*${BW}(?:фиристода?[ае]м|фиристода\\s+шуд|навишта?[ае]м|[ҷч]авоб\\s+дода?[ае]м)${EW}` +
    `|(?:ba|dar)\\s+(?:payomi|chati)\\s+(?:shaxsi|shakhsi|shahsi)[^.!?\\n]*(?:firistodam|navishtam|javob\\s+dodam)`,
  "iu",
);

/** Есть ли в тексте заявление «ответила/отправила в личку». */
export function claimsPrivateReply(text: string): boolean {
  return text.split(SENTENCE_END).some((part) =>
    TG_CLAIM.test(part) || (RU_CLAIMS.some((re) => re.test(part)) && !RU_OTHER_ACTOR.test(part) && !RU_NAMED_ACTOR.test(part)));
}

/** Заменить предложения-заявления на «Спросите меня в личке»; остальной текст не трогаем. */
export function stripFalsePrivateClaim(text: string, opts: { privateSent: boolean; language?: "ru" | "tg" }): string {
  if (opts.privateSent || !claimsPrivateReply(text)) return text;
  const tg = opts.language === "tg" || (opts.language === undefined && /[ҳқғӣӯҷ]/iu.test(text));
  const replacement = ASK_ME_PRIVATELY[tg ? "tg" : "ru"];
  const parts = text.split(SENTENCE_END);
  const out: string[] = [];
  let replaced = false;
  for (const part of parts) {
    if (claimsPrivateReply(part)) {
      if (!replaced) out.push(`${/^\s*/u.exec(part)?.[0] ?? ""}${replacement}${/\n$/.test(part) ? "\n" : ""}`);
      replaced = true;
    } else out.push(part);
  }
  return out.join("").replace(/[ \t]+\n/g, "\n").trim();
}
