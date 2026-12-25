import { prisma } from "../db.js";
import { cronSkipped } from "./cronTickContext.js";
import { listKnownTelegramChats, type KnownTelegramChat } from "./telegramWorkGroups.js";
import { staffNoticeRecipients } from "./staffSecurityNotify.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { sendPushToAgents } from "../push.js";
import { getBotRights, type BotRightsReport } from "../telegram/groupAdmin.js";
import { getChatTitle, getWebhookInfo, isTelegramEnabled, refreshWebhookAllowedUpdates, TELEGRAM_ALLOWED_UPDATES } from "../telegram/api.js";
import { telegramUpdatesMode } from "../telegram/updatesMode.js";

/**
 * ПРАВА БОТА В ГРУППАХ TELEGRAM — ПРОВЕРКА И СООБЩЕНИЕ РУКОВОДСТВУ (director-control, 29.11.2026).
 *
 * Всё, что Шабнам делает с людьми в группах (приглашает, убирает уволенного, выгоняет чужого по
 * ссылке новичка), работает только у бота-администратора с галочками «Приглашать по ссылке» и
 * «Блокировать участников». Снять галочку можно в любой момент, и узнаётся это обычно в день
 * увольнения. Поэтому права проверяются заранее:
 *  - при старте worker (через минуту после подъёма) и раз в сутки (cron «telegram-group-rights»);
 *  - сразу, когда Telegram сообщает, что статус бота в группе сменился (`my_chat_member`);
 *  - по просьбе директора (инструмент `list_telegram_groups`).
 * Итог каждой проверки — строка в `TelegramGroupBotRights` (её читает инструмент), а о НОВОЙ проблеме
 * руководство получает одно сообщение: пока проблема та же, не повторяем; починили — отметка снимается.
 *
 * Здесь же — подписка вебхука на события состава групп (`ensureWebhookAllowedUpdates`): без
 * `chat_member` в allowed_updates Telegram о вступлении не сообщает вовсе.
 */

/** Что в чате нужно, чтобы Шабнам управляла людьми. Канал и чаты публикаций — только «убрать уволенного». */
const NEEDS: Record<KnownTelegramChat["kind"], readonly ("canInvite" | "canRestrict")[]> = {
  newcomer: ["canInvite", "canRestrict"],
  work_group: ["canInvite", "canRestrict"],
  channel: ["canRestrict"],
  discussion: ["canRestrict"],
  extra: ["canRestrict"],
};

const NEED_LABEL = {
  canInvite: "нет галочки «Приглашать по ссылке»",
  canRestrict: "нет галочки «Блокировать участников»",
} as const;

export interface GroupRightsRow {
  chatId: string;
  kind: KnownTelegramChat["kind"];
  label: string;
  title: string | null;
  rights: BotRightsReport;
  /** Чего не хватает для управления людьми; null — всё в порядке. */
  problem: string | null;
}

/** Проблема чата одной строкой (она же подпись «уже сказано» в notifiedKey). */
export function groupRightsProblem(kind: KnownTelegramChat["kind"], rights: BotRightsReport): string | null {
  if (rights.error) return `бот не видит чат (${rights.error.replace(/^Telegram API \w+: /, "").slice(0, 120)})`;
  if (!rights.isAdmin) return "бот не администратор";
  const lacks = NEEDS[kind].filter((need) => !rights[need]).map((need) => NEED_LABEL[need]);
  return lacks.length ? lacks.join(", ") : null;
}

async function titleOf(chatId: string): Promise<string | null> {
  try {
    return await getChatTitle(chatId);
  } catch {
    return null;
  }
}

export interface CheckGroupRightsOptions {
  /** Только эти чаты (событие my_chat_member); по умолчанию — все известные. */
  chatIds?: string[];
  /** Сообщать руководству о новых проблемах (крон и события — да; чтение инструментом — нет). */
  notify?: boolean;
  now?: Date;
}

export async function checkBotGroupRights(opts: CheckGroupRightsOptions = {}): Promise<GroupRightsRow[]> {
  const now = opts.now ?? new Date();
  const only = opts.chatIds ? new Set(opts.chatIds.map((id) => id.toLowerCase())) : null;
  const known = await listKnownTelegramChats();
  const chats = only ? known.filter((c) => only.has(c.chatId.toLowerCase())) : known;
  const rows: GroupRightsRow[] = [];
  for (const chat of chats) {
    // По одному: чатов единицы, а пачка параллельных getChatMember упирается в лимиты Telegram.
    const [rights, title] = [await getBotRights(chat.chatId), await titleOf(chat.chatId)];
    rows.push({ chatId: chat.chatId, kind: chat.kind, label: chat.label, title, rights, problem: groupRightsProblem(chat.kind, rights) });
  }

  const before = new Map(
    (await prisma.telegramGroupBotRights.findMany({ where: { chatId: { in: rows.map((r) => r.chatId) } }, select: { chatId: true, notifiedKey: true } }))
      .map((r) => [r.chatId, r.notifiedKey]),
  );
  const fresh = rows.filter((r) => r.problem && before.get(r.chatId) !== r.problem);
  let notified = false;
  if (opts.notify && fresh.length > 0) notified = await notifyAboutRights(fresh);

  for (const row of rows) {
    const data = {
      title: row.title,
      kind: row.kind,
      status: row.rights.status,
      isAdmin: row.rights.isAdmin,
      canInvite: row.rights.canInvite,
      canRestrict: row.rights.canRestrict,
      canDelete: row.rights.canDelete,
      canPin: row.rights.canPin,
      missing: row.rights.missing,
      error: row.rights.error ?? null,
      checkedAt: now,
      // Починили — отметка снимается; новая проблема запоминается, только если о ней и правда сказали.
      notifiedKey: !row.problem ? null : notified && fresh.includes(row) ? row.problem : before.get(row.chatId) ?? null,
    };
    await prisma.telegramGroupBotRights.upsert({ where: { chatId: row.chatId }, create: { chatId: row.chatId, ...data }, update: data });
  }
  if (!only) {
    // Чат убрали из Настроек или отключили от Шабнам — строка о нём больше не нужна.
    await prisma.telegramGroupBotRights.deleteMany({ where: { chatId: { notIn: known.map((c) => c.chatId) } } });
  }
  return rows;
}

export const chatDisplayName = (row: { label: string; title: string | null }): string => (row.title ? `${row.label} «${row.title}»` : row.label);

async function notifyAboutRights(rows: GroupRightsRow[]): Promise<boolean> {
  try {
    // Группы, где Шабнам работает с людьми каждый день, — ещё и в «Здоровье системы»: там не потеряется.
    for (const row of rows.filter((r) => r.kind === "newcomer" || r.kind === "work_group")) {
      void logSystemError("telegram", `Группа Telegram ${chatDisplayName(row)}: ${row.problem}. Шабнам не сможет приглашать и убирать людей.`, {
        dedupKey: `telegram-group-rights:${row.chatId}`,
        dedupWindowMs: 24 * 60 * 60_000,
      });
    }
    const recipients = await staffNoticeRecipients("");
    if (recipients.length === 0) return false;
    await sendPushToAgents(recipients, {
      kind: "security",
      title: "Шабнам: не хватает прав в группах Telegram",
      body: [
        ...rows.map((r) => `• ${chatDisplayName(r)}: ${r.problem}`),
        "Как исправить: группа → Управление → Администраторы → бот → включите «Приглашать по ссылке» и «Блокировать участников».",
        "Без этого уволенный останется в группе, а новичок не получит ссылку.",
      ]
        .join("\n")
        .slice(0, 1500),
      url: "/settings",
      tag: "telegram-group-rights",
    });
    return true;
  } catch (err) {
    void logSystemError("api", `Сообщение о правах бота в группах не ушло: ${describeError(err)}`, { dedupKey: "telegram-group-rights-notify" });
    return false;
  }
}

/** Последняя сохранённая проверка — для инструмента, когда свежая не нужна или Telegram недоступен. */
export async function readStoredGroupRights() {
  return prisma.telegramGroupBotRights.findMany({ orderBy: { chatId: "asc" }, take: 500 });
}

export type WebhookUpdatesOutcome = "polling" | "no-webhook" | "ok" | "refreshed" | "off" | "failed";

/**
 * Вебхук подписан на события состава групп? Нет — досылаем список (тот же адрес и секрет, очередь не
 * сбрасывается). Long polling передаёт список в каждом getUpdates — ему это не нужно.
 * Выключатель на случай сюрприза: TELEGRAM_WEBHOOK_AUTO_ALLOWED_UPDATES=0.
 */
export async function ensureWebhookAllowedUpdates(): Promise<WebhookUpdatesOutcome> {
  if (!isTelegramEnabled() || telegramUpdatesMode() !== "webhook") return "polling";
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) return "polling";
  try {
    const info = await getWebhookInfo();
    if (!info.url) return "no-webhook";
    const have = new Set(info.allowed_updates ?? []);
    const lacks = TELEGRAM_ALLOWED_UPDATES.filter((type) => !have.has(type));
    if (lacks.length === 0) return "ok";
    // Свой сертификат (ревью 29.11.2026, М7): setWebhook без файла сертификата снял бы его, и Telegram перестал бы
    // доставлять. Такой вебхук не трогаем — только запись в «Здоровье системы»: список событий обновить руками.
    if (info.has_custom_certificate) {
      void logSystemError("telegram", `Вебхук Telegram на своём сертификате не подписан на ${lacks.join(", ")}: автообновление его не трогает. Переустановите вебхук с сертификатом и allowed_updates вручную.`, {
        dedupKey: "telegram-webhook-allowed-updates",
        dedupWindowMs: 24 * 60 * 60_000,
      });
      return "off";
    }
    if (process.env.TELEGRAM_WEBHOOK_AUTO_ALLOWED_UPDATES === "0") {
      void logSystemError("telegram", `Вебхук Telegram не подписан на события ${lacks.join(", ")}: Шабнам не увидит, кто вошёл в группу по ссылке. Автообновление выключено.`, {
        dedupKey: "telegram-webhook-allowed-updates",
        dedupWindowMs: 24 * 60 * 60_000,
      });
      return "off";
    }
    await refreshWebhookAllowedUpdates(info, secret);
    console.log(`[telegram] вебхук подписан на события: ${TELEGRAM_ALLOWED_UPDATES.join(", ")} (не хватало: ${lacks.join(", ")})`);
    return "refreshed";
  } catch (err) {
    void logSystemError("telegram", `Не удалось подписать вебхук Telegram на события групп: ${describeError(err)}`, {
      dedupKey: "telegram-webhook-allowed-updates",
      dedupWindowMs: 24 * 60 * 60_000,
    });
    return "failed";
  }
}

/** Плановая проверка (старт worker и раз в сутки): подписка на события + права во всех чатах. */
export async function runTelegramGroupRightsWatch(now: Date = new Date()): Promise<{ webhook: WebhookUpdatesOutcome; checked: number; problems: number }> {
  if (!isTelegramEnabled()) return cronSkipped("off", "Telegram не подключён", { webhook: "polling", checked: 0, problems: 0 });
  const webhook = await ensureWebhookAllowedUpdates();
  const rows = await checkBotGroupRights({ notify: true, now });
  // Меню команд по ролям — тем же суточным заходом (lib/telegramCommandMenus.ts); сбой меню не мешает правам.
  await import("./telegramCommandMenus.js").then((m) => m.syncBotCommandMenus()).catch(() => undefined);
  return { webhook, checked: rows.length, problems: rows.filter((r) => r.problem).length };
}
