import { prisma } from "../db.js";
import { listKnownTelegramChats, type KnownTelegramChat } from "./telegramWorkGroups.js";
import {
  createOneTimeInviteLink,
  explainTelegramRefusal,
  getBotRights,
  getChatMemberOf,
  revokeInviteLink,
  unbanMember,
  type TelegramChatMember,
} from "../telegram/groupAdmin.js";

/**
 * ПРИГЛАШЕНИЕ СОТРУДНИКА В ГРУППУ TELEGRAM — ОДНА ДВЕРЬ (director-control, 29.11.2026).
 *
 * ПОЧЕМУ ССЫЛКА НА ОДНОГО, А НЕ ЗАЯВКА. Bot API (core.telegram.org/bots/api, прочитан 29.11.2026) даёт
 * два способа, и они взаимоисключающие: `member_limit` (ссылка сработает N раз) и `creates_join_request`
 * (каждый вход ждёт одобрения админа). Выбрана ссылка `member_limit=1` со сроком:
 *  - владелец 29.11: «всё без подтверждения, автоматически» — заявка добавила бы человеку шаг ожидания
 *    и зависела бы от того, жив ли бот в эту минуту;
 *  - ссылка уходит только в ЛИЧКУ привязанному сотруднику, сработает один раз и гаснет через сутки;
 *  - кто вошёл, проверяет событие `chat_member` (telegram/groupMembershipUpdates.ts): чужой убран,
 *    ссылка отозвана, своему — новая, руководству — сообщение. То есть ошибка лечится за секунды,
 *    а не предотвращается ценой ручного шага для каждого новичка.
 * Заявки (`chat_join_request`) при этом не ломаем: если группа сама работает «по заявкам», бот одобряет
 * только того, чьего входа ждёт (тот же expectedUserId), остальных оставляет людям-админам.
 *
 * Группа — только из известных CRM (lib/telegramWorkGroups.ts): произвольный chat_id сюда не пройдёт.
 */

export const GROUP_INVITE_TTL_MS = 24 * 60 * 60_000;

export type GroupInvitePurpose = "manual" | "newcomer";

export type GroupInviteErrorCode = "NOT_FOUND" | "INACTIVE" | "NO_TELEGRAM" | "UNKNOWN_CHAT" | "NO_RIGHTS" | "TELEGRAM";

export class GroupInviteError extends Error {
  constructor(public readonly code: GroupInviteErrorCode, message: string) {
    super(message);
  }
}

export interface IssuedGroupInvite {
  id: string;
  chatId: string;
  agentId: string;
  link: string;
  expiresAt: Date;
  chat: KnownTelegramChat;
}

/** Человек сейчас в чате (Bot API ChatMember): участник, админ, владелец или ограниченный, но не вышедший. */
export function isChatMemberIn(m: { status: string; is_member?: boolean } | null | undefined): boolean {
  if (!m) return false;
  if (m.status === "creator" || m.status === "administrator" || m.status === "member") return true;
  return m.status === "restricted" && m.is_member === true;
}

export async function findKnownChat(chatId: string): Promise<KnownTelegramChat | null> {
  const id = chatId.trim().toLowerCase();
  return (await listKnownTelegramChats()).find((c) => c.chatId.toLowerCase() === id) ?? null;
}

/** Состоит ли человек в чате; null — Telegram не ответил (бот не админ, чат недоступен). */
export async function memberStateOf(chatId: string, telegramUserId: string): Promise<(TelegramChatMember & { is_member?: boolean }) | null> {
  try {
    return await getChatMemberOf(chatId, telegramUserId);
  } catch {
    return null;
  }
}

export interface IssueGroupInviteInput {
  agentId: string;
  chatId: string;
  purpose: GroupInvitePurpose;
  createdById?: string | null;
  now?: Date;
  ttlMs?: number;
}

export type IssueGroupInviteResult = { kind: "issued"; invite: IssuedGroupInvite } | { kind: "already_member"; chat: KnownTelegramChat };

/**
 * Выдать ссылку на одного. Прежние неиспользованные ссылки этого человека в этот чат отзываются:
 * живой остаётся одна. Уже состоит в чате — ссылка не нужна (`already_member`).
 */
export async function issueGroupInvite(input: IssueGroupInviteInput): Promise<IssueGroupInviteResult> {
  const now = input.now ?? new Date();
  const agent = await prisma.agent.findUnique({
    where: { id: input.agentId },
    select: { id: true, fullName: true, isActive: true, phone: true, telegramUserId: true, telegramChatId: true },
  });
  if (!agent || agent.phone.includes("-deleted:")) throw new GroupInviteError("NOT_FOUND", "Сотрудник не найден");
  if (!agent.isActive) throw new GroupInviteError("INACTIVE", "Учётка сотрудника отключена — приглашать в группы нельзя");
  if (!agent.telegramUserId || !agent.telegramChatId) {
    throw new GroupInviteError("NO_TELEGRAM", "У сотрудника не привязан Telegram: сначала привязка (ссылка из СМС или «выдай ссылку для Telegram»), потом группы");
  }
  const chat = await findKnownChat(input.chatId);
  if (!chat) throw new GroupInviteError("UNKNOWN_CHAT", "Эта группа CRM не известна: приглашать можно только в группы из Настроек и подключённые к Шабнам");

  const member = await memberStateOf(chat.chatId, agent.telegramUserId);
  if (isChatMemberIn(member)) {
    await closePendingInvites({ agentId: agent.id, chatId: chat.chatId }, "joined", now);
    return { kind: "already_member", chat };
  }

  const rights = await getBotRights(chat.chatId);
  if (!rights.isAdmin || !rights.canInvite) {
    throw new GroupInviteError("NO_RIGHTS", `В группе «${chat.label}» у бота нет права приглашать: ${rights.missing.join("; ") || rights.error || "нужны права администратора"}`);
  }
  try {
    // Забаненный по ссылке не войдёт: снимаем бан (only_if_banned — участника не трогает).
    if (member?.status === "kicked") await unbanMember(chat.chatId, agent.telegramUserId);
    await closePendingInvites({ agentId: agent.id, chatId: chat.chatId }, "revoked", now);
    const ttlMs = input.ttlMs ?? GROUP_INVITE_TTL_MS;
    const link = await createOneTimeInviteLink(chat.chatId, { name: `CRM ${agent.fullName}`, ttlMs, now });
    const row = await prisma.telegramGroupInvite.create({
      data: {
        chatId: chat.chatId,
        agentId: agent.id,
        expectedUserId: agent.telegramUserId,
        inviteLink: link.invite_link,
        purpose: input.purpose,
        createdById: input.createdById ?? null,
        expiresAt: new Date(now.getTime() + ttlMs),
      },
    });
    return { kind: "issued", invite: { id: row.id, chatId: row.chatId, agentId: row.agentId, link: row.inviteLink, expiresAt: row.expiresAt, chat } };
  } catch (err) {
    if (err instanceof GroupInviteError) throw err;
    throw new GroupInviteError("TELEGRAM", `Telegram не выдал ссылку в «${chat.label}»: ${explainTelegramRefusal(err)}`);
  }
}

/**
 * Закрыть ждущие ссылки (по человеку и, если задан, чату): отозвать в Telegram и отметить в базе.
 * `joined` — человек уже внутри, ссылка больше не нужна. Сбой отзыва не мешает отметке: ссылка на
 * одного со сроком всё равно умрёт сама.
 */
export async function closePendingInvites(where: { agentId: string; chatId?: string }, status: "revoked" | "joined", now: Date = new Date()): Promise<number> {
  const rows = await prisma.telegramGroupInvite.findMany({
    where: { agentId: where.agentId, status: "pending", ...(where.chatId ? { chatId: where.chatId } : {}) },
    select: { id: true, chatId: true, inviteLink: true },
    take: 100,
  });
  for (const row of rows) {
    await revokeInviteLink(row.chatId, row.inviteLink).catch(() => false);
    await prisma.telegramGroupInvite.updateMany({
      where: { id: row.id, status: "pending" },
      data: { status, closedAt: now, ...(status === "joined" ? { joinedAt: now } : {}) },
    });
  }
  return rows.length;
}

/** Крон: ссылка со сроком гаснет в Telegram сама — здесь только отметка, чтобы «ждёт входа» не висело вечно. */
export async function expireGroupInvites(now: Date = new Date()): Promise<number> {
  const done = await prisma.telegramGroupInvite.updateMany({
    where: { status: "pending", expiresAt: { lt: now } },
    data: { status: "expired", closedAt: now },
  });
  return done.count;
}

/**
 * СЛУШАТЕЛИ «СВОЙ ВОШЁЛ ПО ССЫЛКЕ». Цепочка новичка (lib/newcomerChain.ts) подписывается здесь и шлёт
 * следующий шаг; ручное приглашение директора обходится без слушателя. Список — в памяти процесса:
 * подписка идёт при загрузке модуля-слушателя, который импортирует обработчик событий.
 */
export interface JoinedInvite {
  id: string;
  chatId: string;
  agentId: string;
  purpose: string;
}
type JoinedListener = (invite: JoinedInvite) => Promise<void>;
const joinedListeners = new Set<JoinedListener>();
export function onGroupInviteJoined(listener: JoinedListener): () => void {
  joinedListeners.add(listener);
  return () => joinedListeners.delete(listener);
}
export async function emitGroupInviteJoined(invite: JoinedInvite): Promise<void> {
  for (const listener of joinedListeners) await listener(invite);
}
