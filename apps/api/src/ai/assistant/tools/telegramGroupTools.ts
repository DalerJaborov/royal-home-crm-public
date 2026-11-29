import { z } from "zod";
import { isReadOnlyRole, type PermissionId } from "@royal-home/shared";
import { prisma } from "../../../db.js";
import { loadAgentAccess } from "../../../auth/middleware.js";
import { AssistantActionError, type AssistantActionActor, type AssistantActionExecutor } from "../../../lib/assistantActions.js";
import { forbiddenDirectorTarget, forbiddenPrivilegedTarget, forbiddenProtectedTarget, PRIVILEGED_TARGET_ERROR, PROTECTED_OWNER_ERROR, type StaffActor } from "../../../lib/staffAdmin.js";
import { GroupInviteError, issueGroupInvite, closePendingInvites } from "../../../lib/telegramGroupInvites.js";
import { chatDisplayName, checkBotGroupRights, readStoredGroupRights } from "../../../lib/telegramGroupRights.js";
import { listKnownTelegramChats, type KnownTelegramChat } from "../../../lib/telegramWorkGroups.js";
import { dushanbeDateTimeString } from "../../../lib/dushanbeTime.js";
import { escapeHtml } from "../../../telegram/assistantReply.js";
import { bothLanguages } from "../../../telegram/assistantGroupPhrases.js";
import { deleteMessagesBatch, explainTelegramRefusal, pinMessage, removeMemberFromChat, unpinMessage } from "../../../telegram/groupAdmin.js";
import { forgetGroupBotMessages, recentGroupBotMessages } from "../../../telegram/groupSentLog.js";
import { sendStaffNotice } from "../../../telegram/staffNotice.js";
import type { AssistantActor } from "../actor.js";
import type { AssistantReadToolPlugin, AssistantToolPlugin, AssistantWriteToolPlugin } from "./types.js";

/**
 * ГРУППЫ TELEGRAM ЧЕРЕЗ ШАБНАМ (director-control, этап 1, 29.11.2026; владелец: «добавление и удаление
 * людей через Шабнам по просьбе директора… используй всё, что умеет бот»).
 *
 *  - list_telegram_groups — все группы и каналы, где есть бот, и его права в каждой (свежий getChatMember);
 *  - invite_to_group — ссылка на ОДНОГО сотрудника (member_limit=1, сутки) уходит ему в личку;
 *    кто вошёл, сверяет telegram/groupMembershipUpdates.ts (чужой убран, ссылка отозвана);
 *  - remove_from_group — убрать сотрудника из одной или всех групп (ban+unban; «навсегда» — без разбана);
 *  - pin_group_message — закрепить/открепить своё последнее сообщение в группе;
 *  - delete_group_messages — удалить свои последние сообщения в группе (Telegram даёт только младше 48 ч).
 *
 * Стены те же, что у раздела «Команда»: только личка, только директор/админ с agents.manage, общий рубильник,
 * предел опасных в час и скрытие на ходе с файлом — в lib/assistantAdminGuard.ts (EXTRA_ADMIN_TOOL_NAMES).
 * Людей приглашаем и убираем только сотрудников CRM: произвольного человека по @имени здесь нет — кого звать
 * со стороны, решают админы группы. Учётку владельца не трогает никто (forbiddenProtectedTarget).
 */

export const TELEGRAM_GROUP_TOOL_NAMES = ["list_telegram_groups", "invite_to_group", "remove_from_group", "pin_group_message", "delete_group_messages"] as const;

const REQUIRES: readonly PermissionId[] = ["agents.manage"];
const privateOnly = (actor: AssistantActor) => actor.surface !== "telegram-group";
const isLeader = (role: string | undefined) => role === "DIRECTOR" || role === "ADMIN";
const has = (actor: AssistantActor, permission: PermissionId) => actor.permissions?.has(permission) ?? false;
const allowedFor = (actor: AssistantActor) => privateOnly(actor) && !isReadOnlyRole(actor.role) && isLeader(actor.role) && has(actor, "agents.manage");
const GROUP_REFUSAL = { error: "Группы Telegram — только в личке с Шабнам" };

/** Свежие права нажавшего: учётка активна, директор/админ, есть agents.manage. */
async function leaderOf(actor: AssistantActionActor): Promise<StaffActor> {
  const access = await loadAgentAccess(actor.agentId, prisma);
  if (!access || !access.isActive) throw new AssistantActionError(403, "FORBIDDEN", "Ваша учётка отключена");
  if (isReadOnlyRole(access.role) || !isLeader(access.role)) throw new AssistantActionError(403, "FORBIDDEN", "Группами Telegram управляют директор и админ");
  for (const p of REQUIRES) {
    if (!access.permissions.has(p) || !actor.can(p)) throw new AssistantActionError(403, "FORBIDDEN", "Недостаточно прав на это действие");
  }
  return { id: actor.agentId, role: access.role, can: (permission) => access.permissions.has(permission) };
}

const KIND_WORD: Record<KnownTelegramChat["kind"], string> = {
  newcomer: "группа новичка",
  work_group: "рабочая группа",
  channel: "канал",
  discussion: "обсуждение канала",
  extra: "чат публикаций",
};

/**
 * Группа по словам директора: точный chat_id, «академия», «royal home», часть названия. Известны только
 * чаты из lib/telegramWorkGroups.ts — произвольный chat_id сюда не пройдёт.
 */
export async function resolveKnownGroup(ref: string): Promise<KnownTelegramChat & { title: string | null }> {
  const chats = await listKnownTelegramChats();
  const titles = new Map((await readStoredGroupRights()).map((r) => [r.chatId.toLowerCase(), r.title]));
  const withTitle = chats.map((c) => ({ ...c, title: titles.get(c.chatId.toLowerCase()) ?? null }));
  const q = ref.trim().toLowerCase().replace(/[«»"']/g, "");
  if (!q) throw new AssistantActionError(400, "BAD_REQUEST", "Какая группа? Назовите её");
  const exact = withTitle.find((c) => c.chatId.toLowerCase() === q);
  if (exact) return exact;
  const hits = withTitle.filter((c) => c.label.toLowerCase().includes(q) || (c.title ?? "").toLowerCase().includes(q) || q.includes(c.label.toLowerCase()));
  if (hits.length === 1) return hits[0]!;
  const names = withTitle.map((c) => chatDisplayName(c)).join("; ");
  if (hits.length === 0) throw new AssistantActionError(404, "NOT_FOUND", `Такой группы я не знаю. Известные: ${names || "ни одной — подключите группы в Настройках"}`);
  throw new AssistantActionError(409, "AMBIGUOUS", `Подходит несколько групп: ${hits.map((c) => chatDisplayName(c)).join("; ")}. Уточните, какая`);
}

async function loadStaff(agentId: string) {
  return prisma.agent.findUnique({ where: { id: agentId }, select: { id: true, fullName: true, role: true, isActive: true, isOwner: true, phone: true, telegramUserId: true } });
}

/** Те же запреты по учётке, что у раздела «Команда» (lib/staffAdmin.ts): директор, раздающий права, владелец. */
async function assertStaffTarget(leader: StaffActor, agentId: string) {
  const target = await loadStaff(agentId);
  if (!target || target.phone.includes("-deleted:")) throw new AssistantActionError(404, "NOT_FOUND", "Сотрудник не найден");
  if (await forbiddenProtectedTarget(leader, target.id)) throw new AssistantActionError(403, "PROTECTED_OWNER", PROTECTED_OWNER_ERROR);
  if (await forbiddenDirectorTarget(leader, target.id)) throw new AssistantActionError(403, "FORBIDDEN", "Учётку директора может менять только директор");
  if (await forbiddenPrivilegedTarget(leader, target.id)) throw new AssistantActionError(403, "FORBIDDEN", PRIVILEGED_TARGET_ERROR);
  return target;
}

// ───────────────────────────── список групп и права бота ─────────────────────────────

export const listTelegramGroupsTool: AssistantReadToolPlugin = {
  name: "list_telegram_groups",
  level: "A",
  statusPhrase: "Смотрю группы Telegram и мои права в них…",
  description:
    "Все группы и каналы Telegram, где есть бот компании (рабочие группы, Академия, группа Royal Home, канал), и права бота в каждой: " +
    "администратор ли, может ли приглашать, убирать людей, удалять и закреплять сообщения. Зови на «какие у тебя права в группах», " +
    "«в каких группах ты есть», перед приглашением или удалением человека, если не уверена в группе.",
  parameters: { type: "object", properties: { stored: { type: "boolean", description: "true — без нового запроса к Telegram, по последней проверке" } } },
  allowed: allowedFor,
  async run(raw, { actor }) {
    if (!privateOnly(actor)) return GROUP_REFUSAL;
    if (!allowedFor(actor)) return { error: "Группами Telegram управляют директор и админ" };
    let rows: { name: string; kind: string; admin: boolean; canInvite: boolean; canRemove: boolean; canDelete: boolean; canPin: boolean; problem: string | null; checkedAt: string }[];
    const storedOnly = z.object({ stored: z.boolean().optional() }).parse(raw ?? {}).stored === true;
    let fresh = true;
    try {
      if (storedOnly) throw new Error("stored");
      const checked = await checkBotGroupRights({ notify: false });
      rows = checked.map((r) => ({
        name: chatDisplayName(r),
        kind: KIND_WORD[r.kind],
        admin: r.rights.isAdmin,
        canInvite: r.rights.canInvite,
        canRemove: r.rights.canRestrict,
        canDelete: r.rights.canDelete,
        canPin: r.rights.canPin,
        problem: r.problem,
        checkedAt: dushanbeDateTimeString(new Date()),
      }));
    } catch {
      fresh = false;
      rows = (await readStoredGroupRights()).map((r) => ({
        name: r.title ? `«${r.title}»` : r.chatId,
        kind: KIND_WORD[r.kind as KnownTelegramChat["kind"]] ?? r.kind,
        admin: r.isAdmin,
        canInvite: r.canInvite,
        canRemove: r.canRestrict,
        canDelete: r.canDelete,
        canPin: r.canPin,
        problem: r.error ?? (r.missing.length ? r.missing.join("; ") : null),
        checkedAt: dushanbeDateTimeString(r.checkedAt),
      }));
    }
    return {
      groups: rows,
      ...(fresh ? {} : { note: storedOnly ? "Последняя проверка" : "Telegram сейчас не ответил — показана последняя проверка" }),
      ...(rows.length === 0 ? { tip: "Групп нет: подключите Шабнам в группе или задайте группы новичка и канал в Настройках" } : {}),
      howToFix: "Права бота: группа → Управление → Администраторы → бот → «Приглашать по ссылке», «Блокировать участников», «Удалять сообщения», «Закреплять сообщения».",
    };
  },
};

// ───────────────────────────── пригласить сотрудника ─────────────────────────────

const INVITE_TEXT = {
  ru: (chat: string) => `Вас приглашают в группу «${chat}». Ссылка только для вас, сработает один раз и действует сутки. Никому её не пересылайте:`,
  tg: (chat: string) => `Шуморо ба гурӯҳи «${chat}» даъват мекунанд. Ссылка танҳо барои шумост, як бор кор мекунад ва як шабонарӯз эътибор дорад. Ба касе нафиристед:`,
};

const inviteArgs = z.object({ agentId: z.string().trim().min(1).max(64), group: z.string().trim().min(1).max(200) });
type InviteArgs = z.infer<typeof inviteArgs>;

export const inviteToGroupExecutor: AssistantActionExecutor<InviteArgs> = {
  tool: "invite_to_group",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => inviteArgs.parse(raw),
  async snapshot(args, actor) {
    await leaderOf(actor);
    const t = await loadStaff(args.agentId);
    return { exists: !!t, isActive: t?.isActive ?? null, telegramUserId: t?.telegramUserId ?? null };
  },
  async buildPreview(args, _snap, actor) {
    const leader = await leaderOf(actor);
    const target = await assertStaffTarget(leader, args.agentId);
    if (!target.isActive) throw new AssistantActionError(409, "INACTIVE", "Учётка сотрудника отключена — в группы не приглашаю");
    if (!target.telegramUserId) throw new AssistantActionError(409, "NO_TELEGRAM", "У сотрудника не привязан Telegram: сначала «выдай ссылку для Telegram», потом группы");
    const chat = await resolveKnownGroup(args.group);
    return {
      title: `➕ Пригласить в группу: ${target.fullName}`.slice(0, 200),
      was: { Группа: chatDisplayName(chat), Сотрудник: target.fullName },
      becomes: { Ссылка: "на одного человека, сутки, в личку сотруднику" },
      risk: "Если по ссылке войдёт кто-то другой, я его уберу, ссылку отзову и выдам новую.",
    };
  },
  async execute(args, actor) {
    const leader = await leaderOf(actor);
    await assertStaffTarget(leader, args.agentId);
    const chat = await resolveKnownGroup(args.group);
    let outcome;
    try {
      outcome = await issueGroupInvite({ agentId: args.agentId, chatId: chat.chatId, purpose: "manual", createdById: leader.id });
    } catch (err) {
      if (err instanceof GroupInviteError) throw new AssistantActionError(409, err.code, err.message);
      throw err;
    }
    if (outcome.kind === "already_member") {
      return { result: { group: chatDisplayName(chat), alreadyMember: true, message: "Сотрудник уже в группе — ссылка не нужна" }, audit: { entityType: "Agent", entityId: args.agentId } };
    }
    const name = chat.title ?? chat.label;
    const html = `${escapeHtml(bothLanguages({ ru: INVITE_TEXT.ru(name), tg: INVITE_TEXT.tg(name) }))}\n\n${escapeHtml(outcome.invite.link)}`;
    const sent = await sendStaffNotice({ agentId: args.agentId, kind: "security", html, dedupKey: `group-invite:${outcome.invite.id}`, subject: `Приглашение в «${name}»` });
    return {
      result: {
        group: chatDisplayName(chat),
        sentToStaff: sent === "sent",
        expiresAt: dushanbeDateTimeString(outcome.invite.expiresAt),
        message: sent === "sent" ? "Ссылка ушла сотруднику в личку" : "Ссылка выдана, но в личку не дошла: попросите сотрудника написать мне /start",
      },
      audit: { entityType: "Agent", entityId: args.agentId },
    };
  },
};

export const inviteToGroupTool: AssistantWriteToolPlugin = {
  name: "invite_to_group",
  level: "C",
  statusPhrase: "Готовлю приглашение в группу…",
  description:
    "Пригласить СОТРУДНИКА CRM в группу Telegram (Академия, группа Royal Home, рабочая группа): одноразовая ссылка на одного человека " +
    "на сутки уходит ему в личку. Добавить человека в группу напрямую Telegram боту не даёт — только так. group — слова директора " +
    "(«академия», «royal home», название). Нужен привязанный Telegram у сотрудника. Сама ничего не делает: карточка и кнопка.",
  parameters: {
    type: "object",
    properties: { agentId: { type: "string" }, group: { type: "string", description: "Какая группа — словами директора или chat_id" } },
    required: ["agentId", "group"],
  },
  allowed: allowedFor,
  executor: inviteToGroupExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ───────────────────────────── убрать сотрудника из группы ─────────────────────────────

const removeArgs = z.object({
  agentId: z.string().trim().min(1).max(64),
  /** Пусто — из всех известных групп и каналов. */
  group: z.string().trim().max(200).optional(),
  forever: z.boolean().optional(),
});
type RemoveArgs = z.infer<typeof removeArgs>;

export const removeFromGroupExecutor: AssistantActionExecutor<RemoveArgs> = {
  tool: "remove_from_group",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  stepUp: true,
  parseArgs: (raw) => removeArgs.parse(raw),
  async snapshot(args, actor) {
    await leaderOf(actor);
    const t = await loadStaff(args.agentId);
    return { exists: !!t, telegramUserId: t?.telegramUserId ?? null };
  },
  async buildPreview(args, _snap, actor) {
    const leader = await leaderOf(actor);
    if (args.agentId === leader.id) throw new AssistantActionError(400, "SELF", "Себя из групп не убираю — выйдите сами");
    const target = await assertStaffTarget(leader, args.agentId);
    if (!target.telegramUserId) throw new AssistantActionError(409, "NO_TELEGRAM", "У сотрудника нет привязанного Telegram — я не знаю, кого убирать. Уберите вручную в группе");
    const where = args.group ? chatDisplayName(await resolveKnownGroup(args.group)) : "все группы и каналы компании";
    return {
      title: `➖ Убрать из группы: ${target.fullName}`.slice(0, 200),
      was: { Где: where, Сотрудник: target.fullName },
      becomes: { Сотрудник: args.forever ? "убран навсегда (по ссылке не войдёт)" : "убран (вернуть можно новой ссылкой)" },
      risk: args.forever ? "Навсегда: вернуть сможет только админ группы, сняв блок." : "История группы не пострадает. Учётка CRM не меняется — для увольнения есть «уволить».",
      ...(args.forever ? { irreversible: true } : {}),
    };
  },
  async execute(args, actor) {
    const leader = await leaderOf(actor);
    const target = await assertStaffTarget(leader, args.agentId);
    if (!target.telegramUserId) throw new AssistantActionError(409, "NO_TELEGRAM", "У сотрудника нет привязанного Telegram");
    const chats = args.group ? [await resolveKnownGroup(args.group)] : (await listKnownTelegramChats()).map((c) => ({ ...c, title: null as string | null }));
    const lines: string[] = [];
    let failed = 0;
    for (const chat of chats) {
      try {
        const outcome = await removeMemberFromChat(chat.chatId, target.telegramUserId, args.forever === true);
        lines.push(`${chatDisplayName(chat)}: ${outcome === "removed" ? "убран" : "его там не было"}`);
      } catch (err) {
        failed += 1;
        lines.push(`${chatDisplayName(chat)}: не получилось (${explainTelegramRefusal(err)})`);
      }
    }
    // Неиспользованные ссылки в эти группы больше не нужны.
    await closePendingInvites(args.group ? { agentId: target.id, chatId: chats[0]!.chatId } : { agentId: target.id }, "revoked").catch(() => 0);
    return {
      result: { fullName: target.fullName, forever: args.forever === true, report: lines, failed },
      audit: { entityType: "Agent", entityId: target.id },
    };
  },
};

export const removeFromGroupTool: AssistantWriteToolPlugin = {
  name: "remove_from_group",
  level: "C",
  statusPhrase: "Готовлю удаление из группы…",
  description:
    "Убрать СОТРУДНИКА CRM из группы Telegram (group — словами директора) или из всех групп и каналов компании (group не задан). " +
    "По умолчанию так, что вернуть можно новой ссылкой; forever=true — навсегда, только если директор прямо сказал «навсегда». " +
    "Учётку CRM не трогает: для увольнения целиком — offboard_staff. Учётку владельца не трогает никто.",
  parameters: {
    type: "object",
    properties: {
      agentId: { type: "string" },
      group: { type: "string", description: "Какая группа; пусто — из всех" },
      forever: { type: "boolean", description: "Навсегда — только по прямым словам директора" },
    },
    required: ["agentId"],
  },
  allowed: allowedFor,
  executor: removeFromGroupExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ───────────────────────────── закрепить своё сообщение ─────────────────────────────

const pinArgs = z.object({ group: z.string().trim().min(1).max(200), unpin: z.boolean().optional() });
type PinArgs = z.infer<typeof pinArgs>;

export const pinGroupMessageExecutor: AssistantActionExecutor<PinArgs> = {
  tool: "pin_group_message",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => pinArgs.parse(raw),
  async snapshot(args, actor) {
    await leaderOf(actor);
    const chat = await resolveKnownGroup(args.group);
    const [last] = await recentGroupBotMessages(chat.chatId, 1);
    return { chatId: chat.chatId, messageId: last?.messageId ?? null };
  },
  async buildPreview(args, raw, actor) {
    await leaderOf(actor);
    const snap = raw as { chatId: string; messageId: number | null };
    const chat = await resolveKnownGroup(args.group);
    if (!args.unpin && !snap.messageId) throw new AssistantActionError(409, "NOTHING", "В этой группе я за последние двое суток ничего не писала — закреплять нечего");
    return {
      title: `📌 ${args.unpin ? "Открепить" : "Закрепить"} моё сообщение: ${chatDisplayName(chat)}`.slice(0, 200),
      was: { Группа: chatDisplayName(chat) },
      becomes: { Сообщение: args.unpin ? "откреплено" : "моё последнее — закреплено (без звука)" },
    };
  },
  async execute(args, actor, ctx) {
    await leaderOf(actor);
    const snap = ctx.snapshotBefore as { chatId: string; messageId: number | null };
    try {
      if (args.unpin) await unpinMessage(snap.chatId, snap.messageId ?? undefined);
      else await pinMessage(snap.chatId, snap.messageId!, true);
    } catch (err) {
      throw new AssistantActionError(409, "TELEGRAM", `Telegram не дал: ${explainTelegramRefusal(err)}`);
    }
    return { result: { pinned: !args.unpin, messageId: snap.messageId }, audit: { entityType: "TelegramGroup", entityId: snap.chatId } };
  },
};

export const pinGroupMessageTool: AssistantWriteToolPlugin = {
  name: "pin_group_message",
  level: "C",
  statusPhrase: "Готовлю закрепление…",
  description:
    "Закрепить в группе МОЁ последнее сообщение (за двое суток) или открепить (unpin=true). Зови, когда директор просит «закрепи это в группе». " +
    "Чужие сообщения не закрепляю: номера их сообщений Telegram мне не даёт.",
  parameters: {
    type: "object",
    properties: { group: { type: "string" }, unpin: { type: "boolean" } },
    required: ["group"],
  },
  allowed: allowedFor,
  executor: pinGroupMessageExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

// ───────────────────────────── удалить свои сообщения ─────────────────────────────

const deleteArgs = z.object({ group: z.string().trim().min(1).max(200), count: z.coerce.number().int().min(1).max(20).default(1) });
type DeleteArgs = z.infer<typeof deleteArgs>;

export const deleteGroupMessagesExecutor: AssistantActionExecutor<DeleteArgs> = {
  tool: "delete_group_messages",
  requires: REQUIRES,
  channels: ["crm", "telegram"],
  privateTelegram: true,
  parseArgs: (raw) => deleteArgs.parse(raw),
  async snapshot(args, actor) {
    await leaderOf(actor);
    const chat = await resolveKnownGroup(args.group);
    const rows = await recentGroupBotMessages(chat.chatId, args.count);
    return { chatId: chat.chatId, messageIds: rows.map((r) => r.messageId) };
  },
  async buildPreview(args, raw, actor) {
    await leaderOf(actor);
    const snap = raw as { chatId: string; messageIds: number[] };
    const chat = await resolveKnownGroup(args.group);
    if (snap.messageIds.length === 0) throw new AssistantActionError(409, "NOTHING", "Моих сообщений моложе двух суток в этой группе нет — Telegram старше не удаляет");
    return {
      title: `🗑 Удалить мои сообщения: ${chatDisplayName(chat)}`.slice(0, 200),
      was: { Группа: chatDisplayName(chat), "Моих последних": snap.messageIds.length },
      becomes: { Сообщения: "удалены у всех" },
      risk: "Удаляются только МОИ последние сообщения; вернуть их нельзя.",
      irreversible: true,
    };
  },
  async execute(args, actor, ctx) {
    await leaderOf(actor);
    const snap = ctx.snapshotBefore as { chatId: string; messageIds: number[] };
    try {
      await deleteMessagesBatch(snap.chatId, snap.messageIds);
    } catch (err) {
      throw new AssistantActionError(409, "TELEGRAM", `Telegram не дал удалить: ${explainTelegramRefusal(err)}`);
    }
    await forgetGroupBotMessages(snap.chatId, snap.messageIds);
    return { result: { deleted: snap.messageIds.length }, audit: { entityType: "TelegramGroup", entityId: snap.chatId } };
  },
};

export const deleteGroupMessagesTool: AssistantWriteToolPlugin = {
  name: "delete_group_messages",
  level: "C",
  statusPhrase: "Готовлю удаление сообщений…",
  description:
    "Удалить МОИ последние сообщения в группе (count, по умолчанию 1, до 20; только моложе двух суток — так устроен Telegram). " +
    "Зови на «удали своё сообщение в группе», «сотри, что ты написала». Чужие сообщения не удаляю.",
  parameters: {
    type: "object",
    properties: { group: { type: "string" }, count: { type: "number", description: "Сколько последних, 1–20" } },
    required: ["group"],
  },
  allowed: allowedFor,
  executor: deleteGroupMessagesExecutor as unknown as AssistantWriteToolPlugin["executor"],
};

export const telegramGroupTools: AssistantToolPlugin[] = [listTelegramGroupsTool, inviteToGroupTool, removeFromGroupTool, pinGroupMessageTool, deleteGroupMessagesTool];
