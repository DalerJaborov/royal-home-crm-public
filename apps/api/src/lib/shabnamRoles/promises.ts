import { Prisma } from "../../generated/prisma/client.js";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import type { TelegramIncomingMessage } from "../../telegram/api.js";
import { escapeHtml } from "../../telegram/assistantReply.js";
import { sendStaffNotice } from "../../telegram/staffNotice.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { dushanbeWallClock, DUSHANBE_OFFSET_MS } from "../dushanbeTime.js";
import { findAgentByTelegramUserId } from "../telegramAgentLink.js";
import { BW, EW } from "../../ai/wordBoundary.js";
import { plainHumanText } from "./plainText.js";
import { isSubscribed } from "./subscriptions.js";
import { replacePhonesInText } from "../phoneTextMask.js";

/**
 * «КТО ЧТО ОБЕЩАЛ» (28.11.2026, бриф E п.4). Сотрудник пишет в подключённой группе «завтра скину документы»,
 * «позвоню вечером» — запоминаем обещание со сроком; в срок мягко напоминаем ЕМУ в личку (не в группу, без упрёка).
 * Написал потом в той же группе «скинул», «отправил», «готово» — обещание закрыто, напоминания нет.
 *
 * Распознавание — правилами, а не моделью: дёшево, на каждое сообщение группы, и ошибается в сторону молчания
 * (нет ясного глагола-действия и срока — не обещание). Время — по Душанбе.
 */

// Границы слов — BW/EW (ai/wordBoundary.ts): `\b` в JS по кириллице молчит, а без границ «напишу» ловится внутри
// «напишут» (третье лицо — обещание не автора).
const W = (alts: string) => new RegExp(`${BW}(?:${alts})${EW}`, "iu");
/** Глагол-обещание автора: я/мы сделаем. Третье лицо («покажут», «напишут») сюда не попадает. */
const ACTION = W("скину|скинем|отправлю|отправим|пришлю|пришлём|позвоню|перезвоню|наберу|напишу|загружу|выложу|подготовлю|сделаю|покажу|мефиристам|занг мезанам");
/** «Сделал» — утверждение в первом лице прошедшего времени. Вопрос («отправили?») ничего не закрывает. */
const DONE = W("скинул|скинула|отправил|отправила|прислал|прислала|позвонил|позвонила|перезвонил|перезвонила|написал|написала|загрузил|загрузила|сделал|сделала|готово|фиристодам");
const HOURS = new RegExp(`${BW}через\\s+(\\d{1,2})\\s*(?:час\\p{L}*|ч)${EW}`, "iu");
const MINUTES = new RegExp(`${BW}через\\s+(\\d{1,3})\\s*мин\\p{L}*${EW}`, "iu");
const has = (re: string) => new RegExp(`${BW}(?:${re})`, "iu");
const TOMORROW = has("завтра|фардо");
const AFTER_TOMORROW = has("послезавтра");
const EVENING = has("вечер|бегоҳ");
const MORNING = has("утр");
const TODAY = has("сегодня|имрӯз");
const SOON = W("сейчас|щас|скоро|ҳозир");

/** Срок обещания из слов: null — срока нет, значит и обещания нет. */
export function promiseDueAt(text: string, now = new Date()): Date | null {
  if (!ACTION.test(text)) return null;
  const wall = dushanbeWallClock(now);
  const at = (dayShift: number, hour: number) => {
    const d = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + dayShift, hour, 0, 0));
    return new Date(d.getTime() - DUSHANBE_OFFSET_MS);
  };
  const h = text.match(HOURS);
  if (h) return new Date(now.getTime() + Number(h[1]) * 3_600_000);
  const m = text.match(MINUTES);
  if (m) return new Date(now.getTime() + Math.max(15, Number(m[1])) * 60_000);
  if (AFTER_TOMORROW.test(text)) return at(2, 11);
  if (TOMORROW.test(text)) return at(1, EVENING.test(text) ? 19 : MORNING.test(text) ? 10 : 12);
  if (EVENING.test(text)) return wall.getUTCHours() < 19 ? at(0, 19) : at(1, 19);
  if (TODAY.test(text)) return wall.getUTCHours() < 18 ? at(0, 18) : new Date(now.getTime() + 2 * 3_600_000);
  if (SOON.test(text)) return new Date(now.getTime() + 60 * 60_000);
  return null;
}

/** «Сделал»: утверждение без вопроса, либо файл без подписи (прислал обещанный документ). */
export function isDoneMessage(msg: Pick<TelegramIncomingMessage, "text" | "caption" | "document" | "photo" | "video">): boolean {
  const text = (msg.text ?? msg.caption ?? "").trim();
  if (!text) return Boolean(msg.document || msg.photo?.length || msg.video);
  if (text.includes("?")) return false;
  return DONE.test(text) && !ACTION.test(text);
}

/** Что обещано — короткой цитатой, без телефонов. */
function quoteOf(text: string): string {
  return replacePhonesInText(text, "[номер]").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Сообщение группы: обещание — записать; «сделал» — закрыть свои открытые. Сбои не мешают группе. */
export async function notePromiseFromGroup(msg: TelegramIncomingMessage, now = new Date()): Promise<"promise" | "done" | null> {
  const text = (msg.text ?? msg.caption ?? "").trim();
  if (!msg.from?.id || msg.from.is_bot) return null;
  const chatId = String(msg.chat.id);
  const isDone = isDoneMessage(msg);
  const due = isDone || !text ? null : promiseDueAt(text, now);
  if (!isDone && !due) return null;
  if (!(await automationSwitchOn("shabnamPromisesEnabled"))) return null;
  const group = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { chatId: true } });
  if (!group) return null;
  const agent = await findAgentByTelegramUserId(String(msg.from.id));
  if (!agent) return null;
  if (isDone) {
    // Ответ на конкретное своё обещание закрывает только его; иначе — все открытые обещания автора в этой группе.
    const replyTo = msg.reply_to_message?.message_id;
    const { count } = await prisma.shabnamPromise.updateMany({
      where: { agentId: agent.id, chatId, doneAt: null, createdAt: { lt: now }, ...(replyTo ? { messageId: replyTo } : {}) },
      data: { doneAt: now },
    });
    return count ? "done" : null;
  }
  try {
    await prisma.shabnamPromise.create({
      data: { agentId: agent.id, chatId, messageId: msg.message_id ?? null, quote: quoteOf(text), what: quoteOf(text), dueAt: due! },
    });
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
  }
  return "promise";
}

/** Напоминания в срок: один раз на обещание, только невыполненные, только подписанным (по умолчанию все продавцы). */
export async function remindDuePromises(now = new Date()): Promise<number> {
  if (!(await automationSwitchOn("shabnamPromisesEnabled"))) return cronSkipped("off", "выключатель", 0);
  const due = await prisma.shabnamPromise.findMany({
    where: { doneAt: null, remindedAt: null, dueAt: { lte: now, gte: new Date(now.getTime() - 2 * 86_400_000) } },
    select: { id: true, agentId: true, quote: true, agent: { select: { role: true } } },
    take: 200,
  });
  let sent = 0;
  for (const p of due) {
    const claim = await prisma.shabnamPromise.updateMany({ where: { id: p.id, remindedAt: null }, data: { remindedAt: now } });
    if (claim.count !== 1) continue;
    if (!(await isSubscribed(p.agentId, p.agent.role, "promises"))) continue;
    const html = plainHumanText(`Мягко напоминаю: в группе вы писали «${escapeHtml(p.quote)}». Если уже сделали, просто напишите там «готово», и я отстану.`);
    if ((await sendStaffNotice({ agentId: p.agentId, kind: "shabnam_promises", html, dedupKey: `shabnam-promise:${p.id}`, subject: "Обещание" })) === "sent") sent++;
  }
  return sent;
}
