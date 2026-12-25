import { prisma } from "../db.js";
import { cronSkipped } from "./cronTickContext.js";
import { sendHtmlMessage } from "../telegram/api.js";
import { escapeHtml } from "../telegram/assistantReply.js";
import { sendPushToAgents } from "../push.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { describeError } from "./describeError.js";
import { pickOnePartText, sendSms } from "./sms/index.js";
import { staffNoticeRecipients } from "./staffSecurityNotify.js";
import { logSystemError } from "./systemError.js";
import { createTelegramLinkCode } from "./telegramLinkCode.js";
import { academyInviteDm, issueAcademyInvite } from "./academyInvite.js";
import { GroupInviteError, issueGroupInvite, onGroupInviteJoined, type JoinedInvite } from "./telegramGroupInvites.js";

/**
 * ЦЕПОЧКА НОВИЧКА (director-control, этап 2, 29.11.2026; владелец: «в СМС только ссылка на Шабнам, специальная.
 * Человек переходит, Шабнам даёт следующую ссылку — подключить Академию. Когда подключился к Академии, Шабнам
 * тут же говорит, что выполнено, и даёт ссылку в нашу группу Royal Home. Всё без подтверждения, автоматически»).
 *
 *  1. Завели сотрудника (lib/staffAdmin.ts::createStaffMember — одна дверь для CRM и Шабнам) → СМС: короткий
 *     текст RU+TJ и ОДНА ссылка на `t.me/<бот>?start=<код привязки>`, код на 7 дней. Ссылку с кодом НЕ укорачиваем
 *     и в журнал СМС пишем без кода (ревью 29.11.2026, М8).
 *     Строка `NewcomerOnboarding` заводится ДО отправки: второй вызов СМС не продублирует.
 *  2. /start с кодом → привязка (lib/telegramAgentLink.ts) → `onNewcomerLinked` → приветствие и личная ссылка
 *     в бот Академии (24.12.2026: Академия — бот, не группа; lib/academyInvite.ts, рубильник
 *     `newcomerAcademyStepEnabled`; нет связи с Академией — общая ссылка «Подать заявку»), и сразу за ней — ссылка
 *     в первую группу из `Settings.newcomerGroupChatIds` (группа Royal Home). Вход в Академию цепочку не держит:
 *     Академия не сообщает CRM о входе, а застрявший на ней новичок не попал бы в группу.
 *  3. Вошёл в группу именно он (telegram/groupMembershipUpdates.ts сверяет telegramUserId; чужого убирает) → «Готово»
 *     и ссылка в следующую группу, если она есть → … → «Всё готово» и что дальше.
 *  4. Добивание (крон `newcomer-chain-nudge`): не открыл СМС за сутки — ОДНО повторное СМС; застрял на группе
 *     сутки — ОДНО напоминание в личке с новой ссылкой; руководству раз в день «кто не подключился».
 *
 * Группы и их порядок — только из Настроек. Учётку владельца цепочка не трогает. Рубильник `welcomeChainEnabled`.
 */

export const NEWCOMER_LINK_TTL_MS = 7 * 24 * 60 * 60_000;
export const NEWCOMER_NUDGE_AFTER_MS = 24 * 60 * 60_000;
/** Предел одной части СМС в кириллице (70 знаков, packages/shared/src/smsLength.ts); ссылка с кодом привязки не укорачивается. */
export const SMS_ONE_PART_UCS2 = 70;

/**
 * Одна часть СМС (24.12.2026, владелец: «не раздувались в 2-3 сообщения»): ссылка с кодом привязки не укорачивается
 * (секрет), поэтому текст подгоняем под неё: от полного к самому краткому, первый, что влез в одну часть.
 */
export function newcomerSmsText(url: string): string {
  return pickOnePartText([`Royal Home: подключите Шабнам ${url}`, `Подключите Шабнам: ${url}`, `Шабнам: ${url}`, url]);
}

const TEXTS = {
  first: (name: string, group: string) => ({
    ru: `Здравствуйте, ${name}! Я Шабнам, помощница Royal Home. Первый шаг: вступите в «${group}». Ссылка только для вас, сработает один раз:`,
    tg: `Ассалому алейкум, ${name}! Ман Шабнам, ёрдамчии Royal Home. Қадами аввал: ба «${group}» ҳамроҳ шавед. Ссылка танҳо барои шумо, як бор кор мекунад:`,
  }),
  next: (prev: string, group: string) => ({
    ru: `Готово, вы в «${prev}». Следующий шаг: «${group}». Ссылка только для вас:`,
    tg: `Тайёр, шумо дар «${prev}». Қадами навбатӣ: «${group}». Ссылка танҳо барои шумо:`,
  }),
  done: (prev: string | null) => ({
    ru: `${prev ? `Готово, вы в «${prev}». ` : ""}Всё готово! Дальше: уроки в Академии и в CRM (раздел «Уроки»). В группе зовите меня по имени: «Шабнам, …», а в личке просто пишите или надиктуйте просьбу.`,
    tg: `${prev ? `Тайёр, шумо дар «${prev}». ` : ""}Ҳамааш тайёр! Минбаъд: дарсҳо дар Академия ва дар CRM (бахши «Дарсҳо»). Дар гурӯҳ маро бо ном ҷеғ занед: «Шабнам, …», дар ин ҷо бошад, дархостатонро нависед ё бо овоз гӯед.`,
  }),
  onlyShabnam: () => ({
    ru: "Готово, вы подключены к Шабнам. Пишите или надиктуйте просьбу, я помогу с CRM.",
    tg: "Тайёр, шумо ба Шабнам пайваст шудед. Дархостатонро нависед ё бо овоз гӯед, дар CRM ёрӣ медиҳам.",
  }),
  afterAcademy: (group: string) => ({
    ru: `Следующий шаг: вступите в «${group}». Ссылка только для вас, сработает один раз:`,
    tg: `Қадами навбатӣ: ба «${group}» ҳамроҳ шавед. Ссылка танҳо барои шумо, як бор кор мекунад:`,
  }),
  nudge: (group: string) => ({
    ru: `Напоминаю: вы ещё не вступили в «${group}». Вот новая ссылка, только для вас:`,
    tg: `Хотиррасонӣ: шумо ҳанӯз ба «${group}» ҳамроҳ нашудаед. Ин ссылкаи нав, танҳо барои шумо:`,
  }),
};

const both = (t: { ru: string; tg: string }) => `${t.ru}\n\n${t.tg}`;

export type NewcomerStatus = "sms_sent" | "sms_failed" | "linked" | "in_groups" | "done" | "stuck";

async function newcomerGroups(): Promise<{ chatId: string; name: string }[]> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { newcomerGroupChatIds: true } });
  const ids = (s?.newcomerGroupChatIds ?? []).map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0) return [];
  const titles = new Map(
    (await prisma.telegramGroupBotRights.findMany({ where: { chatId: { in: ids } }, select: { chatId: true, title: true } })).map((r) => [r.chatId, r.title]),
  );
  // Академия — бот, а не группа (24.12.2026): запасное имя группы без названия — «Группа Royal Home», дальше по номеру.
  return ids.map((chatId, i) => ({ chatId, name: titles.get(chatId) ?? (i === 0 ? "Группа Royal Home" : `Группа №${i + 1}`) }));
}

async function eligibleAgent(agentId: string) {
  const a = await prisma.agent.findUnique({
    where: { id: agentId },
    select: { id: true, fullName: true, phone: true, isActive: true, isOwner: true, telegramChatId: true, telegramUserId: true },
  });
  if (!a || !a.isActive || a.isOwner || a.phone.includes("-deleted:")) return null;
  return a;
}

const firstName = (full: string) => full.trim().split(/\s+/)[0] ?? full;

async function dm(chatId: string, text: { ru: string; tg: string }, link?: string): Promise<boolean> {
  const html = `${escapeHtml(both(text))}${link ? `\n\n${escapeHtml(link)}` : ""}`;
  try {
    await sendHtmlMessage(chatId, html);
    return true;
  } catch {
    return false;
  }
}

async function sendWelcomeSms(agent: { id: string; phone: string }, now: Date): Promise<{ ok: boolean; url: string | null; error?: string }> {
  void now;
  const { deepLink } = await createTelegramLinkCode(agent.id, NEWCOMER_LINK_TTL_MS);
  if (!deepLink) return { ok: false, url: null, error: "бот Telegram не настроен — диплинк не собрать" };
  return sendWelcomeText(agent, deepLink);
}

/**
 * Ссылка с кодом привязки (ревью 29.11.2026, М8): НЕ укорачивается (короткий код слабее кода привязки и жил бы
 * дольше него) и в журнал СМС уходит без кода — в журнале его видят все, кто открывает историю СМС.
 */
async function sendWelcomeText(agent: { id: string; phone: string }, deepLink: string): Promise<{ ok: boolean; url: string | null; error?: string }> {
  const sent = await sendSms({
    phone: agent.phone,
    text: newcomerSmsText(deepLink),
    journalText: newcomerSmsText(maskLinkCode(deepLink)),
    purpose: "STAFF_WELCOME",
    agentId: agent.id,
  });
  return sent.ok ? { ok: true, url: deepLink } : { ok: false, url: deepLink, error: sent.error };
}

/** `?start=<код>` → `?start=…` для журнала. */
export function maskLinkCode(url: string): string {
  return url.replace(/([?&]start=)[^&\s]+/, "$1…");
}

export type StartOutcome = "disabled" | "not_eligible" | "exists" | "sms_sent" | "sms_failed" | "linked";

/** Шаг 1. Повторный вызов без force — ничего не шлёт (строка уже есть). */
export async function startNewcomerChain(agentId: string, opts: { force?: boolean; now?: Date } = {}): Promise<StartOutcome> {
  const now = opts.now ?? new Date();
  if (!(await automationSwitchOn("welcomeChainEnabled"))) return "disabled";
  const agent = await eligibleAgent(agentId);
  if (!agent) return "not_eligible";
  if (!opts.force) {
    // Заявка на цепочку — до отправки: второй процесс/повтор упрётся в первичный ключ.
    try {
      await prisma.newcomerOnboarding.create({ data: { agentId, status: "sms_sent", stepAt: now } });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") return "exists";
      throw err;
    }
  } else {
    await prisma.newcomerOnboarding.upsert({ where: { agentId }, create: { agentId, status: "sms_sent", stepAt: now }, update: { stepAt: now, reminderSentAt: null } });
  }
  // Telegram уже привязан (привязали из профиля раньше СМС) — сразу к группам.
  if (agent.telegramChatId) {
    await prisma.newcomerOnboarding.update({ where: { agentId }, data: { status: "linked", linkedAt: now } });
    await advanceNewcomer(agentId, { now });
    return "linked";
  }
  const sms = await sendWelcomeSms(agent, now);
  await prisma.newcomerOnboarding.update({
    where: { agentId },
    data: sms.ok
      ? { status: "sms_sent", smsSentAt: now, smsCount: { increment: 1 }, shortUrl: sms.url, lastError: null }
      : { status: "sms_failed", lastError: (sms.error ?? "СМС не ушло").slice(0, 500), shortUrl: sms.url },
  });
  return sms.ok ? "sms_sent" : "sms_failed";
}

/** Шаг 2: Telegram привязан. Зовёт lib/telegramAgentLink.ts на любой путь привязки. Не новичок — ничего. */
export async function onNewcomerLinked(agentId: string, now: Date = new Date()): Promise<void> {
  const row = await prisma.newcomerOnboarding.findUnique({ where: { agentId }, select: { status: true } });
  if (!row || (row.status !== "sms_sent" && row.status !== "sms_failed")) return;
  const claimed = await prisma.newcomerOnboarding.updateMany({
    where: { agentId, status: { in: ["sms_sent", "sms_failed"] } },
    data: { status: "linked", linkedAt: now, stepAt: now },
  });
  if (claimed.count !== 1) return;
  await advanceNewcomer(agentId, { now });
}

/**
 * Выдать ссылку в текущую группу (groupIndex) или закончить. Уже состоит в группе — сразу следующая.
 * `joined` — название группы, в которую он только что вошёл (для «Готово, вы в …»).
 */
export async function advanceNewcomer(agentId: string, opts: { now?: Date; joined?: string | null; nudge?: boolean } = {}): Promise<NewcomerStatus | null> {
  const now = opts.now ?? new Date();
  const agent = await eligibleAgent(agentId);
  const row = await prisma.newcomerOnboarding.findUnique({ where: { agentId } });
  if (!agent || !row || !agent.telegramChatId) return null;
  const groups = await newcomerGroups();
  let idx = row.groupIndex;
  let prev = opts.joined ?? null;
  const academySent = await academyStep(agent, row, now);
  while (idx < groups.length) {
    const group = groups[idx]!;
    try {
      const out = await issueGroupInvite({ agentId, chatId: group.chatId, purpose: "newcomer", now });
      if (out.kind === "already_member") {
        prev = group.name;
        idx += 1;
        continue;
      }
      const text = opts.nudge
        ? TEXTS.nudge(group.name)
        : prev
          ? TEXTS.next(prev, group.name)
          : academySent
            ? TEXTS.afterAcademy(group.name)
            : TEXTS.first(firstName(agent.fullName), group.name);
      await dm(agent.telegramChatId, text, out.invite.link);
      await prisma.newcomerOnboarding.update({ where: { agentId }, data: { status: "in_groups", groupIndex: idx, stepAt: now, lastError: null } });
      return "in_groups";
    } catch (err) {
      const msg = err instanceof GroupInviteError ? err.message : describeError(err);
      await prisma.newcomerOnboarding.update({ where: { agentId }, data: { status: "stuck", groupIndex: idx, lastError: msg.slice(0, 500), stepAt: now } });
      void logSystemError("telegram", `Цепочка новичка: ссылку в «${group.name}» выдать не удалось: ${msg}`, { dedupKey: `newcomer-chain-stuck:${group.chatId}`, dedupWindowMs: 24 * 60 * 60_000 });
      return "stuck";
    }
  }
  await dm(agent.telegramChatId, groups.length === 0 && !academySent ? TEXTS.onlyShabnam() : TEXTS.done(prev));
  await prisma.newcomerOnboarding.update({ where: { agentId }, data: { status: "done", groupIndex: groups.length, doneAt: now, stepAt: now, lastError: null } });
  return "done";
}

/** Причина «заблокирован в Академии» — решение Академии: шаг закрыт, повторов нет (в отличие от сбоя отправки). */
export const ACADEMY_BLOCKED_REASON = "в Академии этот человек заблокирован: ссылку не отправила";

/**
 * Шаг «Академия» (24.12.2026): один раз на новичка, сразу после подключения Шабнам. Метка academySentAt ставится
 * условным апдейтом ДО отправки: два процесса не пришлют две ссылки.
 *
 * Не дошло в Telegram (бот остановлен, сеть): метка снимается, причина пишется в academyError (своё поле — шаг групп
 * затирает lastError), и шаг повторяется при следующем заходе цепочки — вход в группу, напоминание через сутки
 * (nudgeNewcomers), «пришли ссылки ещё раз» директора. Причину директор видит в newcomer_status и в итоге дня.
 * Заблокирован в Академии — решение Академии: academyError = ACADEMY_BLOCKED_REASON, повторов нет.
 * Возвращает true, если сообщение про Академию ушло.
 */
async function academyStep(
  agent: { id: string; fullName: string; telegramChatId: string | null },
  row: { status: string; academySentAt: Date | null; academyError: string | null },
  now: Date,
): Promise<boolean> {
  if (row.academySentAt || !agent.telegramChatId) return false;
  const retry = row.academyError !== null && row.academyError !== ACADEMY_BLOCKED_REASON;
  if (row.status !== "linked" && !retry) return false;
  if (!(await automationSwitchOn("newcomerAcademyStepEnabled"))) return false;
  const claimed = await prisma.newcomerOnboarding.updateMany({ where: { agentId: agent.id, academySentAt: null }, data: { academySentAt: now } });
  if (claimed.count !== 1) return false;
  const invite = await issueAcademyInvite(agent);
  if (invite.kind === "blocked") {
    await prisma.newcomerOnboarding.update({ where: { agentId: agent.id }, data: { academySentAt: null, academyError: ACADEMY_BLOCKED_REASON } });
    return false;
  }
  const sent = await dm(agent.telegramChatId, academyInviteDm(invite, firstName(agent.fullName), row.status === "linked"), invite.link);
  if (!sent) {
    await prisma.newcomerOnboarding.update({ where: { agentId: agent.id }, data: { academySentAt: null, academyError: "ссылка в Академию не дошла в Telegram: попробую снова на следующем шаге" } });
    return false;
  }
  await prisma.newcomerOnboarding.update({ where: { agentId: agent.id }, data: { academyError: null } });
  await markAcademyInvited(agent.id, now);
  return true;
}

/** Человеку отдали ссылку в Академию (любым путём) — для увольнения: тогда его надо закрыть и в боте Академии. */
export async function markAcademyInvited(agentId: string, now: Date = new Date()): Promise<void> {
  await prisma.agent.update({ where: { id: agentId }, data: { academyInvitedAt: now } }).catch(() => undefined);
}

/** Шаг 3: вошёл по ссылке именно он (сверено в telegram/groupMembershipUpdates.ts). */
export async function onNewcomerJoined(invite: JoinedInvite, now: Date = new Date()): Promise<void> {
  if (invite.purpose !== "newcomer") return;
  const row = await prisma.newcomerOnboarding.findUnique({ where: { agentId: invite.agentId }, select: { groupIndex: true, status: true } });
  if (!row || row.status === "done") return;
  const groups = await newcomerGroups();
  const at = groups.findIndex((g) => g.chatId === invite.chatId);
  if (at < 0 || at < row.groupIndex) return;
  // Сдвиг шага — условный: дубль события не выдаст вторую ссылку.
  const moved = await prisma.newcomerOnboarding.updateMany({
    where: { agentId: invite.agentId, groupIndex: row.groupIndex, status: { not: "done" } },
    data: { groupIndex: at + 1, stepAt: now, reminderSentAt: null },
  });
  if (moved.count !== 1) return;
  await advanceNewcomer(invite.agentId, { now, joined: groups[at]!.name });
}

onGroupInviteJoined((invite) => onNewcomerJoined(invite).catch((err) => {
  void logSystemError("telegram", `Цепочка новичка после входа в группу: ${describeError(err)}`, { dedupKey: "newcomer-chain-joined" });
}));

/** Директор: «пришли новичку ссылки ещё раз». Не привязан — новое СМС; привязан — новая ссылка в текущую группу. */
export async function resendNewcomerLinks(agentId: string, now: Date = new Date()): Promise<{ kind: "sms" | "telegram" | "done" | "not_eligible" | "failed"; detail?: string }> {
  const agent = await eligibleAgent(agentId);
  if (!agent) return { kind: "not_eligible" };
  const row = await prisma.newcomerOnboarding.findUnique({ where: { agentId } });
  if (!agent.telegramChatId) {
    if (!row) await prisma.newcomerOnboarding.create({ data: { agentId, status: "sms_sent", stepAt: now } }).catch(() => undefined);
    const sms = await sendWelcomeSms(agent, now);
    await prisma.newcomerOnboarding.update({
      where: { agentId },
      data: sms.ok ? { status: "sms_sent", smsSentAt: now, smsCount: { increment: 1 }, shortUrl: sms.url, stepAt: now, lastError: null } : { status: "sms_failed", lastError: (sms.error ?? "").slice(0, 500) },
    });
    return sms.ok ? { kind: "sms" } : { kind: "failed", detail: sms.error };
  }
  if (!row) await prisma.newcomerOnboarding.create({ data: { agentId, status: "linked", linkedAt: now, stepAt: now } }).catch(() => undefined);
  if (row?.status === "done") {
    // Сделано, но директор просит снова — пройдём группы заново: где уже состоит, ссылка не нужна.
    await prisma.newcomerOnboarding.update({ where: { agentId }, data: { groupIndex: 0, status: "linked" } });
  }
  const status = await advanceNewcomer(agentId, { now });
  if (status === "done") return { kind: "done" };
  if (status === "stuck") return { kind: "failed", detail: (await prisma.newcomerOnboarding.findUnique({ where: { agentId }, select: { lastError: true } }))?.lastError ?? undefined };
  return { kind: "telegram" };
}

/**
 * Директор: «добавь N в Академию», «пришли N ссылку в Академию» (24.12.2026). Любому действующему сотруднику, не только
 * новичку. Подключён к Шабнам — ссылка ему в личку; не подключён — ссылка возвращается директору, чтобы переслать
 * (СМС ради этого не тратим). Ссылка та же, что уже выдана этому сотруднику (дверь Академии идемпотентна).
 */
export async function sendAcademyInvite(agentId: string, now: Date = new Date()): Promise<
  | { kind: "telegram"; personal: boolean }
  | { kind: "link"; link: string; personal: boolean }
  | { kind: "blocked" }
  | { kind: "not_eligible" }
  | { kind: "failed"; detail: string }
> {
  const agent = await eligibleAgent(agentId);
  if (!agent) return { kind: "not_eligible" };
  const invite = await issueAcademyInvite(agent);
  if (invite.kind === "blocked") return { kind: "blocked" };
  const personal = invite.kind === "personal";
  if (!agent.telegramChatId) {
    await markAcademyInvited(agentId, now);
    return { kind: "link", link: invite.link, personal };
  }
  const sent = await dm(agent.telegramChatId, academyInviteDm(invite, firstName(agent.fullName), false), invite.link);
  if (!sent) return { kind: "failed", detail: "Telegram не принял сообщение (возможно, сотрудник остановил бота)" };
  await prisma.newcomerOnboarding.updateMany({ where: { agentId, academySentAt: null }, data: { academySentAt: now, academyError: null } });
  await markAcademyInvited(agentId, now);
  return { kind: "telegram", personal };
}

const STEP_WORD: Record<string, string> = {
  sms_sent: "не открыл ссылку из СМС",
  sms_failed: "СМС не ушло",
  linked: "подключил Шабнам, ждёт ссылку в группу",
  in_groups: "не вступил в группу",
  stuck: "застрял: бот не смог выдать ссылку",
  done: "всё готово",
};

export interface NewcomerStatusRow {
  agentId: string;
  fullName: string;
  status: string;
  step: string;
  group: string | null;
  since: Date;
  smsCount: number;
  error: string | null;
  /** Почему ссылка в Академию не ушла (null — ушла или шага не было). */
  academyProblem: string | null;
}

/** «Кто не подключился»: незавершённые цепочки (или все за N дней). */
export async function listNewcomers(opts: { includeDone?: boolean; take?: number } = {}): Promise<NewcomerStatusRow[]> {
  const rows = await prisma.newcomerOnboarding.findMany({
    // Цепочка закончена, а ссылка в Академию так и не ушла — тоже показываем: директору решать.
    where: opts.includeDone
      ? { status: { not: "stopped" } }
      : { OR: [{ status: { notIn: ["done", "stopped"] } }, { status: "done", academySentAt: null, academyError: { not: null } }] },
    orderBy: { createdAt: "desc" },
    take: Math.min(opts.take ?? 30, 100),
  });
  if (rows.length === 0) return [];
  const agents = new Map(
    (await prisma.agent.findMany({ where: { id: { in: rows.map((r) => r.agentId) } }, select: { id: true, fullName: true, isActive: true } })).map((a) => [a.id, a]),
  );
  const groups = await newcomerGroups();
  return rows
    .filter((r) => agents.get(r.agentId)?.isActive)
    .map((r) => ({
      agentId: r.agentId,
      fullName: agents.get(r.agentId)!.fullName,
      status: r.status,
      step: STEP_WORD[r.status] ?? r.status,
      group: r.status === "in_groups" || r.status === "stuck" ? groups[r.groupIndex]?.name ?? null : null,
      since: r.stepAt,
      smsCount: r.smsCount,
      error: r.lastError,
      academyProblem: r.academySentAt ? null : r.academyError,
    }));
}

/**
 * Крон раз в час: одно повторное СМС, одно напоминание в личке. Каждое — условным апдейтом (два процесса и
 * повтор тика не продублируют). Итог руководству — `newcomerDailySummary`.
 */
export async function nudgeNewcomers(now: Date = new Date()): Promise<{ sms: number; reminders: number }> {
  if (!(await automationSwitchOn("welcomeChainEnabled"))) return { sms: 0, reminders: 0 };
  const cutoff = new Date(now.getTime() - NEWCOMER_NUDGE_AFTER_MS);
  let sms = 0;
  let reminders = 0;
  const unopened = await prisma.newcomerOnboarding.findMany({ where: { status: "sms_sent", smsCount: 1, smsSentAt: { lt: cutoff } }, take: 50 });
  for (const row of unopened) {
    const claimed = await prisma.newcomerOnboarding.updateMany({ where: { agentId: row.agentId, status: "sms_sent", smsCount: 1 }, data: { smsCount: 2 } });
    if (claimed.count !== 1) continue;
    const agent = await eligibleAgent(row.agentId);
    if (!agent || agent.telegramChatId) continue;
    // Та же ссылка, если ещё жива (код привязки — 7 дней); иначе новая.
    const url = row.shortUrl;
    const sent = url ? await sendWelcomeText(agent, url) : { ok: false as const, error: "нет ссылки" };
    if (sent.ok) {
      sms += 1;
      await prisma.newcomerOnboarding.update({ where: { agentId: row.agentId }, data: { smsSentAt: now } });
    } else {
      await prisma.newcomerOnboarding.update({ where: { agentId: row.agentId }, data: { lastError: (sent.error ?? "").slice(0, 500) } });
    }
  }
  const stuck = await prisma.newcomerOnboarding.findMany({ where: { status: "in_groups", reminderSentAt: null, stepAt: { lt: cutoff } }, take: 50 });
  for (const row of stuck) {
    const claimed = await prisma.newcomerOnboarding.updateMany({ where: { agentId: row.agentId, status: "in_groups", reminderSentAt: null }, data: { reminderSentAt: now } });
    if (claimed.count !== 1) continue;
    if ((await advanceNewcomer(row.agentId, { now, nudge: true })) === "in_groups") reminders += 1;
    // advanceNewcomer сдвинул stepAt — напоминание одно: reminderSentAt уже стоит.
    await prisma.newcomerOnboarding.updateMany({ where: { agentId: row.agentId }, data: { reminderSentAt: now } });
  }
  return { sms, reminders };
}

/** Раз в день руководству: кто из новичков не подключился (только если такие есть). */
export async function newcomerDailySummary(now: Date = new Date()): Promise<number> {
  if (!(await automationSwitchOn("welcomeChainEnabled"))) return cronSkipped("off", "выключатель", 0);
  const cutoff = new Date(now.getTime() - NEWCOMER_NUDGE_AFTER_MS);
  const rows = (await listNewcomers({ take: 50 })).filter((r) => r.since < cutoff);
  if (rows.length === 0) return 0;
  const recipients = await staffNoticeRecipients("");
  if (recipients.length === 0) return 0;
  await sendPushToAgents(recipients, {
    kind: "task",
    title: `Новички не подключились: ${rows.length}`,
    body: rows
      .slice(0, 10)
      .map((r) => `• ${r.fullName}: ${r.step}${r.group ? ` («${r.group}»)` : ""}${r.error && r.status !== "in_groups" ? `: ${r.error.slice(0, 80)}` : ""}${r.academyProblem ? `; Академия: ${r.academyProblem.slice(0, 80)}` : ""}`)
      .join("\n")
      .concat("\nСкажите Шабнам: «пришли новичку ссылки ещё раз».")
      .slice(0, 1500),
    url: "/team",
    tag: `newcomer-summary-${now.toISOString().slice(0, 10)}`,
  }).catch((err) => logSystemError("api", `Итог новичков не ушёл: ${describeError(err)}`, { dedupKey: "newcomer-summary" }));
  return rows.length;
}
