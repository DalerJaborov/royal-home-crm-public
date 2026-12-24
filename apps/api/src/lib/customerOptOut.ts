/**
 * «НЕ ПИШИТЕ МНЕ» = ОТКАЗ ОТ НАШЕЙ ИНИЦИАТИВЫ — ОДНА ДВЕРЬ ОТМЕТКИ (поток O, 24.12.2026; audit/parity-24-12 п.1).
 *
 * Отметка — `BotConversation.optedOutAt`. Её смысл: МЫ первыми не пишем и не звоним (напоминания, реактивация,
 * робот-звонки и автоперезвон, просьба номера, предложения). На собственное новое обращение человека бот отвечает
 * как обычно — молчать в ответ на вопрос невежливо, а запрет касается именно нашей инициативы.
 *
 * До 24.12 отметку писал только старый ход (messengers/conversation.ts), а ядро читало её как полный запрет хода
 * (customerPrincipal.ts): клиент, однажды попросивший не писать, больше никогда не получал ответа, даже на свой вопрос.
 * Теперь:
 *  - пишет и снимает отметку только `recordCustomerOptOut` — его зовёт общая дверь входящего
 *    (lib/inboundSideEffects.ts) для обоих мозгов, и ядро — для расшифровки голосового;
 *  - ответ «больше не будем писать» решает чистая `customerOptOutTurnStep` — одна на оба мозга: фраза один раз,
 *    на повтор отказа и «ок/спасибо» после неё — тишина;
 *  - тот, кто пишет или звонит ПЕРВЫМ, спрашивает `initiativeOptedOut` (по всем чатам человека: карточка и досье).
 *  - ядро отметку как запрет хода больше не читает (customerState.ts, customerPrincipal.ts), а её запись не двигает
 *    ревизии обращения (миграция 20261224180000_opt_out_initiative_only).
 *
 * Рубильник `botOptOutReplyEnabled` (ВКЛ): выключен — отметка не ставится и не снимается, фразы нет. Прежние отметки
 * по-прежнему закрывают инициативу. Сбой чтения рубильника — как включён: защищаем человека по умолчанию.
 */
import { textHasPhone } from "./phoneTextMask.js";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { isClosingMessage } from "./botFollowUps.js";
import { ackReactionCandidate } from "../ai/ackTurnDoor.js";
import { clientTalksBusiness } from "../messengers/sharedMedia.js";
import { hasOptedOutOfContact, revokeRobotCallAllowOnOptOut } from "./robotCallPolicy.js";
import { logTimeline } from "./timeline.js";
import { isOptOutMessage, isOptOutReplyLine, negatesInterest, OPT_OUT_REPLY_LINES, type OptOutReplyLanguage } from "./optOutPhrases.js";

export { isOptOutMessage, isOptOutReplyLine, OPT_OUT_REPLY_LINES };

export async function optOutSwitchOn(): Promise<boolean> {
  return automationSwitchOn("botOptOutReplyEnabled").catch(() => true);
}

/** Слова покупки/продажи/съёма сверх общей двери «о деле» (clientTalksBusiness): «двушка», «ищу», «харидан». */
const BUY_SELL = /(купить|куплю|покупа|продать|продаю|продам|ищу|снять|сниму|аренд|однушк|двушк|тр[её]шк|комнатн|квартир|участ|хона|ҳавлӣ|хавли|харидан|мехарам|мехарем|фурӯш|фуруш|ичора|иҷора)/iu;
/** Явное желание: «хочу», «ищу», «нужна», «покажите», «продаю», «мехоҳам», «лозим» (не «лозим нест»). */
const DESIRE = /(?<![\p{L}])(хочу|хотим|хотел\p{L}*|ищу|ищем|нужн\p{L}*|интересу\p{L}*|куплю|купить|покупаю|продам|продаю|продать|сниму|снять|арендовать|покаж\p{L}*|пришлите|скиньте|подбер\p{L}*|мехоҳ\p{L}*|мехох\p{L}*|мехар\p{L}*|мефурӯш\p{L}*|мефуруш\p{L}*|лозим(?!\s+нест)|даркор(?!\s+нест)|kerak(?!\s+emas)|sotaman|olaman|istayman)(?![\p{L}])/iu;
/** Вопрос о деле: знак вопроса или вопросительное слово. */
const QUESTION = /[?？؟]|(?<![\p{L}])(сколько|почём|почем|какие|какая|какой|где|есть\s+ли|чанд|куҷо|кучо|нархаш|narxi|qancha)(?![\p{L}])/iu;
/** «Уже купил / нашли / продан / харидам» — прощание с делом, а не новое обращение. */
const DONE = /(?<![\p{L}])(купил\p{L}*|нашл\p{L}*|нашел|нашёл|продал\p{L}*|продан\p{L}*|снял\p{L}*|харид(ам|ем|ед)|ёфт(ам|ем)|фурӯхт(ам|ем)|фурухт(ам|ем))(?![\p{L}])/iu;
/**
 * Снимает отметку только ЯВНОЕ новое обращение о деле (ревью 24.12.2026): желание или вопрос о покупке/продаже, или
 * номер телефона. Не снимают: сам отказ, «ок/спасибо», «не хочу квартиру», прощание «я уже купил, спасибо».
 */
export function optOutReleaseIntent(text: string): boolean {
  const value = text.trim();
  if (!value || isOptOutMessage(value) || negatesInterest(value)) return false;
  if (textHasPhone(value)) return true;
  const desire = DESIRE.test(value);
  if (DONE.test(value) && !desire) return false;
  return (desire || QUESTION.test(value)) && (clientTalksBusiness(value) || BUY_SELL.test(value));
}

export type OptOutTurnStep = "reply" | "quiet" | "none";
/**
 * Что делает бот на ЭТО сообщение (чистая, одна на оба мозга). `lastBotText` — последняя наша реплика в переписке;
 * по ней узнаётся «фраза уже звучала» без отдельной памяти и без гонки с записью отметки.
 *  - отказ, а фразы ещё не было → "reply": одна вежливая фраза без модели;
 *  - отказ повторно → "quiet";
 *  - после фразы «ок / спасибо / пока» → "quiet" (не реакция и не «пожалуйста»);
 *  - всё остальное → "none": обычный ответ (собственное обращение человека).
 */
export function customerOptOutTurnStep(input: { text: string; marked: boolean; lastBotText: string | null | undefined }): OptOutTurnStep {
  const text = input.text.trim();
  if (!text) return "none";
  const answered = isOptOutReplyLine(input.lastBotText);
  if (isOptOutMessage(text)) return answered ? "quiet" : "reply";
  if (input.marked && answered && (ackReactionCandidate(text) || isClosingMessage(text))) return "quiet";
  return "none";
}

/**
 * Какие слова судит шаг: пачка склеенных сообщений — один ход. Вся пачка — отказ → она; иначе последнее сообщение
 * пачки («Здравствуйте» + «не пишите мне» = отказ). Одна функция на оба мозга.
 */
export function optOutStepText(merged: string): string {
  if (isOptOutMessage(merged)) return merged;
  return merged.split("\n").map(part => part.trim()).filter(Boolean).at(-1) ?? merged;
}

export function optOutReplyLine(language: string | null | undefined): string {
  return OPT_OUT_REPLY_LINES[(language === "tg" ? "tg" : "ru") as OptOutReplyLanguage];
}

export type OptOutMarkResult = "marked" | "already" | "released" | "none" | "off";

/**
 * Записать отказ или снять отметку по словам клиента. Идемпотентно: повторная доставка и повторный вызов ядром
 * ничего не дублируют. `at` — время ЭТОГО сообщения: снимаются только отметки старше него (отказ и обращение в одной
 * пачке не гасят друг друга). Отметка ставится на эту переписку; снимается на всех чатах этого человека.
 */
export async function recordCustomerOptOut(input: { conversationId: string; text: string; at: Date }): Promise<OptOutMarkResult> {
  const text = input.text.trim();
  const optOut = !!text && isOptOutMessage(text);
  const release = !optOut && !!text && optOutReleaseIntent(text);
  if (!optOut && !release) return "none";
  if (!(await optOutSwitchOn())) return "off";
  if (optOut) {
    const set = await prisma.botConversation.updateMany({ where: { id: input.conversationId, optedOutAt: null }, data: { optedOutAt: input.at } });
    // Клиент снова просит не беспокоить — разрешение руководства звонить роботом вопреки прежней просьбе гаснет (П3).
    await revokeRobotCallAllowOnOptOut(input.conversationId).catch((err) =>
      console.error("[opt-out] отзыв разрешения робота:", err instanceof Error ? err.message : err));
    if (set.count === 1) await noteOnCard(input.conversationId, "marked");
    return set.count === 1 ? "marked" : "already";
  }
  const related = await relatedConversationIds(input.conversationId);
  const cleared = await prisma.botConversation.updateMany({ where: { id: { in: related }, optedOutAt: { lt: input.at } }, data: { optedOutAt: null } });
  if (cleared.count > 0) await noteOnCard(input.conversationId, "released");
  return cleared.count > 0 ? "released" : "none";
}

/** Эта переписка и другие чаты того же человека (карточка или досье). */
async function relatedConversationIds(conversationId: string): Promise<string[]> {
  const conv = await prisma.botConversation.findUnique({ where: { id: conversationId },
    select: { clientId: true, contactProfileId: true, contactProfile: { select: { clientId: true } } } });
  const clientId = conv?.clientId ?? conv?.contactProfile?.clientId ?? null;
  const or: Array<Record<string, unknown>> = [{ id: conversationId }];
  if (clientId) or.push({ clientId }, { contactProfile: { is: { clientId } } });
  if (conv?.contactProfileId) or.push({ contactProfileId: conv.contactProfileId });
  const rows = await prisma.botConversation.findMany({ where: { OR: or }, select: { id: true }, take: 50 });
  return [...new Set([conversationId, ...rows.map(row => row.id)])];
}

/** Обычная запись в историю карточки (без задачи и без пуша): агент видит, почему ему не напоминают. Не бросает. */
async function noteOnCard(conversationId: string, kind: "marked" | "released"): Promise<void> {
  try {
    const conv = await prisma.botConversation.findUnique({ where: { id: conversationId },
      select: { clientId: true, contactProfile: { select: { clientId: true } } } });
    const clientId = conv?.clientId ?? conv?.contactProfile?.clientId ?? null;
    if (!clientId) return;
    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { deletedAt: true, assignedAgentId: true } });
    if (!client || client.deletedAt) return;
    await logTimeline({ clientId, actor: { kind: "ai", source: "customer-opt-out", subjectAgentId: client.assignedAgentId }, type: "SYSTEM",
      notes: kind === "marked"
        ? "Клиент попросил больше ему не писать. Бот, напоминания, рассылки и робот-звонки первыми ему не пишут; если клиент напишет сам, бот ответит."
        : "Клиент снова обратился сам: отметка «не писать» снята." });
  } catch (err) {
    console.error("[opt-out] запись в историю карточки:", err instanceof Error ? err.message : err);
  }
}

/**
 * ДЛЯ ВСЕХ, КТО ПИШЕТ ИЛИ ЗВОНИТ ПЕРВЫМ: просил ли человек не писать — в этой переписке ИЛИ в любом другом своём чате
 * (та же карточка или то же досье). Сбой чтения — «просил» (лучше пропустить напоминание, чем написать против просьбы).
 * Строка — id чата бота; объект — человек по карточке (`clientId`) и, если есть, чат бота. Отправителю, у которого чат
 * Telegram, передать `clientId`: вид чата ничего не решает (ревью 24.12.2026, сторож opt-out-initiative-guard).
 */
export async function initiativeOptedOut(target: string | { clientId?: string | null; conversationId?: string | null }): Promise<boolean> {
  const { clientId: givenClientId = null, conversationId = null } = typeof target === "string" ? { conversationId: target } : target;
  try {
    const conv = conversationId ? await prisma.botConversation.findUnique({ where: { id: conversationId },
      select: { optedOutAt: true, clientId: true, contactProfileId: true, contactProfile: { select: { clientId: true } } } }) : null;
    if (conv?.optedOutAt) return true;
    const clientId = givenClientId ?? conv?.clientId ?? conv?.contactProfile?.clientId ?? null;
    const contactProfileId = conv?.contactProfileId ?? null;
    if (!clientId && !contactProfileId) return false;
    return await hasOptedOutOfContact({ clientId, contactProfileId });
  } catch {
    return true;
  }
}
