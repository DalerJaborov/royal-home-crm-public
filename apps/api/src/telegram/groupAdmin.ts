import { getBotId, telegramCall, TelegramApiError } from "./api.js";

/**
 * АДМИНИСТРИРОВАНИЕ ГРУПП TELEGRAM (director-control, 29.11.2026).
 *
 * Методы Bot API по первоисточнику core.telegram.org/bots/api (прочитан 29.11.2026):
 *  - добавить человека в группу напрямую бот НЕ может — только ссылка-приглашение
 *    (`createChatInviteLink`, `member_limit` 1–99999, `expire_date`) или заявка;
 *  - `banChatMember` — убрать и не пускать обратно по ссылкам, пока не разбанен; нужен
 *    `can_restrict_members`; `until_date` не передаём — бан бессрочный;
 *  - `unbanChatMember(only_if_banned=true)` — снять бан, человек сможет вернуться по ссылке;
 *    без `only_if_banned` метод УДАЛЯЕТ участника из супергруппы — поэтому флаг всегда стоит;
 *  - `getChatMember` для чужого человека гарантированно работает только у бота-админа;
 *  - `pinChatMessage`, `deleteMessages` (до 100, младше 48 ч), `setMyCommands` со scope.
 *
 * Здесь только вызовы и разбор отказов. Кого и откуда убирать — lib/staffAccessRevocation.ts,
 * приглашения новичку — lib/newcomerChain.ts.
 */

export interface TelegramChatMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked" | string;
  user?: { id: number; is_bot?: boolean; first_name?: string; username?: string };
  can_invite_users?: boolean;
  can_restrict_members?: boolean;
  can_delete_messages?: boolean;
  can_pin_messages?: boolean;
  can_promote_members?: boolean;
  can_manage_chat?: boolean;
  can_post_messages?: boolean;
}

/** Права бота в чате простыми словами — для журнала, проверки при старте и ответа директору. */
export interface BotRightsReport {
  chatId: string;
  isAdmin: boolean;
  status: string;
  canInvite: boolean;
  canRestrict: boolean;
  canDelete: boolean;
  canPin: boolean;
  /** Чего не хватает для работы Шабнам с людьми в группе — подписи галочек Telegram. */
  missing: string[];
  error?: string;
}

const RIGHT_LABELS = {
  canInvite: "Приглашать по ссылке (Invite users via link)",
  canRestrict: "Блокировать участников (Ban users)",
  canDelete: "Удалять сообщения (Delete messages)",
  canPin: "Закреплять сообщения (Pin messages)",
} as const;

export function rightsFromMember(chatId: string, m: TelegramChatMember): BotRightsReport {
  const isOwner = m.status === "creator";
  const isAdmin = isOwner || m.status === "administrator";
  const r = {
    canInvite: isOwner || (isAdmin && m.can_invite_users === true),
    canRestrict: isOwner || (isAdmin && m.can_restrict_members === true),
    canDelete: isOwner || (isAdmin && m.can_delete_messages === true),
    // В каналах закрепления нет как отдельного права у админа-бота — считаем по правке сообщений.
    canPin: isOwner || (isAdmin && (m.can_pin_messages === true || m.can_post_messages === true)),
  };
  const missing = isAdmin
    ? (Object.keys(RIGHT_LABELS) as (keyof typeof RIGHT_LABELS)[]).filter((k) => !r[k]).map((k) => RIGHT_LABELS[k])
    : ["Бот не администратор этой группы"];
  return { chatId, isAdmin, status: m.status, ...r, missing };
}

export async function getChatMemberOf(chatId: string, userId: string | number): Promise<TelegramChatMember> {
  return telegramCall<TelegramChatMember>("getChatMember", { chat_id: chatId, user_id: Number(userId) });
}

/** Свои права в чате (getChatMember на себя). Не бросает: сбой — отчёт с error. */
export async function getBotRights(chatId: string): Promise<BotRightsReport> {
  try {
    const botId = await getBotId();
    if (!botId) throw new Error("не удалось узнать id бота (getMe)");
    return rightsFromMember(chatId, await getChatMemberOf(chatId, botId));
  } catch (err) {
    return {
      chatId,
      isAdmin: false,
      status: "unknown",
      canInvite: false,
      canRestrict: false,
      canDelete: false,
      canPin: false,
      missing: ["Бот не видит эту группу"],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Отказ Telegram, который означает «человека там и так нет» — для удаления это успех. */
export function isNotParticipantError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  return /participant_id_invalid|user not found|user_not_participant|member not found|user_id_invalid/.test(msg);
}

/** Отказ Telegram с понятной причиной для директора. */
export function explainTelegramRefusal(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const low = msg.toLowerCase();
  if (low.includes("not enough rights") || low.includes("chat_admin_required") || low.includes("need administrator rights")) {
    return "у бота нет прав администратора в этой группе (нужна галочка «Блокировать участников» / «Приглашать»)";
  }
  if (low.includes("can't remove chat owner") || low.includes("user is an administrator") || low.includes("can't restrict self")) {
    return "этот человек — владелец или администратор группы, бот его убрать не может, только вручную";
  }
  if (low.includes("chat not found") || low.includes("bot was kicked") || low.includes("bot is not a member")) {
    return "бота нет в этой группе";
  }
  return msg.replace(/^Telegram API \w+: /, "");
}

/**
 * Убрать человека из группы/канала. `forever=false` — ban, затем unban(only_if_banned): он ушёл,
 * но может вернуться по новой ссылке, история группы не ломается. `forever=true` — бан остаётся.
 * «Его там нет» — успех (идемпотентно для повтора).
 */
export async function removeMemberFromChat(chatId: string, userId: string, forever: boolean): Promise<"removed" | "not_member"> {
  try {
    await telegramCall("banChatMember", { chat_id: chatId, user_id: Number(userId), revoke_messages: false });
  } catch (err) {
    if (isNotParticipantError(err)) return "not_member";
    throw err;
  }
  if (!forever) {
    await telegramCall("unbanChatMember", { chat_id: chatId, user_id: Number(userId), only_if_banned: true });
  }
  return "removed";
}

/** Снять бан (вернуть возможность войти по ссылке). */
export async function unbanMember(chatId: string, userId: string): Promise<void> {
  await telegramCall("unbanChatMember", { chat_id: chatId, user_id: Number(userId), only_if_banned: true });
}

export interface ChatInviteLink {
  invite_link: string;
  name?: string;
  expire_date?: number;
  member_limit?: number;
}

/** Ссылка на ОДНОГО человека: member_limit=1 и срок. Имя видно только админам группы. */
export async function createOneTimeInviteLink(chatId: string, opts: { name: string; ttlMs: number; now?: Date }): Promise<ChatInviteLink> {
  const now = opts.now ?? new Date();
  return telegramCall<ChatInviteLink>("createChatInviteLink", {
    chat_id: chatId,
    name: opts.name.slice(0, 32),
    expire_date: Math.floor((now.getTime() + opts.ttlMs) / 1000),
    member_limit: 1,
  });
}

/** Отозвать ссылку, созданную ботом. Уже отозванная/чужая — не ошибка для вызывающего. */
export async function revokeInviteLink(chatId: string, inviteLink: string): Promise<boolean> {
  try {
    await telegramCall("revokeChatInviteLink", { chat_id: chatId, invite_link: inviteLink });
    return true;
  } catch (err) {
    if (err instanceof TelegramApiError) return false;
    throw err;
  }
}

export async function pinMessage(chatId: string, messageId: number, silent = true): Promise<void> {
  await telegramCall("pinChatMessage", { chat_id: chatId, message_id: messageId, disable_notification: silent });
}

export async function unpinMessage(chatId: string, messageId?: number): Promise<void> {
  await telegramCall("unpinChatMessage", { chat_id: chatId, ...(messageId ? { message_id: messageId } : {}) });
}

/** Удалить пачку сообщений (Bot API: 1–100 номеров, младше 48 ч; ненайденные пропускаются). */
export async function deleteMessagesBatch(chatId: string, messageIds: number[]): Promise<number> {
  let done = 0;
  for (let i = 0; i < messageIds.length; i += 100) {
    const part = messageIds.slice(i, i + 100);
    await telegramCall("deleteMessages", { chat_id: chatId, message_ids: part });
    done += part.length;
  }
  return done;
}

export interface BotCommand {
  command: string;
  description: string;
}

/** Меню команд бота для одного чата (scope chat) — команды по ролям: свой список каждому. */
export async function setChatCommands(chatId: string, commands: BotCommand[], languageCode?: string): Promise<void> {
  await telegramCall("setMyCommands", {
    commands,
    scope: { type: "chat", chat_id: chatId },
    ...(languageCode ? { language_code: languageCode } : {}),
  });
}
