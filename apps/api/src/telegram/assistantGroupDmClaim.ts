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

const RU_CLAIM = new RegExp(
  `${BW}(?:ответил[аи]?|отправил[аи]?|написал[аи]?|прислал[аи]?|скинул[аи]?|переслал[аи]?|выслал[аи]?|отослал[аи]?|направил[аи]?)${EW}[^.!?\\n]*${BW}(?:в\\s+(?:личк\\p{L}*|лс|личные\\s+сообщения|личные|личный\\s+чат|личном\\s+чате)|лично\\s+вам)${EW}`,
  "iu",
);
const RU_CLAIM_REVERSED = new RegExp(`${BW}в\\s+(?:личк\\p{L}*|лс)${EW}[^.!?\\n]*${BW}(?:ответил[аи]?|отправил[аи]?|написал[аи]?|прислал[аи]?|скинул[аи]?)${EW}`, "iu");
const TG_CLAIM = new RegExp(
  `(?:ба|дар)\\s+(?:паём(?:и|и\\s+шахс[иӣ])|чат(?:и)?\\s+шахс[иӣ]|паёми\\s+шахс[иӣ]|лич?к\\p{L}*)[^.!?\\n]*${BW}(?:фиристод\\p{L}*|навишт\\p{L}*|ҷавоб\\s+дод\\p{L}*|javob\\s+dodam|firistodam|navishtam|чавоб\\s+дод\\p{L}*)${EW}` +
    `|(?:ba|dar)\\s+(?:payomi|payomi|chati)\\s+(?:shaxsi|shakhsi|shahsi)[^.!?\\n]*(?:firistodam|navishtam|javob\\s+dodam)`,
  "iu",
);

/** Есть ли в тексте заявление «ответила/отправила в личку». */
export function claimsPrivateReply(text: string): boolean {
  return RU_CLAIM.test(text) || RU_CLAIM_REVERSED.test(text) || TG_CLAIM.test(text);
}

/** Заменить предложения-заявления на «Спросите меня в личке»; остальной текст не трогаем. */
export function stripFalsePrivateClaim(text: string, opts: { privateSent: boolean; language?: "ru" | "tg" }): string {
  if (opts.privateSent || !claimsPrivateReply(text)) return text;
  const tg = opts.language === "tg" || (opts.language === undefined && /[ҳқғӣӯҷ]/iu.test(text));
  const replacement = ASK_ME_PRIVATELY[tg ? "tg" : "ru"];
  const parts = text.split(/(?<=[.!?\n])/u);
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
