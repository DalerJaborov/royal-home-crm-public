import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import { invalidateAgentAccess } from "../auth/middleware.js";
import { revokeOtherSessions } from "./sessions.js";
import { revokeElevation } from "./stepUp.js";
import { closeStreamsForAgent } from "./eventBus.js";
import { syncAgentQueuePresence } from "./telephony/operatorQueue.js";
import { listKnownTelegramChats } from "./telegramWorkGroups.js";
import { explainTelegramRefusal, removeMemberFromChat } from "../telegram/groupAdmin.js";
import { closePendingInvites } from "./telegramGroupInvites.js";
import { clearStaffCommandMenu } from "./telegramCommandMenus.js";
import { sendPushToAgents } from "../push.js";
import { staffNoticeRecipients } from "./staffSecurityNotify.js";
import { logAgentAudit } from "./audit.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";

/**
 * УВОЛЬНЕНИЕ = ВСЕ ДОСТУПЫ ГАСНУТ СРАЗУ (владелец 29.11.2026: «когда человека увольняют, у него
 * все доступы сразу отключаются ко всем группам, включая Академию, и где у него ещё есть
 * доступ — всё полностью»).
 *
 * ОДНА ДВЕРЬ: её зовёт finishAccountDeactivation (lib/staffAdmin.ts) — то есть любое отключение
 * учётки в CRM (тумблер, «Передать дела» с отключением, удаление с историей, полное удаление,
 * `offboard_staff` через Шабнам). Отдельного пути «только для Шабнам» нет.
 *
 * ИНВЕНТАРЬ МЕСТ ДОСТУПА (найден по коду 29.11.2026; что гасится здесь, что — руками):
 *  1. crm      — сессии/refresh-токены (Session), окно подтверждения, живые потоки, кэш прав.
 *               Вход в CRM, PWA и приложение держатся только на них и на `isActive`.
 *  2. push     — подписки на пуши (PushSubscription) и одноразовые токены из пушей (PushActionToken).
 *  3. codes    — коды входа по СМС/Telegram (LoginSmsCode), ключи входа (Passkey), код привязки
 *               Telegram (Agent.telegramLinkCode): если учётку по ошибке включат, старым ключом
 *               не войти.
 *  4. shabnam  — ожидающие карточки Шабнам (AssistantAction PENDING), ожидания кода
 *               (AssistantStepUpChallenge), начатая привязка по номеру (AssistantTelegramLinkOffer).
 *  5. groups   — все группы/каналы, где есть наш бот (lib/telegramWorkGroups.ts): рабочие группы,
 *               канал и группа-обсуждение, доп. чаты, Академия и группа Royal Home. Удаление ban+unban
 *               (история группы цела, вернуть можно новой ссылкой); «навсегда» — без разбана.
 *               Группу без нашего бота закрыть нельзя — ручной шаг (так и пишется в итоге).
 *  6. telegram — привязка Telegram к учётке (chatId/userId) — ПОСЛЕ групп (нужен userId; снимок
 *               хранится в записи, поэтому повтор групп работает и после отвязки).
 *  7. phone    — очередь входящих на станции: пауза (как и раньше). Внутренний номер и переадресация
 *               на мобильный остаются на станции — живую АТС отсюда не правим: ручной шаг директору.
 *  8. academy  — Академия в CRM — вкладка «Уроки» (routes/lessons.ts, LessonProgress): только по
 *               входу в CRM, гаснет вместе с шагом 1. Telegram-группа Академии — в шаге 5.
 *               Отдельный бот школы (репозиторий school, Sweet School Bot) — другой продукт: учёток
 *               сотрудников Royal Home там нет; ученика там гасит его панель (POST /admin/contacts/:id/revoke).
 *  + codes    — ещё и короткие ссылки из его СМС (ShortLink) и цепочка новичка (NewcomerOnboarding → stopped);
 *  + groups   — неиспользованные ссылки-приглашения на одного (TelegramGroupInvite) отзываются;
 *  + telegram — меню команд в его личке снимается (lib/telegramCommandMenus.ts).
 *  9. outside  — вне CRM (номер WhatsApp на его телефоне, роли в Meta Business, почта, Google):
 *               CRM этого не видит — ручной список в итоге. Публичный сайт карточек агентов и их
 *               телефонов не показывает (lib/siteSync.ts — проверено), там гасить нечего.
 *  Учётка владельца (Agent.isOwner) не затрагивается никогда.
 *
 * Каждый шаг — отдельной отметкой со статусом. Повтор (крон, `retryStaffAccessRevocations`) доделывает
 * только `failed`; директор получает одно сообщение «где не получилось и почему».
 */

export const REVOCATION_STEPS = ["crm", "push", "codes", "shabnam", "groups", "telegram", "phone", "academy", "outside"] as const;
export type RevocationStep = (typeof REVOCATION_STEPS)[number];
export type StepStatus = "done" | "failed" | "manual" | "skipped";
export interface StepResult {
  status: StepStatus;
  detail: string;
  at: string;
}
export type StepsMap = Partial<Record<RevocationStep, StepResult>>;

export const STEP_LABELS: Record<RevocationStep, string> = {
  crm: "Вход в CRM (сессии, токены, приложение)",
  push: "Пуш-уведомления",
  codes: "Коды входа и ключи",
  shabnam: "Ожидающие действия Шабнам",
  groups: "Группы и каналы Telegram",
  telegram: "Привязка Telegram (Шабнам)",
  phone: "Телефония",
  academy: "Академия (уроки в CRM)",
  outside: "Вне CRM",
};

/** Сколько раз повторять недоделанное, прежде чем сдаться и сказать директору окончательно. */
export const MAX_REVOCATION_ATTEMPTS = 8;
const RETRY_BASE_MS = 30 * 60_000;

export interface RevokeOptions {
  actorId?: string | null;
  /** Убрать из групп навсегда (бан без разбана). Запоминается в записи и для повторов. */
  permanentBan?: boolean;
  /** Новое отключение (было активно → нет): все шаги заново. Иначе — только недоделанное. */
  restart?: boolean;
  /**
   * Убирать из групп Telegram — только при УВОЛЬНЕНИИ или удалении (ревью 29.11.2026). Временное отключение
   * (тумблер, «Передать дела» без «это увольнение», декрет) группы не трогает. Запоминается для повторов.
   */
  removeFromGroups?: boolean;
  /**
   * Шаги с вызовами Telegram (группы) — фоном: HTTP-запрос не ждёт по два вызова на группу (504, двойной запуск).
   * Быстрые шаги базы — сразу; группы — сразу после ответа, при сбое процесса — крон повтора.
   */
  background?: boolean;
  now?: Date;
}

/** Шаги, которые ходят в Telegram по нескольку раз — при `background` идут после ответа. */
const NETWORK_STEPS: ReadonlySet<RevocationStep> = new Set<RevocationStep>(["groups"]);
/** Один фоновый прогон на сотрудника в процессе: второе нажатие не запускает второй круг банов. */
const running = new Set<string>();

export interface RevocationReport {
  agentId: string;
  status: "done" | "partial" | "skipped_owner" | "skipped_active" | "not_found";
  steps: StepsMap;
  failed: RevocationStep[];
  manual: RevocationStep[];
}

interface Ctx {
  agentId: string;
  agentExists: boolean;
  telegramUserId: string | null;
  sipExtension: string | null;
  permanentBan: boolean;
  removeFromGroups: boolean;
}

function result(status: StepStatus, detail: string, now: Date): StepResult {
  return { status, detail, at: now.toISOString() };
}

const RUNNERS: Record<RevocationStep, (ctx: Ctx, now: Date) => Promise<StepResult>> = {
  async crm(ctx, now) {
    invalidateAgentAccess(ctx.agentId);
    const closed = ctx.agentExists ? await revokeOtherSessions(ctx.agentId) : 0;
    revokeElevation(ctx.agentId);
    closeStreamsForAgent(ctx.agentId);
    return result("done", `сессий закрыто: ${closed}`, now);
  },
  async push(ctx, now) {
    const [subs, tokens] = await Promise.all([
      prisma.pushSubscription.deleteMany({ where: { agentId: ctx.agentId } }),
      prisma.pushActionToken.deleteMany({ where: { agentId: ctx.agentId } }),
    ]);
    return result("done", `подписок снято: ${subs.count}, токенов: ${tokens.count}`, now);
  },
  async codes(ctx, now) {
    const [codes, passkeys] = await Promise.all([
      prisma.loginSmsCode.deleteMany({ where: { agentId: ctx.agentId } }),
      prisma.passkey.deleteMany({ where: { agentId: ctx.agentId } }),
    ]);
    if (ctx.agentExists) {
      await prisma.agent.updateMany({ where: { id: ctx.agentId }, data: { telegramLinkCode: null, telegramLinkCodeExpiresAt: null } });
    }
    // Короткие ссылки из его СМС (ведут на код привязки) гасим сразу, цепочку новичка — останавливаем (29.11.2026).
    const [links, chain] = await Promise.all([
      prisma.shortLink.updateMany({ where: { agentId: ctx.agentId, expiresAt: { gt: now } }, data: { expiresAt: now } }),
      prisma.newcomerOnboarding.updateMany({ where: { agentId: ctx.agentId, status: { not: "done" } }, data: { status: "stopped", stepAt: now } }),
    ]);
    return result("done", `кодов входа: ${codes.count}, ключей входа: ${passkeys.count}, коротких ссылок: ${links.count}${chain.count ? ", цепочка новичка остановлена" : ""}`, now);
  },
  async shabnam(ctx, now) {
    const [actions, challenges, offers] = await Promise.all([
      prisma.assistantAction.updateMany({
        where: { agentId: ctx.agentId, status: "PENDING" },
        data: { status: "CANCELLED", statusReason: "Учётка отключена" },
      }),
      prisma.assistantStepUpChallenge.updateMany({
        where: { agentId: ctx.agentId, status: "PENDING" },
        data: { status: "CANCELLED", closedAt: now },
      }),
      prisma.assistantTelegramLinkOffer.deleteMany({ where: { pendingAgentId: ctx.agentId } }),
    ]);
    return result("done", `карточек отменено: ${actions.count}, ожиданий кода: ${challenges.count}, привязок по номеру: ${offers.count}`, now);
  },
  async groups(ctx, now) {
    if (!ctx.removeFromGroups) {
      // Неиспользованные ссылки-приглашения гасим и при временном отключении: входить, пока отключён, незачем.
      const pendingInvites = ctx.agentExists ? await closePendingInvites({ agentId: ctx.agentId }, "revoked", now).catch(() => 0) : 0;
      return result("skipped", `временное отключение: из групп Telegram не убираю (только при увольнении или удалении)${pendingInvites ? `; ссылок-приглашений отозвано: ${pendingInvites}` : ""}`, now);
    }
    if (!ctx.telegramUserId) {
      return result("manual", "Telegram не был привязан к CRM — бот не знает, кто он в группах. Проверьте группы руками", now);
    }
    // Неиспользованные ссылки на одного (приглашение, цепочка новичка) — отозвать: по ним он вошёл бы обратно.
    const invites = ctx.agentExists ? await closePendingInvites({ agentId: ctx.agentId }, "revoked", now).catch(() => 0) : 0;
    // Снимок telegramUserId мог устареть (повтор через часы): этот Telegram теперь у ДЕЙСТВУЮЩЕГО сотрудника или
    // владельца — из групп его не убираем (ревью 29.11.2026), директору — ручной шаг.
    const holder = await prisma.agent.findFirst({
      where: { telegramUserId: ctx.telegramUserId, id: { not: ctx.agentId }, OR: [{ isActive: true }, { isOwner: true }] },
      select: { fullName: true },
    });
    if (holder) {
      return result("manual", `этот Telegram теперь привязан к действующей учётке «${holder.fullName}» — из групп не убираю; проверьте группы руками`, now);
    }
    const chats = await listKnownTelegramChats();
    if (chats.length === 0) return result("skipped", "бот не знает ни одной группы", now);
    const ok: string[] = [];
    const bad: string[] = [];
    for (const chat of chats) {
      // Перед каждой группой — не включили ли учётку обратно (фон идёт после ответа, ревью В2).
      if (ctx.agentExists && (await prisma.agent.findUnique({ where: { id: ctx.agentId }, select: { isActive: true } }))?.isActive) {
        return result("skipped", `учётку включили обратно — из групп больше не убираю${ok.length ? ` (уже: ${ok.join("; ")})` : ""}`, now);
      }
      try {
        const r = await removeMemberFromChat(chat.chatId, ctx.telegramUserId, ctx.permanentBan);
        ok.push(`${chat.label}: ${r === "removed" ? (ctx.permanentBan ? "убран навсегда" : "убран") : "его там нет"}`);
      } catch (err) {
        bad.push(`${chat.label} (${chat.chatId}): ${explainTelegramRefusal(err)}`);
      }
    }
    if (invites > 0) ok.push(`ссылок-приглашений отозвано: ${invites}`);
    if (bad.length > 0) return result("failed", [...bad, ...ok].join("; "), now);
    return result("done", ok.join("; "), now);
  },
  async telegram(ctx, now) {
    if (!ctx.agentExists) return result("skipped", "учётки уже нет", now);
    const linked = await prisma.agent.findUnique({ where: { id: ctx.agentId }, select: { telegramChatId: true } });
    // Меню команд сотрудника в его личке — снять (best-effort, фоном: сбой не мешает отвязке и не держит ответ).
    void clearStaffCommandMenu(linked?.telegramChatId).catch(() => undefined);
    const r = await prisma.agent.updateMany({
      where: { id: ctx.agentId, OR: [{ telegramChatId: { not: null } }, { telegramUserId: { not: null } }] },
      data: { telegramChatId: null, telegramUserId: null },
    });
    return result("done", r.count > 0 ? "Telegram отвязан, Шабнам ему больше не отвечает" : "Telegram не был привязан", now);
  },
  async phone(ctx, now) {
    if (ctx.agentExists) await syncAgentQueuePresence(ctx.agentId);
    if (ctx.sipExtension) {
      return result(
        "manual",
        `очередь входящих — на паузе. Внутренний номер ${ctx.sipExtension} и переадресация на его мобильный остаются на станции: снимите их в FreePBX (живую АТС CRM не правит)`,
        now
      );
    }
    return result("done", "внутреннего номера не было", now);
  },
  async academy(ctx, now) {
    // Академия Royal Home = вкладка «Уроки» в CRM (routes/lessons.ts, только по входу — гаснет шагом 1) и отдельный бот
    // @royalhomeacademy_bot со своей базой учеников (24.12.2026: это бот, не группа). Закрыть ученика в боте CRM пока не
    // умеет (у двери Академии для CRM есть только приглашение) — отдаём руками, но только если CRM его туда звала
    // (Agent.academyInvitedAt, lib/newcomerChain.ts). Позвали мимо CRM (командой в самом боте) — CRM этого не знает.
    const invited = ctx.agentExists
      ? (await prisma.agent.findUnique({ where: { id: ctx.agentId }, select: { academyInvitedAt: true } }))?.academyInvitedAt ?? null
      : null;
    if (!invited) return result("done", "Уроки в CRM закрыты вместе со входом; в бот «Академия» CRM его не приглашала", now);
    return result("manual", "Уроки в CRM закрыты вместе со входом. CRM приглашала его в бот «Академия»: заблокируйте его там сами (панель Академии, «Ученики»)", now);
  },
  async outside(_ctx, now) {
    return result(
      "manual",
      "CRM не видит: номер WhatsApp компании на его телефоне, роли в Meta Business, почта и Google, пароли общих кабинетов — проверьте руками",
      now
    );
  },
};

function parseSteps(raw: Prisma.JsonValue | null | undefined): StepsMap {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as unknown as StepsMap) : {};
}

function summarize(steps: StepsMap) {
  const failed = REVOCATION_STEPS.filter((s) => steps[s]?.status === "failed");
  const manual = REVOCATION_STEPS.filter((s) => steps[s]?.status === "manual");
  const pending = REVOCATION_STEPS.filter((s) => !steps[s]);
  return { failed, manual, complete: failed.length === 0 && pending.length === 0 };
}

/**
 * Погасить все доступы сотрудника. Никогда не бросает: каждый шаг сам по себе, сбой одного — отметка
 * `failed` и повтор по расписанию, остальные идут дальше.
 */
export async function revokeStaffAccess(agentId: string, opts: RevokeOptions = {}): Promise<RevocationReport> {
  const now = opts.now ?? new Date();
  const agent = await prisma.agent.findUnique({
    where: { id: agentId },
    select: { id: true, fullName: true, isOwner: true, isActive: true, telegramUserId: true, sipExtension: true },
  });
  if (agent?.isOwner) return { agentId, status: "skipped_owner", steps: {}, failed: [], manual: [] };
  // Учётка ВКЛЮЧЕНА — гасить нечего и нельзя (ревью 29.11.2026, В2): включили обратно, пока шёл фон или повтор.
  // Все двери сначала ставят isActive=false и только потом зовут гашение.
  if (agent?.isActive) {
    await prisma.staffAccessRevocation.updateMany({ where: { agentId, status: { not: "cancelled" } }, data: { status: "cancelled", nextRetryAt: null } });
    return { agentId, status: "skipped_active", steps: {}, failed: [], manual: [] };
  }

  const existing = await prisma.staffAccessRevocation.findUnique({ where: { agentId } });
  if (!agent && !existing) return { agentId, status: "not_found", steps: {}, failed: [], manual: [] };

  const restart = opts.restart === true || existing?.status === "cancelled";
  const prevSteps = restart ? {} : parseSteps(existing?.steps);
  const ctx: Ctx = {
    agentId,
    agentExists: !!agent,
    // Снимок не затирается пустым: после отвязки Telegram он нужен повтору групп.
    telegramUserId: agent?.telegramUserId ?? existing?.telegramUserId ?? null,
    sipExtension: agent?.sipExtension ?? existing?.sipExtension ?? null,
    permanentBan: opts.permanentBan ?? existing?.permanentBan ?? false,
    // Однажды решённое «убрать из групп» не снимается повтором; новый круг (restart) решает заново.
    removeFromGroups: opts.restart === true ? opts.removeFromGroups === true : opts.removeFromGroups === true || existing?.removeFromGroups === true,
  };
  // Снимок — ДО шагов: если процесс упадёт посреди, повтор знает, кого убирать из групп.
  await prisma.staffAccessRevocation.upsert({
    where: { agentId },
    create: {
      agentId,
      agentName: agent?.fullName ?? existing?.agentName ?? "Сотрудник",
      telegramUserId: ctx.telegramUserId,
      sipExtension: ctx.sipExtension,
      permanentBan: ctx.permanentBan,
      removeFromGroups: ctx.removeFromGroups,
      actorId: opts.actorId ?? null,
    },
    update: {
      telegramUserId: ctx.telegramUserId,
      sipExtension: ctx.sipExtension,
      permanentBan: ctx.permanentBan,
      removeFromGroups: ctx.removeFromGroups,
      ...(restart ? { status: "pending", steps: {}, attempts: 0, nextRetryAt: null, directorNotifiedAt: null } : {}),
      ...(opts.actorId ? { actorId: opts.actorId } : {}),
    },
  });

  const steps: StepsMap = { ...prevSteps };
  let deferred = false;
  for (const step of REVOCATION_STEPS) {
    const prev = steps[step];
    // Временное отключение пропустило группы, а теперь это увольнение — группы делаем.
    const upgrade = step === "groups" && ctx.removeFromGroups && prev?.status === "skipped";
    if (prev && prev.status !== "failed" && !upgrade) continue;
    if (opts.background && NETWORK_STEPS.has(step)) {
      delete steps[step];
      deferred = true;
      continue;
    }
    try {
      steps[step] = await RUNNERS[step](ctx, now);
    } catch (err) {
      steps[step] = result("failed", describeError(err), now);
    }
  }

  const { failed, manual, complete } = summarize(steps);
  const row = await prisma.staffAccessRevocation.update({
    where: { agentId },
    data: {
      steps: steps as unknown as Prisma.InputJsonValue,
      status: complete ? "done" : "partial",
      attempts: { increment: 1 },
      nextRetryAt: complete ? null : new Date(now.getTime() + RETRY_BASE_MS * Math.max(1, (existing?.attempts ?? 0) + 1)),
    },
  });
  logAgentAudit(opts.actorId ?? null, "STAFF_ACCESS_REVOKED", "Agent", agentId, {
    status: row.status,
    attempt: row.attempts,
    steps: Object.fromEntries(REVOCATION_STEPS.map((s) => [s, steps[s]?.status ?? "pending"])),
    failed: failed.map((s) => `${s}: ${steps[s]?.detail ?? ""}`.slice(0, 300)),
  } as Prisma.InputJsonValue);

  // Отложенные шаги ещё впереди — итог директору скажет фоновый прогон, когда будет полный.
  if (deferred) kickBackgroundRevocation(agentId);
  else await notifyDirectorIfNeeded(row.agentId, row.agentName, steps, failed, manual, row.attempts, row.directorNotifiedAt, row.actorId);
  return { agentId, status: complete ? "done" : "partial", steps, failed, manual };
}

/**
 * Фоновый прогон отложенных шагов (группы Telegram) сразу после ответа. Идемпотентно: делает только шаги без
 * отметки или с «failed». Процесс упал — запись осталась «partial» с nextRetryAt, её доделает крон повтора.
 */
function kickBackgroundRevocation(agentId: string): void {
  if (running.has(agentId)) return;
  running.add(agentId);
  setImmediate(() => {
    void revokeStaffAccess(agentId)
      .catch((err) => logSystemError("api", `Гашение доступов фоном (${agentId}): ${describeError(err)}`, { dedupKey: `staff-access-bg:${agentId}` }))
      .finally(() => running.delete(agentId));
  });
}

/** Текст итога для директора и карточки — одна функция, чтобы CRM и Шабнам говорили одно. */
export function describeRevocation(steps: StepsMap): string {
  return REVOCATION_STEPS.map((s) => {
    const r = steps[s];
    const mark = !r ? "…" : r.status === "done" ? "✅" : r.status === "failed" ? "❌" : r.status === "manual" ? "✋" : "—";
    return `${mark} ${STEP_LABELS[s]}${r ? `: ${r.detail}` : ""}`;
  }).join("\n");
}

/**
 * Директору — одно сообщение на увольнение, когда есть что сделать руками или что не вышло;
 * повторно — только если на последней попытке шаг так и не прошёл («сдались»).
 */
async function notifyDirectorIfNeeded(
  agentId: string,
  agentName: string,
  steps: StepsMap,
  failed: RevocationStep[],
  manual: RevocationStep[],
  attempts: number,
  notifiedAt: Date | null,
  actorId: string | null
): Promise<void> {
  const gaveUp = failed.length > 0 && attempts >= MAX_REVOCATION_ATTEMPTS;
  // «Вне CRM» — всегда ручной и показан в итоге карточки; сам по себе повода беспокоить нет.
  const needsHands = manual.some((s) => s !== "outside");
  if ((failed.length === 0 && !needsHands) || (notifiedAt && !gaveUp)) return;
  try {
    const recipients = await staffNoticeRecipients(actorId ?? "");
    if (recipients.length === 0) return;
    const lines = [...failed, ...manual].map((s) => `${failed.includes(s) ? "❌" : "✋"} ${STEP_LABELS[s]}: ${steps[s]?.detail ?? ""}`);
    await sendPushToAgents(recipients, {
      kind: "security",
      title: gaveUp ? `Увольнение ${agentName}: не всё погашено` : `Увольнение ${agentName}: что сделать руками`,
      body: [
        ...lines,
        failed.length > 0 && !gaveUp ? "Не вышедшее повторю сам по расписанию." : null,
        gaveUp ? "Повторы исчерпаны — нужно вмешаться." : null,
      ]
        .filter(Boolean)
        .join("\n")
        .slice(0, 1500),
      url: `/team/${agentId}`,
      tag: `staff-revocation-${agentId}`,
    });
    await prisma.staffAccessRevocation.update({ where: { agentId }, data: { directorNotifiedAt: new Date() } });
  } catch (err) {
    void logSystemError("api", `Сообщение директору об увольнении не ушло: ${describeError(err)}`, { dedupKey: "staff-revocation-notify" });
  }
}

/**
 * ПОВТОР НЕДОДЕЛАННОГО (крон). Учётку включили обратно — повтор прекращается (cancelled):
 * гасить доступ работающему человеку нельзя.
 */
export async function retryStaffAccessRevocations(now: Date = new Date()): Promise<{ retried: number; cancelled: number }> {
  const due = await prisma.staffAccessRevocation.findMany({
    where: { status: "partial", nextRetryAt: { lte: now }, attempts: { lt: MAX_REVOCATION_ATTEMPTS } },
    select: { agentId: true },
    take: 50,
  });
  let retried = 0;
  let cancelled = 0;
  for (const { agentId } of due) {
    const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { isActive: true } });
    if (agent?.isActive) {
      await prisma.staffAccessRevocation.update({ where: { agentId }, data: { status: "cancelled", nextRetryAt: null } });
      cancelled++;
      continue;
    }
    await revokeStaffAccess(agentId, { now });
    retried++;
  }
  return { retried, cancelled };
}

/** Учётку включили обратно: повтор гашения не должен отнимать доступ работающему человеку. */
export async function markStaffAccessRestored(agentId: string): Promise<void> {
  await prisma.staffAccessRevocation.updateMany({ where: { agentId, status: { in: ["pending", "partial", "done"] } }, data: { status: "cancelled", nextRetryAt: null } });
}

export async function readStaffAccessRevocation(agentId: string) {
  const row = await prisma.staffAccessRevocation.findUnique({ where: { agentId } });
  if (!row) return null;
  const steps = parseSteps(row.steps);
  return {
    status: row.status,
    permanentBan: row.permanentBan,
    attempts: row.attempts,
    nextRetryAt: row.nextRetryAt,
    updatedAt: row.updatedAt,
    steps: REVOCATION_STEPS.map((s) => ({ step: s, label: STEP_LABELS[s], ...(steps[s] ?? { status: "pending", detail: "", at: null }) })),
    text: describeRevocation(steps),
  };
}
