import { maskAssistantContacts } from "../lib/assistantContacts.js";
import { BW } from "../ai/wordBoundary.js";
import { textHasPhone } from "../lib/phoneTextMask.js";

/**
 * НОМЕРА ТЕЛЕФОНОВ ИЗ РАБОЧЕЙ ГРУППЫ — ТОЛЬКО В ЛИЧКУ (владелец 28.11.2026, рубильник shabnamGroupPrivacyStrictEnabled).
 *
 * Правило владельца (поздняя правка 28.11): имена клиентов, объекты, цены, статусы, кто ведёт объект — не секрет,
 * пишутся в группу спокойно. Конфиденциальны только НОМЕРА ТЕЛЕФОНОВ (и паспортные или финансовые данные — они в
 * группе закрыты и так: GROUP_HIDDEN_TOOLS, GROUP_HIDDEN_PERMISSIONS). Номер в группу не пишется никогда.
 *
 * Как устроено:
 *  - в группе по-прежнему снято право clients.viewPhone, ответ в группу всегда проходит маску телефонов;
 *  - спросили НОМЕР (asksForPhone) и у спросившего есть право его видеть — на этот ход право возвращается, модель
 *    отвечает как обычно; если в ответе есть номер (replyHasPhone), ответ целиком уходит в привязанную личку
 *    спросившего, а в группу — тот же ответ под маской и строка GROUP_PHONE_SENT;
 *  - лички нет или Telegram отказал — в группу маска и GROUP_PHONE_ASK_DM: номера в группе ноль в любом исходе;
 *  - ВЫКЛ — прежнее: номер в группе скрыт маской, в личку ничего не уходит.
 */

/**
 * Просьба о номере: «номер клиента», «дай телефон», «контакт собственника», «рақами мизоҷ», «телефонашро».
 * Без \b по кириллице (ai/wordBoundary.ts). «Номер объекта ОБ-12» — не телефон: рядом «объект/ОБ/квартир».
 */
const PHONE_WORD = new RegExp(String.raw`${BW}(?:номер\p{L}*|телефон\p{L}*|тел\.|контакт\p{L}*|рақам\p{L}*|ракам\p{L}*)`, "iu");
const NOT_PHONE = new RegExp(String.raw`${BW}(?:номер\p{L}*|рақам\p{L}*)\s+(?:объект\p{L}*|об-?|квартир\p{L}*|дом\p{L}*|этаж\p{L}*|комнат\p{L}*|хона\p{L}*|ошёна\p{L}*|ошёна|ҳуҷра\p{L}*|карт\p{L}*)`, "iu");

export function asksForPhone(text: string): boolean {
  const t = text.toLowerCase();
  return PHONE_WORD.test(t) && !NOT_PHONE.test(t);
}

/** В ответе есть номер, который маска группы скрыла бы. */
export function replyHasPhone(text: string): boolean {
  return textHasPhone(text) || maskAssistantContacts(text) !== text;
}

export type GroupPrivacyLanguage = "ru" | "tg";

/** В группу под ответом, когда номер ушёл в личку. Женский род: это говорит она. */
export const GROUP_PHONE_SENT: Record<GroupPrivacyLanguage, string> = {
  ru: "Номер отправила вам в личку.",
  tg: "Рақамро ба паёми шахсии шумо фиристодам.",
};

/** В группу, когда лички нет или она не дошла: номера в группе всё равно ноль. */
export const GROUP_PHONE_ASK_DM: Record<GroupPrivacyLanguage, string> = {
  ru: "Номер в группу не пишу. Напишите мне в личку, там отправлю.",
  tg: "Рақамро дар гурӯҳ наменависам. Ба ман дар паёми шахсӣ нависед, он ҷо мефиристам.",
};

/** Первая строка в личке: откуда взялся ответ (человек мог спросить в нескольких группах). */
export const PRIVATE_PHONE_LEAD: Record<GroupPrivacyLanguage, string> = {
  ru: "Вы спросили номер в группе, вот он:",
  tg: "Шумо дар гурӯҳ рақам пурсидед, инак:",
};

export function groupPrivacyLanguage(language: string | null | undefined): GroupPrivacyLanguage {
  return language === "tg" || language === "mixed" ? "tg" : "ru";
}
