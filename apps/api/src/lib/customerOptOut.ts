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
import { leadOnlyCallRefused } from "../ai/leadOnlyMode.js";
import { clientAskedForCallback } from "../ai/operatorHandoff.js";
import { prisma } from "../db.js";
import { NEWER_INPUT_PENDING, NEWER_INPUT_RESUMED } from "./customerNewerInboxInput.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { isClosingMessage } from "./botFollowUps.js";
import { ackReactionCandidate } from "../ai/ackTurnDoor.js";
import { clientTalksBusiness } from "../messengers/sharedMedia.js";
import { hasOptedOutOfContact, revokeRobotCallAllowOnOptOut } from "./robotCallPolicy.js";
import { logTimeline } from "./timeline.js";
import { isOptOutMessage, isOptOutReplyLine, negatesInterest, OPT_OUT_REPLY_LINES, optOutContentless, type OptOutReplyLanguage } from "./optOutPhrases.js";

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

/** Слова о покупке, продаже или жилье (тот же словарь, что снимает отметку «не писать»). Чистая. */
export function talksBuyOrSell(text: string): boolean {
  return clientTalksBusiness(text) || BUY_SELL.test(text);
}

/** Прощание с делом: «не хочу квартиру», «уже купил, спасибо» (без нового желания). Чистая. */
export function farewellToDeal(text: string): boolean {
  return negatesInterest(text) || (DONE.test(text) && !DESIRE.test(text));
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
 * Какие слова судит шаг: пачка склеенных сообщений — один ход. Вся пачка — отказ → она. Последнее сообщение решает
 * само, только если раньше в пачке нет ничего по делу («Здравствуйте» / «ок» + «не пишите мне» = отказ). Есть дело
 * раньше («Хочу продать квартиру, 2 комнаты» + «Не пишите мне») — судится вся пачка, то есть обычный ход и заявка
 * (ревью 24.12.2026). Одна функция на оба мозга и на дверь отметки.
 */
export function optOutStepText(merged: string): string {
  const parts = merged.split("\n").map(part => part.trim()).filter(Boolean);
  if (parts.length <= 1 || isOptOutMessage(merged)) return merged;
  return parts.slice(0, -1).every(part => optOutContentless(part) || ackReactionCandidate(part)) ? parts.at(-1)! : merged;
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
  // Голый «не звоните / занг назанед» — не отказ от переписки, а «только не звонить» (ревью 24.12.2026): отметка
  // noCallAt закрывает робота и автоперезвон по всем чатам человека. Защита по умолчанию — без рубильника отказа.
  await recordNoCall(input.conversationId, text, input.at).catch((err) =>
    console.error("[opt-out] отметка «не звонить»:", err instanceof Error ? err.message : err));
  const optOut = !!text && isOptOutMessage(text);
  const release = !optOut && !!text && optOutReleaseIntent(text);
  if (!optOut && !release) return "none";
  if (!(await optOutSwitchOn())) return "off";
  // Пачка — один ход (ревью 24.12.2026): «Хочу продать квартиру, 2 комнаты» и следом «Не пишите мне» — обычный ход и
  // заявка, отметку не ставим. Пачка — буфер склейки старого пути и реплики ещё не прошедшего хода ядра.
  if (optOut && await burstHasBusiness(input.conversationId, text)) return "none";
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

/**
 * «Только не звонить»: ставит noCallAt на эту переписку (робот смотрит её по всем чатам человека); новый номер или
 * просьба позвонить снимает её во всех чатах. Признак — та же дверь, что у оператора заявок (noCall,
 * ai/leadOnlyMode.ts::leadOnlyCallRefused): только отказ от звонка; «не звоните, позвоните завтра», жалоба «почему не звоните» и «номер не дам» — не отметка.
 */
async function recordNoCall(conversationId: string, text: string, at: Date): Promise<void> {
  if (!text) return;
  if (textHasPhone(text) || clientAskedForCallback([text])) {
    const related = await relatedConversationIds(conversationId);
    await prisma.botConversation.updateMany({ where: { id: { in: related }, noCallAt: { lt: at } }, data: { noCallAt: null } });
    return;
  }
  if (leadOnlyCallRefused(text)) {
    await prisma.botConversation.updateMany({ where: { id: conversationId, noCallAt: null }, data: { noCallAt: at } });
  }
}

/**
 * В той же пачке до отказа есть сообщение по делу. Пачка — только то, что ещё не стало отдельным ходом (ревью
 * 24.12.2026): у старого пути — буфер склейки (pendingMessages), у ядра — реплики, чей ход ещё не прошёл (тикет
 * RECEIVED/CLAIMED) или отложен ради более нового сообщения (HELD newer_input_*: ядро несёт их слова в этот ход). Деловое сообщение, оставшееся без ответа (бот выключен, пауза, сбой), — уже не пачка: «Удалите
 * меня» через три минуты ставит отметку. Сбой чтения — «нет» (отметка как раньше).
 */
async function burstHasBusiness(conversationId: string, text: string): Promise<boolean> {
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { messages: true, pendingMessages: true } })
    .catch(() => null);
  if (!row) return false;
  const earlier: string[] = [];
  if (Array.isArray(row.pendingMessages)) for (const part of row.pendingMessages) if (typeof part === "string" && part.trim() !== text) earlier.push(part);
  const tail: Array<{ content: string; eventKey: string }> = [];
  const messages = Array.isArray(row.messages) ? row.messages as Array<{ role?: unknown; content?: unknown; deliveryStatus?: unknown;
    customerPropertyAdmission?: { eventKey?: unknown } | null }> : [];
  let ownSeen = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    if (m.role === "assistant") { if (m.deliveryStatus === "failed") continue; break; }
    if (m.role !== "user" || typeof m.content !== "string") continue;
    // Ядро записывает реплику до двери отметки: свою (последнюю с тем же текстом) не считаем.
    if (!ownSeen && m.content.trim() === text) { ownSeen = true; continue; }
    const key = m.customerPropertyAdmission?.eventKey;
    if (typeof key === "string") tail.push({ content: m.content, eventKey: key });
  }
  if (tail.length) {
    const pending = await prisma.customerPropertyIngressTicket.findMany({ where: { eventKey: { in: tail.map(t => t.eventKey) },
      tombstonedAt: null, OR: [{ processingState: { in: ["RECEIVED", "CLAIMED"] } },
        { processingState: "HELD", errorCode: { in: [NEWER_INPUT_PENDING, NEWER_INPUT_RESUMED] } }] }, select: { eventKey: true } }).catch(() => []);
    const open = new Set(pending.map(t => t.eventKey));
    for (const t of tail) if (open.has(t.eventKey)) earlier.push(t.content);
  }
  return earlier.some(part => !optOutContentless(part) && !ackReactionCandidate(part));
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
