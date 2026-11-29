import { prisma } from "../db.js";
import { describeError } from "../lib/describeError.js";
import { staffNoticeRecipients } from "../lib/staffSecurityNotify.js";
import { logSystemError } from "../lib/systemError.js";
import {
  emitGroupInviteJoined,
  findKnownChat,
  isChatMemberIn,
  issueGroupInvite,
  type GroupInvitePurpose,
} from "../lib/telegramGroupInvites.js";
import { checkBotGroupRights } from "../lib/telegramGroupRights.js";
// Слушатель «свой вошёл по ссылке» цепочки новичка подписывается при загрузке модуля — грузим его вместе с разбором.
import "../lib/newcomerChain.js";
import { sendPushToAgents } from "../push.js";
import { telegramCall, type TelegramChatJoinRequest, type TelegramChatMemberState, type TelegramChatMemberUpdated, type TelegramUpdate } from "./api.js";
import { bothLanguages } from "./assistantGroupPhrases.js";
import { escapeHtml } from "./assistantReply.js";
import { explainTelegramRefusal, removeMemberFromChat, revokeInviteLink } from "./groupAdmin.js";
import { sendStaffNotice } from "./staffNotice.js";

/**
 * СОБЫТИЯ СОСТАВА ГРУПП TELEGRAM (director-control, 29.11.2026).
 *
 * Три вида апдейтов, которые Telegram шлёт только по подписке (`TELEGRAM_ALLOWED_UPDATES`) и только
 * боту-администратору:
 *  - `chat_member` — кто-то вошёл или вышел. Здесь сверяется, КТО вошёл по нашей ссылке на одного:
 *    свой — приглашение закрыто, цепочка новичка получает сигнал; чужой — убран из группы, ссылка
 *    отозвана, своему ушла новая, руководство узнало;
 *  - `chat_join_request` — заявка на вход (группа работает «по заявкам»). Бот одобряет только того,
 *    чьего входа ждёт сам; чужие заявки остаются людям-администраторам, бот их не отклоняет;
 *  - `my_chat_member` — сменился статус самого бота: сразу перепроверяем права и говорим руководству,
 *    если их стало не хватать.
 *
 * Обычных людей, вошедших в группу сами (не по нашей ссылке), бот не трогает: кого звать в группу,
 * решают её администраторы. Действующего сотрудника CRM бот не выгоняет никогда, даже если он вошёл
 * по чужой ссылке (переслали коллеге) — только сообщает.
 */

const INTRUDER_TEXT = {
  ru: (chat: string) => `По вашей ссылке в группу «${chat}» вошёл другой человек. Я его убрала, а вам выдаю новую ссылку. Она только для вас, никому её не пересылайте:`,
  tg: (chat: string) => `Бо ссылкаи шумо ба гурӯҳи «${chat}» каси дигар даромад. Ман ӯро баровардам ва ба шумо ссылкаи нав медиҳам. Он танҳо барои шумост, ба касе нафиристед:`,
};
const INTRUDER_NO_LINK = {
  ru: (chat: string) => `По вашей ссылке в группу «${chat}» вошёл другой человек, я его убрала. Новую ссылку выдать не получилось, я уже сообщила руководителю.`,
  tg: (chat: string) => `Бо ссылкаи шумо ба гурӯҳи «${chat}» каси дигар даромад, ман ӯро баровардам. Ссылкаи нав дода нашуд, ба роҳбар хабар додам.`,
};

function personName(user: { first_name?: string; last_name?: string; username?: string; id: number }): string {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return `${name || "без имени"}${user.username ? ` (@${user.username})` : ""}`;
}

/** true — апдейт был о составе группы и разобран здесь. */
export async function handleGroupMembershipUpdate(update: TelegramUpdate): Promise<boolean> {
  try {
    if (update.my_chat_member) {
      await onBotStatusChanged(update.my_chat_member);
      return true;
    }
    if (update.chat_member) {
      await onMemberChanged(update.chat_member);
      return true;
    }
    if (update.chat_join_request) {
      await onJoinRequest(update.chat_join_request);
      return true;
    }
  } catch (err) {
    void logSystemError("telegram", `Событие состава группы Telegram не разобрано: ${describeError(err)}`, { dedupKey: "telegram-group-membership" });
    return true;
  }
  return false;
}

async function onBotStatusChanged(event: TelegramChatMemberUpdated): Promise<void> {
  // Личка: человек заблокировал или разблокировал бота — к группам отношения не имеет.
  if (event.chat.type === "private") return;
  await checkBotGroupRights({ chatIds: [String(event.chat.id)], notify: true });
}

async function onJoinRequest(request: TelegramChatJoinRequest): Promise<void> {
  const chatId = String(request.chat.id);
  const userId = String(request.from.id);
  const waiting = await prisma.telegramGroupInvite.findFirst({
    where: { chatId, expectedUserId: userId, status: "pending", expiresAt: { gt: new Date() } },
    select: { id: true, agentId: true },
  });
  // Не наш человек — решают администраторы группы: отклонять чужие заявки бот не вправе.
  if (!waiting) return;
  // Приглашение — журнал без внешнего ключа: отключённого за это время сотрудника не впускаем.
  const agent = await prisma.agent.findUnique({ where: { id: waiting.agentId }, select: { isActive: true, telegramUserId: true } });
  if (!agent?.isActive || agent.telegramUserId !== userId) return;
  await telegramCall("approveChatJoinRequest", { chat_id: chatId, user_id: request.from.id });
  // Сам вход придёт отдельным `chat_member` — приглашение закроется там.
}

async function onMemberChanged(event: TelegramChatMemberUpdated): Promise<void> {
  const joined = isChatMemberIn(event.new_chat_member) && !isChatMemberIn(event.old_chat_member);
  if (!joined) return;
  const user = event.new_chat_member?.user;
  if (!user || user.is_bot) return;
  const chatId = String(event.chat.id);
  const userId = String(user.id);
  const now = new Date();
  const usedLink = event.invite_link?.invite_link ?? null;

  const byLink = usedLink
    ? await prisma.telegramGroupInvite.findFirst({ where: { chatId, inviteLink: usedLink }, select: { id: true, agentId: true, expectedUserId: true, purpose: true, status: true, inviteLink: true } })
    : null;

  if (byLink && byLink.expectedUserId !== userId) {
    await onIntruder(byLink, { chatId, user, now });
    return;
  }
  // Свой: по нашей ссылке или иначе (добавил администратор, одобрили заявку) — приглашение исполнено.
  const own = await prisma.telegramGroupInvite.findMany({
    where: { chatId, expectedUserId: userId, status: "pending" },
    select: { id: true, agentId: true, purpose: true, inviteLink: true },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  let announced = false;
  for (const invite of own) {
    const done = await prisma.telegramGroupInvite.updateMany({ where: { id: invite.id, status: "pending" }, data: { status: "joined", joinedAt: now, closedAt: now } });
    if (done.count !== 1) continue;
    // Ссылка на одного после входа мертва сама; неиспользованную (вошёл иначе) гасим.
    if (invite.inviteLink !== usedLink) await revokeInviteLink(chatId, invite.inviteLink).catch(() => false);
    if (!announced) {
      announced = true;
      await emitGroupInviteJoined({ id: invite.id, chatId, agentId: invite.agentId, purpose: invite.purpose });
    }
  }
}

async function onIntruder(
  invite: { id: string; agentId: string; expectedUserId: string; purpose: string; status: string; inviteLink: string },
  ctx: { chatId: string; user: NonNullable<TelegramChatMemberState["user"]>; now: Date },
): Promise<void> {
  // Один разбор на одно приглашение: дубль апдейта и второй процесс сюда уже не зайдут.
  const claimed = await prisma.telegramGroupInvite.updateMany({ where: { id: invite.id, status: "pending" }, data: { status: "intruder", closedAt: ctx.now } });
  if (claimed.count !== 1) return;
  const userId = String(ctx.user.id);
  const chat = await findKnownChat(ctx.chatId);
  const chatName = chat?.label ?? "группа";

  // Коллега, которому переслали ссылку, — не чужой: сотрудника CRM (и тем более владельца) бот не выгоняет.
  const colleague = await prisma.agent.findFirst({ where: { telegramUserId: userId, isActive: true }, select: { id: true, fullName: true } });
  let removal = "";
  if (colleague) {
    removal = `Это сотрудник ${colleague.fullName}, из группы он не убран.`;
  } else {
    try {
      const outcome = await removeMemberFromChat(ctx.chatId, userId, false);
      removal = outcome === "removed" ? "Из группы он убран." : "В группе его уже нет.";
    } catch (err) {
      removal = `Убрать его не получилось: ${explainTelegramRefusal(err)}. Уберите вручную.`;
    }
  }
  await revokeInviteLink(ctx.chatId, invite.inviteLink).catch(() => false);

  // Своему — новая ссылка (если учётка ещё действует и его самого в группе нет).
  let reissued = "";
  try {
    const next = await issueGroupInvite({ agentId: invite.agentId, chatId: ctx.chatId, purpose: invite.purpose as GroupInvitePurpose, now: ctx.now });
    if (next.kind === "issued") {
      const html = `${escapeHtml(bothLanguages({ ru: INTRUDER_TEXT.ru(chatName), tg: INTRUDER_TEXT.tg(chatName) }))}\n\n${escapeHtml(next.invite.link)}`;
      const sent = await sendStaffNotice({ agentId: invite.agentId, kind: "security", html, dedupKey: `group-invite-reissue:${next.invite.id}`, subject: `Новая ссылка в «${chatName}»` });
      reissued = sent === "sent" ? "Сотруднику ушла новая ссылка." : "Новая ссылка выдана, но сообщение сотруднику не дошло: скажите Шабнам «пришли ссылки ещё раз».";
    } else {
      reissued = "Сам сотрудник уже в группе.";
    }
  } catch (err) {
    reissued = `Новую ссылку выдать не удалось: ${err instanceof Error ? err.message : String(err)}`;
    const html = escapeHtml(bothLanguages({ ru: INTRUDER_NO_LINK.ru(chatName), tg: INTRUDER_NO_LINK.tg(chatName) }));
    await sendStaffNotice({ agentId: invite.agentId, kind: "security", html, dedupKey: `group-invite-intruder:${invite.id}` }).catch(() => undefined);
  }

  const owner = await prisma.agent.findUnique({ where: { id: invite.agentId }, select: { fullName: true } });
  const recipients = await staffNoticeRecipients("");
  if (recipients.length > 0) {
    await sendPushToAgents(recipients, {
      kind: "security",
      title: "⚠️ В группу вошли по чужой ссылке",
      body: `${chatName}: по ссылке для ${owner?.fullName ?? "сотрудника"} вошёл ${personName(ctx.user)}. ${removal} ${reissued}`.slice(0, 1000),
      url: `/team/${invite.agentId}`,
      tag: `group-invite-intruder-${invite.id}`,
    }).catch((err) => logSystemError("api", `Сообщение о чужом по ссылке группы не ушло: ${describeError(err)}`, { dedupKey: "group-invite-intruder-notify" }));
  }
}
