import { randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { describeError } from "../lib/describeError.js";
import { logSystemError } from "../lib/systemError.js";
import { askStaffContactForLink, findAgentByTelegramUserId } from "../lib/telegramAgentLink.js";
import { answerCallbackQuery, answerCallbackQueryWithUrl, deleteBotMessage, getBotUsername, sendMessage, type TelegramCallbackQuery, type TelegramIncomingMessage } from "./api.js";
import { GROUP_LINK_TEXTS } from "./assistantGroupPhrases.js";

/**
 * ШАБНАМ САМА ПОДКЛЮЧАЕТ ЛЮДЕЙ (владелец 28.11.2026, этап 3, рубильник shabnamGroupSmartLinkEnabled).
 *
 * «Незнакомому в группе — специальная ссылка именно этому человеку, нажал — привязался — сообщение удалить».
 *  1) Подсказка непривязанному в группе (assistantGroupNewcomer.ts, правило #474 «не спамить» то же: только на обращение,
 *     раз в 6 часов) идёт с кнопкой-callback «Подключиться», без ссылки в тексте.
 *  2) Нажал ИМЕННО он (callback_query.from.id = тот, кому подсказка) — сервер выдаёт одноразовый код на 15 минут,
 *     привязанный к его Telegram id, и отвечает на нажатие ссылкой t.me/<бот>?start=g_<код> (answerCallbackQuery.url:
 *     по документации Bot API так можно открыть своего бота с параметром). Ссылку видит только нажавший. Чужое нажатие —
 *     вежливый отказ, кода нет.
 *  3) В личке `/start g_<код>`: код одноразовый (атомарно гасится), срок 15 минут, from.id обязан совпасть с владельцем
 *     кода. Дальше — существующий путь привязки по номеру (askStaffContactForLink: свой контакт → точный номер → СМС-код).
 *     Безопасность входа не ослаблена: код в ссылке ничего не привязывает сам, он только открывает тот же путь.
 *  4) Подсказка в группе удаляется (deleteMessage, бот может удалять свои сообщения до 48 ч): после привязки и через
 *     10 минут. Таймер в процессе плюс уборка просроченных при следующих подсказках и нажатиях: перезапуск не оставит висеть.
 * Эфемерных сообщений «видно только одному» здесь не используем: их параметры в Bot API не сверены по первоисточнику
 * (НЕТ ДАННЫХ), а answerCallbackQuery.url делает то же — ссылку получает только нажавший.
 */
export const GROUP_LINK_CALLBACK_PREFIX = "gl:";
export const GROUP_LINK_START_PREFIX = "g_";
export const GROUP_LINK_CODE_TTL_MS = 15 * 60_000;
/** Подсказка живёт столько же, сколько код (ревью 28.11.2026): кнопка не должна висеть, когда ссылка уже не откроется. */
export const GROUP_LINK_HINT_TTL_MS = GROUP_LINK_CODE_TTL_MS;
/** Свои сообщения бот удаляет не старше 48 часов: старше 47 — не пробуем, только снимаем отметку. */
export const GROUP_LINK_HINT_MAX_AGE_MS = 47 * 3_600_000;

export function groupLinkCallbackData(telegramUserId: string): string {
  return `${GROUP_LINK_CALLBACK_PREFIX}${telegramUserId}`;
}

/** Код ссылки: 16 знаков base64url (A-Z a-z 0-9 _ -), с префиксом — 18 из 64 разрешённых в параметре start. */
export function newGroupLinkCode(): string {
  return randomBytes(12).toString("base64url");
}

/** Подсказку отправили: запомнить, что удалить, и поставить таймер. */
export async function rememberLinkHint(chatId: string, telegramUserId: string, messageId: number, now = new Date()): Promise<void> {
  const deleteAt = new Date(now.getTime() + GROUP_LINK_HINT_TTL_MS);
  await prisma.assistantGroupPerson.updateMany({ where: { chatId, telegramUserId }, data: { hintMessageId: messageId, hintDeleteAt: deleteAt } });
  const timer = setTimeout(() => { void sweepLinkHints(new Date()).catch(() => {}); }, GROUP_LINK_HINT_TTL_MS + 5_000);
  timer.unref?.();
}

async function deleteHintRow(row: { chatId: string; telegramUserId: string; hintMessageId: number | null; hintDeleteAt?: Date | null }, now = new Date()): Promise<void> {
  // Сначала снимаем отметку (условно), потом удаляем: двойной таймер и уборка не удалят дважды.
  const claimed = await prisma.assistantGroupPerson.updateMany({
    where: { chatId: row.chatId, telegramUserId: row.telegramUserId, hintMessageId: row.hintMessageId },
    data: { hintMessageId: null, hintDeleteAt: null },
  });
  if (claimed.count !== 1 || row.hintMessageId == null) return;
  // Старше 48 часов Telegram удалить не даст: после долгого простоя не пробуем; сбой — не беда, отметка уже снята.
  const sentAt = row.hintDeleteAt ? row.hintDeleteAt.getTime() - GROUP_LINK_HINT_TTL_MS : now.getTime();
  if (now.getTime() - sentAt > GROUP_LINK_HINT_MAX_AGE_MS) return;
  await deleteBotMessage(row.chatId, row.hintMessageId);
}

/** Удалить просроченные подсказки (срок 10 минут вышел). */
export async function sweepLinkHints(now = new Date()): Promise<number> {
  const rows = await prisma.assistantGroupPerson.findMany({
    where: { hintDeleteAt: { lte: now }, hintMessageId: { not: null } },
    select: { chatId: true, telegramUserId: true, hintMessageId: true, hintDeleteAt: true },
    take: 50,
  });
  for (const row of rows) await deleteHintRow(row, now).catch(() => {});
  return rows.length;
}

/** Человек привязался: убрать все его подсказки во всех группах. */
export async function deleteLinkHintsIfLinked(telegramUserId: string): Promise<void> {
  if (!(await findAgentByTelegramUserId(telegramUserId))) return;
  const rows = await prisma.assistantGroupPerson.findMany({
    where: { telegramUserId, hintMessageId: { not: null } },
    select: { chatId: true, telegramUserId: true, hintMessageId: true },
    take: 20,
  });
  for (const row of rows) await deleteHintRow(row).catch(() => {});
}

/** Нажатие «Подключиться» в группе. true — разобрано здесь. */
export async function handleGroupLinkCallback(query: TelegramCallbackQuery): Promise<boolean> {
  if (!query.data?.startsWith(GROUP_LINK_CALLBACK_PREFIX)) return false;
  void sweepLinkHints().catch(() => {});
  const target = query.data.slice(GROUP_LINK_CALLBACK_PREFIX.length);
  const presser = query.from?.id != null ? String(query.from.id) : "";
  const lang = /[ғӣқӯҳҷ]/iu.test(query.message?.text ?? "") ? "tg" : "ru";
  if (!presser || presser !== target) {
    await answerCallbackQuery(query.id, GROUP_LINK_TEXTS.notYours[lang]).catch(() => {});
    return true;
  }
  if (await findAgentByTelegramUserId(presser)) {
    await answerCallbackQuery(query.id, GROUP_LINK_TEXTS.alreadyLinked[lang]).catch(() => {});
    void deleteLinkHintsIfLinked(presser).catch(() => {});
    return true;
  }
  const username = await getBotUsername().catch(() => null);
  if (!username) {
    await answerCallbackQuery(query.id, GROUP_LINK_TEXTS.tryLater[lang]).catch(() => {});
    return true;
  }
  const now = new Date();
  // Повторное нажатие отдаёт ДЕЙСТВУЮЩИЙ код (ревью 28.11.2026): ссылка из первого нажатия не должна внезапно устареть.
  const current = await prisma.assistantTelegramLinkOffer.findUnique({ where: { telegramUserId: presser }, select: { groupCode: true, groupCodeExpiresAt: true } });
  let code = current?.groupCode && current.groupCodeExpiresAt && current.groupCodeExpiresAt > now ? current.groupCode : null;
  if (!code) {
    code = newGroupLinkCode();
    const groupChatId = query.message?.chat.id != null ? String(query.message.chat.id) : "";
    await prisma.assistantTelegramLinkOffer.upsert({
      where: { telegramUserId: presser },
      create: { telegramUserId: presser, chatId: groupChatId, offeredAt: now, groupCode: code, groupCodeExpiresAt: new Date(now.getTime() + GROUP_LINK_CODE_TTL_MS) },
      update: { groupCode: code, groupCodeExpiresAt: new Date(now.getTime() + GROUP_LINK_CODE_TTL_MS) },
    });
  }
  try {
    await answerCallbackQueryWithUrl(query.id, `https://t.me/${username}?start=${GROUP_LINK_START_PREFIX}${code}`);
  } catch (err) {
    await logSystemError("telegram", `Шабнам: кнопка «Подключиться» не открыла личку: ${describeError(err)}`, { dedupKey: "assistant-group-smart-link" });
    await answerCallbackQuery(query.id, GROUP_LINK_TEXTS.openDm(username)[lang]).catch(() => {});
  }
  return true;
}

/** `/start g_<код>` в личке. true — разобрано здесь (клиентской логике не отдаём). */
export async function startGroupLink(msg: TelegramIncomingMessage, payload: string): Promise<boolean> {
  if (msg.chat.type !== "private" || !payload.startsWith(GROUP_LINK_START_PREFIX) || !msg.from?.id || msg.from.is_bot) return false;
  const code = payload.slice(GROUP_LINK_START_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{16}$/u.test(code)) return false;
  const chatId = String(msg.chat.id);
  const telegramUserId = String(msg.from.id);
  const offer = await prisma.assistantTelegramLinkOffer.findUnique({ where: { groupCode: code } });
  const say = (lines: { ru: string; tg: string }) => sendMessage(chatId, `${lines.ru}\n${lines.tg}`).catch(() => {});
  // «Нажмите ещё раз» — только если кнопка в группе ещё висит; иначе — позвать по имени (ревью 28.11.2026).
  const expired = async () => {
    const hint = await prisma.assistantGroupPerson.findFirst({ where: { telegramUserId, hintMessageId: { not: null } }, select: { chatId: true } }).catch(() => null);
    await say(hint ? GROUP_LINK_TEXTS.expired : GROUP_LINK_TEXTS.expiredNoButton);
  };
  if (!offer || !offer.groupCodeExpiresAt || offer.groupCodeExpiresAt.getTime() < Date.now()) { await expired(); return true; }
  if (offer.telegramUserId !== telegramUserId) { await say(GROUP_LINK_TEXTS.notYoursDm); return true; }
  // Одноразово: второй переход по той же ссылке (или дубль апдейта) код уже не застанет.
  const used = await prisma.assistantTelegramLinkOffer.updateMany({
    where: { telegramUserId, groupCode: code },
    data: { groupCode: null, groupCodeExpiresAt: null, chatId },
  });
  if (used.count !== 1) { await expired(); return true; }
  return askStaffContactForLink(msg);
}
