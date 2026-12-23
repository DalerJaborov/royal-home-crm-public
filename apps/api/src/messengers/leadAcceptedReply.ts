import { outsideAreaAcceptedText } from "../lib/serviceArea.js";
import type { ChatMessage } from "../ai/client.js";
import { detectClientLanguage } from "../ai/clientLanguage.js";
import { shortAgentReply } from "../ai/shortAgentReply.js";
import { type LeadDraft } from "../ai/leadDraft.js";
import { handoffInstruction } from "../lib/handoffPromise.js";
import type { FallbackText } from "./replyChain.js";
import { PUBLIC_AGENCY_CONTACT } from "../lib/publicAgencyContact.js";
import { RECRUITMENT_CONTACT } from "@royal-home/shared";

/**
 * ОТВЕТ «ЗАЯВКА ПРИНЯТА» — ОДИН НА ВСЕ КАНАЛЫ (Dan 03.10.2026, «один мозг»;
 * аудит audit-1, находки 4 и 15). Раньше так отвечали только каналы Meta и сайт
 * (messengers/conversation.ts::acceptLead), а Telegram и Direct Messages канала
 * слали зашитое русское «Спасибо! Заявка принята. Наш агент свяжется…» — таджику
 * по-русски, и клиенту из другого города с обещанием звонка, которого не будет.
 *
 * Здесь только сам текст. Запись в переписку и отправка — у канала.
 */

/**
 * Честный ответ для «другой город»: клиент сам оставил номер или прислал данные
 * объекта, заявка заведена (kind=OTHER, без агента), но звонка не будет — и
 * обещать его нельзя (владелец 17.09.2026). Одна формулировка на все поверхности:
 * та же строка, что в ai/leadQualifier.ts (SCENARIO_SELL) и messengers/comments.ts
 * (COMMENT_SCENARIO_RULES).
 */
export function otherCityAcceptedReply(language: ReturnType<typeof detectClientLanguage>): string {
  return outsideAreaAcceptedText(language === "ru" ? "ru" : "tg");
}

/**
 * ОБЩЕЕ ПРАВИЛО ДЛЯ ЛЮБОЙ ПРИЧИНЫ "ПРОЧЕГО ОБРАЩЕНИЯ" (владелец 17.09.2026,
 * доразбор того же дня: нашли, что то же самое обещание звонка уходило и
 * электрику, и продавцу участка, и любому другому kind=OTHER — не только
 * «другому городу»). Раз агент этой заявке не назначается вообще, обещать
 * звонок нельзя ни для какой причины — нейтральный честный ответ вместо
 * "агент скоро свяжется". Причина по-прежнему пишется в заметку заявки
 * (requirementsNotes/label, decision.label выше по стеку) — меняется только
 * то, что говорится КЛИЕНТУ, а не то, что видит руководство в карточке.
 *
 * intent=job ("работа") сюда не попадает вообще: ветка кандидата во всех
 * каналах возвращает результат раньше, до этого места.
 */
export function otherInquiryAcceptedReply(language: ReturnType<typeof detectClientLanguage>): string {
  return language === "ru"
    ? "Записали, спасибо. Если сможем помочь, напишем."
    : "Сабт кардем, раҳмат. Агар кӯмак карда тавонем, менависем.";
}

/** Запасная фраза, если модель не дала текста подтверждения. */
export const FALLBACK_ACCEPTED: FallbackText = {
  tg: "Раҳмат! Дархост қабул шуд. Мутахассис ба зудӣ тамос мегирад.",
  ru: "Спасибо! Заявку приняли, специалист скоро свяжется с вами.",
};

/**
 * Текст подтверждения заявки. null — модель не ответила; канал берёт
 * FALLBACK_ACCEPTED на языке клиента.
 *
 * НИКАКОГО «АГЕНТ СВЯЖЕТСЯ» ДЛЯ ЛЮБОГО kind=OTHER (владелец 17.09.2026): у
 * «Прочих обращений» агента нет вообще, значит и обещание не годится. «Другой
 * город» получает свою фразу с упоминанием Душанбе, остальные причины —
 * нейтральный текст. Для обычной заявки — короткая фраза модели на языке
 * клиента с именем агента и реальным сроком звонка (решение Dan 02.10.2026,
 * lib/handoffPromise.ts): ночью — «завтра после 9:30», а не ложное «скоро».
 */
export async function leadAcceptedReply(input: {
  kind: string;
  /** Причина «другой город» (ai/leadKind.ts::isOtherCityReason). */
  otherCity: boolean;
  /** Карточка заведена сейчас, а не найдена уже существующая. */
  created: boolean;
  clientId: string;
  /** Переписка ДО этого хода. */
  history: ChatMessage[];
  /** Что клиент сказал этим ходом (с номером). */
  saidText: string;
  /** Слова клиента за весь разговор — по ним язык готовой фразы. */
  clientWords: string;
  name?: string;
  draft: LeadDraft;
  conversationId: string;
  /** Имя клиенту неизвестно — спросить его последней фразой. */
  askName: boolean;
  /** Спросить про запасной номер (только там, где канал умеет его принять). */
  askExtraPhones: boolean;
}): Promise<string | null> {
  const { kind, otherCity, created, clientId, history, saidText, clientWords, name, draft, conversationId } = input;
  if (kind === "OTHER") {
    return otherCity
      ? otherCityAcceptedReply(detectClientLanguage(clientWords || saidText))
      : otherInquiryAcceptedReply(detectClientLanguage(clientWords || saidText));
  }
  return shortAgentReply(
    [...history, { role: "user", content: saidText }],
    (created
      ? "Клиент только что оставил номер телефона, заявка оформлена. Тепло поблагодари. " +
        (await handoffInstruction(clientId)) +
        " Больше ничего не проси."
      : "У клиента уже была заявка. Тепло скажи об этом. " + (await handoffInstruction(clientId))) +
      (input.askName
        ? " Клиент не назвал своё имя. Одной короткой фразой, тем же тёплым тоном, уточни, как его зовут " +
          "(например: «Айнан кӣ мешавед?» / «Кстати, как вас зовут?») — без давления, вопрос последний."
        : "") +
      (input.askExtraPhones
        ? " Также одной короткой фразой спроси, есть ли у клиента ещё номера телефона, по которым с ним " +
          "можно связаться (например: «Ва боз рақами дигаре доред, ки бо шумо тамос гирем?» / «И ещё — " +
          "есть другой номер, на который можно позвонить?») — не давить, просто уточнить."
        : ""),
    { name, draft },
    conversationId
  );
}

/** Заявку оформить не вышло — звоните нам (тот же текст во всех каналах). */
export const FALLBACK_ACCEPT_ERROR: FallbackText = {
  tg: `Бубахшед, ҳозир дархостро гирифта наметавонам. Хоҳиш мекунем, занг занед: ${PUBLIC_AGENCY_CONTACT.phone}.`,
  ru: `Извините, сейчас не получается принять заявку. Позвоните, пожалуйста: ${PUBLIC_AGENCY_CONTACT.phone}.`,
};

/**
 * Клиент скрепкой прислал ЧУЖОЙ контакт (визитку из телефонной книги) — заявку по
 * нему не оформляем (26.08.2026), просим свой номер. Без «лутфан»: фраза идёт
 * мимо cleanOutgoingReply, и правила стиля держит она сама.
 */
export const FOREIGN_CONTACT_REPLY: FallbackText = {
  tg: "Ин рақами шахси дигар ба назар мерасад. Агар дархост гузоштан хоҳед, бемалол рақами худатонро нависед.",
  ru: "Похоже, это контакт другого человека. Если хотите оставить заявку, напишите, пожалуйста, свой номер телефона.",
};

/**
 * Кандидат на вакансию оставил номер. Обещать звонок нельзя (SCENARIO_JOB,
 * владелец 20.09.2026: «просто сказать, что ваша заявка будет рассмотрена»), а
 * «принята» законно только после рассказа о себе — иначе благодарим и просим
 * рассказать (lib/jobApplications.ts::candidateStoryCollected).
 */
export const JOB_CONTACT_PHONE = RECRUITMENT_CONTACT.phone;
export const JOB_CONTACT_REPLY: FallbackText = {
  tg:
    "Ҷойҳои кори кушода:\nМенеҷери фурӯши амволи ғайриманқул\n" +
    `Дар бораи кор ҳамаи тафсилотро ${RECRUITMENT_CONTACT.name} мегӯяд. Ба ӯ занг занед: ${RECRUITMENT_CONTACT.phone}.`,
  ru:
    "Открытая вакансия:\nМенеджер по продаже недвижимости\n" +
    `Все подробности о работе расскажет ${RECRUITMENT_CONTACT.name}. Позвоните ему: ${RECRUITMENT_CONTACT.phone}.`,
};
/** Решение владельца 12.12.2026: кандидатов не опрашиваем, отправляем звонить (с 16.12.2026 — Баходуру, packages/shared/src/recruitmentContact.ts). */
export const JOB_ACCEPTED_REPLY: FallbackText = JOB_CONTACT_REPLY;
export const JOB_TELL_ABOUT_YOURSELF: FallbackText = JOB_CONTACT_REPLY;
