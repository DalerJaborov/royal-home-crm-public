import {
  formatClientName,
  MUST_REACH_PROPOSE_AFTER_DAYS,
  normalizeCompanyHolidays,
  normalizeDaysOff,
  type MustReachCardView,
  type MustReachCloseReason,
  type MustReachStatsRow,
} from "@royal-home/shared";
import { Prisma } from "../generated/prisma/client.js";
import { prisma, type TxClient } from "../db.js";
import { COUNTED_SHOWING_WHERE } from "./tasks.js";
import { calendarFor } from "./daysOffCalendar.js";
import { dushanbeDateString, dushanbeInputToDate } from "./dushanbeTime.js";
import { alignToRedialWindow, type RedialCalendar } from "./telephony/redialSchedule.js";
import { closeOutboundRedialByAgent } from "./telephony/outboundRedialQueue.js";
import { fetchLastCallContactByClient } from "./botPauseWatch.js";
import { hasOptedOutOfContact } from "./robotCallPolicy.js";
import { findAgentsWithPermission } from "./recipients.js";
import { notifyFeedOnly } from "./notifications.js";
import { logTimeline } from "./timeline.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { HANDOVER_ASSIGN_REASON } from "./leadReason.js";
import { MUST_REACH_ABSORBED_KINDS, MUST_REACH_TASK_KIND, MUST_REACH_TEXT_PREFIX, mustReachTaskTextFrom } from "./mustReachTask.js";

/**
 * ДОЗВОН ДО НОВОГО КЛИЕНТА ОБЯЗАТЕЛЕН — ОДНА ДВЕРЬ (24.12.2026, поток P охоты на ошибки 22.12).
 *
 * ФАКТЫ (прод, 24.12): 17.12 одним UPDATE закрыты 40 задач «перезвонить», 18 клиентам после этого не звонил никто;
 * за 30 дней 216 первых недозвонов, у 55 ни одного нового набора; медиана первого звонка 0–1 мин — проваливается
 * второй. Владелец 24.12: «в тот же день, если это рабочий день… вечер — можно на следующий день, но обязательно
 * надо дозвониться»; «старые не нужны, это только для новых»; «не будет ли мешать людям?».
 *
 * Что делает (всё за рубильником `mustReachEnabled`, ВКЛ):
 *  - открывает ОДНУ задачу «Дозвониться» (Interaction, autoTaskKind = must_reach) на заявку, пришедшую после
 *    `mustReachSince`, и на старого клиента, который сам написал или позвонил после долгой тишины;
 *  - срок: в рабочее время — сегодня, вечером и в выходной — утро следующего рабочего дня (часы и выходные из
 *    Настроек, личные выходные агента);
 *  - задачи того же смысла не плодятся, а пишутся в неё (lib/mustReachTask.ts, дверь автозадач);
 *  - закрывают её только: разговор, ответ клиента сотруднику в переписке, показ, отказ (в т.ч. «не пишите мне»),
 *    Корзина или заявка на неё, конец работы по клиенту, отметка агента «поговорил с личного телефона». Недозвон
 *    её не закрывает, а переносит по причине (`planMustReachMiss`). Чужие уборщики задачу не гасят (триггер базы);
 *  - в конце рабочего дня: руководителю одна сводка «кому не дозвонились» (пусто — молчим), задача переезжает на
 *    утро; после 3 рабочих дней без ответа станция и напоминания останавливаются, задача становится предложением
 *    «закрыть» (решает человек, клиенту ничего не уходит).
 * Новых пушей агенту нет: задача видна в «Сегодня». Станция не набирает чаще прежнего (2 набора, решение 22.12).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Старый клиент «вернулся», если сотрудник не связывался с ним столько до его сообщения или звонка (ОЦЕНКА). */
export const MUST_REACH_RETURN_QUIET_MS = 7 * DAY_MS;
/** Задача закрыта меньше этого назад — новое сообщение клиента продолжает тот же разговор, новой не будет. */
export const MUST_REACH_REOPEN_COOLDOWN_MS = 7 * DAY_MS;
const OPEN_BATCH = 100;
const SETTLE_BATCH = 500;
/** Агент завёл клиента сам или получил «Передачей дел»: он уже говорил с человеком (то же, что у первого звонка). */
const NO_DUTY_ASSIGN_REASONS = ["self_created", HANDOVER_ASSIGN_REASON];

export type MustReachCause = "new_lead" | "returning";

interface Hours { start: string; end: string }
interface MustReachSettings {
  enabled: boolean;
  since: Date | null;
  hours: Hours;
  companyDaysOff: number[];
  companyHolidays: string[];
}

async function loadMustReachSettings(db: Pick<TxClient, "settings"> = prisma): Promise<MustReachSettings> {
  const row = await db.settings.findUnique({
    where: { id: "singleton" },
    select: { mustReachEnabled: true, mustReachSince: true, workHoursStart: true, workHoursEnd: true, companyDaysOff: true, companyHolidays: true },
  });
  return {
    enabled: row?.mustReachEnabled ?? true,
    since: row?.mustReachSince ?? null,
    hours: { start: row?.workHoursStart || "09:30", end: row?.workHoursEnd || "18:00" },
    companyDaysOff: normalizeDaysOff(row?.companyDaysOff),
    companyHolidays: normalizeCompanyHolidays(row?.companyHolidays),
  };
}

function calendarOf(s: MustReachSettings, agent: { weeklyDaysOff?: readonly number[] | null } | null | undefined): RedialCalendar {
  return { ...calendarFor(s.companyDaysOff, agent), companyHolidays: s.companyHolidays };
}

// ── Срок (чистые функции) ────────────────────────────────────────────────────────────────────────────

/**
 * Когда задача встаёт и до какого момента надо дозвониться. Обращение в рабочее время — сразу, до конца этого
 * рабочего дня; вечером, ночью, в выходной или праздник — с начала ближайшего рабочего утра до его конца.
 */
export function mustReachWindow(at: Date, hours: Hours, cal: RedialCalendar = {}): { start: Date; deadline: Date } {
  const start = alignToRedialWindow(at, hours.start, hours.end, cal);
  return { start, deadline: dushanbeInputToDate(dushanbeDateString(start), hours.end) };
}

/** Следующий рабочий день после срока, который прошёл. */
export function nextMustReachWindow(deadline: Date, hours: Hours, cal: RedialCalendar = {}): { start: Date; deadline: Date } {
  return mustReachWindow(new Date(deadline.getTime() + 60_000), hours, cal);
}

export type MustReachMissReason = "BUSY" | "NOANSWER" | "CHANUNAVAIL" | "CONGESTION";

/**
 * Недозвон не закрывает задачу, а переносит её по причине (владелец 24.12, схема п.3). Когда станция не звонит сама:
 *  - занято: через 5 минут, потом через 30;
 *  - не ответил: в другое время дня (через 3 часа или следующим рабочим утром);
 *  - выключен: через 2 часа, потом следующим утром;
 *  - сеть не пропустила или номер не набирается: сразу, написать в WhatsApp или позвонить с личного телефона.
 * `missesBefore` — сколько недозвонов уже было по этой задаче (без текущего).
 */
export function planMustReachMiss(input: {
  reason: MustReachMissReason;
  missesBefore: number;
  from: Date;
  hours: Hours;
  cal?: RedialCalendar;
}): { text: string; at: Date } {
  const align = (at: Date) => alignToRedialWindow(at, input.hours.start, input.hours.end, input.cal ?? {});
  const morning = () => nextMustReachWindow(dushanbeInputToDate(dushanbeDateString(input.from), input.hours.end), input.hours, input.cal).start;
  const min = (m: number) => new Date(input.from.getTime() + m * 60_000);
  switch (input.reason) {
    case "BUSY":
      return { text: `${MUST_REACH_TEXT_PREFIX}: было занято, перезвоните`, at: align(min(input.missesBefore === 0 ? 5 : 30)) };
    case "CHANUNAVAIL":
      return { text: `${MUST_REACH_TEXT_PREFIX}: телефон был выключен, перезвоните`, at: input.missesBefore === 0 ? align(min(120)) : morning() };
    case "CONGESTION":
      return {
        text: `${MUST_REACH_TEXT_PREFIX}: звонок не прошёл (сеть). Напишите клиенту в WhatsApp или позвоните с личного телефона`,
        at: input.from,
      };
    default: {
      const later = align(min(180));
      return { text: `${MUST_REACH_TEXT_PREFIX}: не ответил, позвоните в другое время дня`, at: input.missesBefore === 0 ? later : morning() };
    }
  }
}

// ── Открыть ──────────────────────────────────────────────────────────────────────────────────────────

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError ? err.code === "P2002" : (err as { code?: string } | null)?.code === "P2002";
}

function openText(cause: MustReachCause): string {
  return cause === "new_lead" ? `${MUST_REACH_TEXT_PREFIX} до клиента: новая заявка` : `${MUST_REACH_TEXT_PREFIX} до клиента: он снова обратился сам`;
}

/**
 * Открыть обязанность (идемпотентно: одна живая на клиента). Уже открытая задача того же смысла («перезвонить»,
 * «клиент звонил сам»…) не дублируется: она и становится задачей «Дозвониться», остальные такие закрываются.
 * null — уже есть живая или открывать нечего.
 */
export async function openMustReachDuty(input: { clientId: string; cause: MustReachCause; triggerAt: Date; now?: Date }): Promise<string | null> {
  const now = input.now ?? new Date();
  const settings = await loadMustReachSettings();
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Client" WHERE id = ${input.clientId} FOR UPDATE`;
      const client = await tx.client.findUnique({
        where: { id: input.clientId },
        select: { id: true, deletedAt: true, assignedAgentId: true, assignmentCompletedAt: true, assignmentRefusedAt: true,
          assignedAgent: { select: { weeklyDaysOff: true } } },
      });
      if (!client || client.deletedAt || !client.assignedAgentId || client.assignmentCompletedAt || client.assignmentRefusedAt) return null;
      const live = await tx.mustReachDuty.findFirst({ where: { clientId: client.id, status: { not: "closed" } }, select: { id: true } });
      if (live) return null;
      const window = mustReachWindow(input.triggerAt.getTime() > now.getTime() ? input.triggerAt : now, settings.hours, calendarOf(settings, client.assignedAgent));

      const similar = await tx.interaction.findMany({
        where: { clientId: client.id, autoTaskKind: { in: [...MUST_REACH_ABSORBED_KINDS] }, nextAction: { not: null }, completedAt: null, taskCancelledAt: null },
        orderBy: { createdAt: "desc" },
        select: { id: true, autoTaskKind: true, nextAction: true, nextActionDate: true },
      });
      // Обещание станции живёт в «перезвонить по недозвону»: его и берём, чтобы очередь автодозвона его видела.
      const adopt = similar.find((t) => t.autoTaskKind === "no_answer_retry") ?? similar[0];
      let interactionId: string;
      if (adopt) {
        const due = adopt.nextActionDate && adopt.nextActionDate.getTime() < window.start.getTime() ? adopt.nextActionDate : window.start;
        await tx.interaction.update({
          where: { id: adopt.id },
          data: { autoTaskKind: MUST_REACH_TASK_KIND, nextAction: mustReachTaskTextFrom(adopt.nextAction ?? openText(input.cause)), nextActionDate: due,
            subjectAgentId: client.assignedAgentId },
        });
        const rest = similar.filter((t) => t.id !== adopt.id).map((t) => t.id);
        if (rest.length) {
          await tx.interaction.updateMany({ where: { id: { in: rest }, completedAt: null }, data: { nextAction: null, nextActionDate: null, completedAt: now } });
        }
        interactionId = adopt.id;
      } else {
        const row = await logTimeline({
          clientId: client.id,
          actor: { kind: "system", source: "must-reach", subjectAgentId: client.assignedAgentId },
          type: "SYSTEM",
          notes: openText(input.cause),
          nextAction: openText(input.cause),
          nextActionDate: window.start,
          autoTaskKind: MUST_REACH_TASK_KIND,
          tx,
        });
        interactionId = row.id;
      }
      const duty = await tx.mustReachDuty.create({
        data: { clientId: client.id, cause: input.cause, triggerAt: input.triggerAt, interactionId, agentId: client.assignedAgentId, deadlineAt: window.deadline },
        select: { id: true },
      });
      return duty.id;
    });
  } catch (err) {
    if (isUniqueViolation(err)) return null; // параллельное открытие успело раньше
    throw err;
  }
}

// ── Закрыть ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Закрыть живую обязанность клиента с причиной (единственный путь закрыть задачу «Дозвониться»). Идемпотентно:
 * второй вызов (гонка двух событий) ничего не делает и вернёт false. Автодозвон клиента останавливается.
 */
export async function closeMustReachDuty(
  clientId: string,
  reason: MustReachCloseReason,
  opts: { actorId?: string | null; now?: Date } = {}
): Promise<boolean> {
  const now = opts.now ?? new Date();
  const closed = await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<Array<{ id: string; interactionId: string | null }>>`
      SELECT "id","interactionId" FROM "MustReachDuty" WHERE "clientId" = ${clientId} AND "status" <> 'closed' FOR UPDATE`;
    if (!row) return null;
    await tx.mustReachDuty.update({
      where: { id: row.id },
      data: { status: "closed", closedAt: now, closeReason: reason, closedById: opts.actorId ?? null },
    });
    if (row.interactionId) {
      await tx.interaction.updateMany({
        where: { id: row.interactionId, completedAt: null },
        data: { nextAction: null, nextActionDate: null, completedAt: now },
      });
    }
    return row.id;
  });
  if (!closed) return false;
  await afterMustReachClosed(clientId, reason, now);
  return true;
}

/** После закрытия: разговор серия автодозвона видит сама; остальные причины — «больше не звоните». */
export async function afterMustReachClosed(clientId: string, reason: MustReachCloseReason, now: Date): Promise<void> {
  if (reason === "talked") return;
  await closeOutboundRedialByAgent(clientId, `must_reach_${reason}`, now).catch((err) =>
    logSystemError("telephony", `Дозвон до клиента: автодозвон не остановлен: ${describeError(err)}`, { dedupKey: "must-reach-redial-stop" }));
}

/**
 * «Отметить выполненной» у задачи «Дозвониться» (lib/taskCompletion.ts): закрыть строку обязанности причиной
 * «поговорил с личного телефона» в той же транзакции, саму задачу закрывает вызывающий. false — закрывать нечего.
 */
export async function markMustReachClosedByTask(db: Pick<TxClient, "mustReachDuty">, interactionId: string, actorId: string | null, now: Date): Promise<boolean> {
  const done = await db.mustReachDuty.updateMany({
    where: { interactionId, status: { not: "closed" } },
    data: { status: "closed", closedAt: now, closeReason: "personal_phone", closedById: actorId },
  });
  return done.count > 0;
}

/** Задачу закрыть не удалось (её уже закрыл или изменил другой запрос) — строка обязанности снова открыта. */
export async function reopenMustReachDuty(db: Pick<TxClient, "mustReachDuty">, interactionId: string, closedAt: Date): Promise<void> {
  await db.mustReachDuty.updateMany({
    where: { interactionId, status: "closed", closeReason: "personal_phone", closedAt },
    data: { status: "open", closedAt: null, closeReason: null, closedById: null },
  });
}

// ── Недозвон ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Что написать в задачу после недозвона, если у клиента открыта задача «Дозвониться», а станция сама не звонит.
 * Вызывает lib/noAnswerStreak.ts::planNoAnswerStep — единственное место, где решается «что дальше после недозвона».
 * Ничего не пишет (план может быть пересчитан). null — обязанности нет: всё как раньше.
 */
export async function mustReachMissStep(clientId: string, dialStatus: string | null | undefined, now: Date): Promise<{ text: string; at: Date } | null> {
  const duty = await prisma.mustReachDuty.findFirst({
    where: { clientId, status: "open" },
    select: { triggerAt: true, agentId: true },
  });
  if (!duty) return null;
  const [settings, agent, missesBefore] = await Promise.all([
    loadMustReachSettings(),
    duty.agentId ? prisma.agent.findUnique({ where: { id: duty.agentId }, select: { weeklyDaysOff: true } }) : null,
    prisma.interaction.count({ where: { clientId, type: "CALL", outcome: "NO_ANSWER", createdAt: { gte: duty.triggerAt } } }),
  ]);
  const reason: MustReachMissReason = dialStatus === "BUSY" || dialStatus === "CHANUNAVAIL" || dialStatus === "CONGESTION" ? dialStatus : "NOANSWER";
  return planMustReachMiss({ reason, missesBefore, from: now, hours: settings.hours, cal: calendarOf(settings, agent) });
}

/** Открыта ли у клиента задача «Дозвониться», срок которой уже прошёл (для бота: обещание не исполнено). */
export async function mustReachPromiseOverdue(clientId: string, now: Date = new Date()): Promise<boolean> {
  const duty = await prisma.mustReachDuty.findFirst({
    where: { clientId, status: { not: "closed" } },
    select: { status: true, deadlineAt: true, missedDays: true },
  });
  return !!duty && (duty.status === "proposed" || duty.missedDays > 0 || duty.deadlineAt.getTime() <= now.getTime());
}

// ── Тик ──────────────────────────────────────────────────────────────────────────────────────────────

export interface MustReachTickResult { opened: number; closed: number; rolled: number; proposed: number; summary: boolean }

/** Раз в 5 минут: рубильник, открыть новые, закрыть по факту, в конце дня — сводка и перенос. Повторный запуск безопасен. */
export async function runMustReachTick(now: Date = new Date()): Promise<MustReachTickResult> {
  const result: MustReachTickResult = { opened: 0, closed: 0, rolled: 0, proposed: 0, summary: false };
  let settings = await loadMustReachSettings();
  settings = await syncSwitchMoment(settings, now);
  result.closed = await settleLiveDuties(now);
  if (!settings.enabled || !settings.since) return result;
  result.opened = await openDueDuties(settings.since, now);
  const eod = await rollOverdueDuties(settings, now);
  result.rolled = eod.rolled;
  result.proposed = eod.proposed;
  result.summary = eod.summary;
  return result;
}

/** Включили — «с этой минуты»; выключили — дата снимается (включат снова — снова «с этой минуты», без хвоста). */
async function syncSwitchMoment(s: MustReachSettings, now: Date): Promise<MustReachSettings> {
  if (s.enabled && !s.since) {
    await prisma.settings.updateMany({ where: { id: "singleton", mustReachEnabled: true, mustReachSince: null }, data: { mustReachSince: now } });
    return { ...s, since: now };
  }
  if (!s.enabled && s.since) {
    await prisma.settings.updateMany({ where: { id: "singleton", mustReachEnabled: false }, data: { mustReachSince: null } });
    return { ...s, since: null };
  }
  return s;
}

async function openDueDuties(since: Date, now: Date): Promise<number> {
  // Новые заявки после включения. Старые карточки сюда не попадают никогда: createdAt раньше `since`.
  const fresh = await prisma.$queryRaw<Array<{ id: string; createdAt: Date }>>`
    SELECT c."id", c."createdAt" FROM "Client" c
    WHERE c."createdAt" >= ${since} AND c."deletedAt" IS NULL AND c."assignedAgentId" IS NOT NULL AND c."isTraining" = false
      AND c."assignmentRefusedAt" IS NULL AND c."assignmentCompletedAt" IS NULL
      AND (c."assignReason" IS NULL OR c."assignReason" <> ALL(${NO_DUTY_ASSIGN_REASONS}::text[]))
      AND NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."clientId" = c."id")
    ORDER BY c."createdAt" ASC LIMIT ${OPEN_BATCH}`;
  // Старый клиент сам написал или позвонил после долгой тишины — новое обращение (решение владельца 24.12).
  const returning = await prisma.$queryRaw<Array<{ id: string; eventAt: Date }>>`
    SELECT x."id", x."eventAt" FROM (
      SELECT c."id", c."lastContactAt",
        GREATEST(c."lastClientMessageAt", c."returnedAt",
          (SELECT max(ic."startedAt") FROM "IncomingCall" ic WHERE ic."clientId" = c."id" AND ic."startedAt" >= ${since})) AS "eventAt"
      FROM "Client" c
      WHERE c."deletedAt" IS NULL AND c."assignedAgentId" IS NOT NULL AND c."isTraining" = false
        AND c."assignmentRefusedAt" IS NULL AND c."assignmentCompletedAt" IS NULL
        AND (c."lastClientMessageAt" >= ${since} OR c."returnedAt" >= ${since}
          OR EXISTS (SELECT 1 FROM "IncomingCall" ic WHERE ic."clientId" = c."id" AND ic."startedAt" >= ${since}))
    ) x
    WHERE x."eventAt" >= ${since}
      AND x."lastContactAt" < x."eventAt" - ${MUST_REACH_RETURN_QUIET_MS / 1000} * interval '1 second'
      AND NOT EXISTS (SELECT 1 FROM "MustReachDuty" d WHERE d."clientId" = x."id"
        AND (d."status" <> 'closed' OR d."closedAt" > x."eventAt" - ${MUST_REACH_REOPEN_COOLDOWN_MS / 1000} * interval '1 second'))
    ORDER BY x."eventAt" ASC LIMIT ${OPEN_BATCH}`;
  let opened = 0;
  for (const c of fresh) if (await openMustReachDuty({ clientId: c.id, cause: "new_lead", triggerAt: c.createdAt, now }).catch(logOpenError)) opened++;
  for (const c of returning) if (await openMustReachDuty({ clientId: c.id, cause: "returning", triggerAt: c.eventAt, now }).catch(logOpenError)) opened++;
  return opened;
}

function logOpenError(err: unknown): null {
  void logSystemError("api", `Дозвон до клиента: задача не открыта: ${describeError(err)}`, { dedupKey: "must-reach-open" });
  return null;
}

/**
 * Закрыть по факту: разговор, ответ в переписке, показ, отказ, Корзина, конец работы. Сеть безопасности для всех
 * путей (звонок, чат, бот, руками) — одна выборка на пачку живых обязанностей, без правок в каждом канале.
 */
async function settleLiveDuties(now: Date): Promise<number> {
  const duties = await prisma.mustReachDuty.findMany({
    where: { status: { not: "closed" } },
    select: { id: true, clientId: true, triggerAt: true, agentId: true, interactionId: true },
    orderBy: { createdAt: "asc" },
    take: SETTLE_BATCH,
  });
  if (duties.length === 0) return 0;
  const ids = [...new Set(duties.map((d) => d.clientId))];
  const [clients, talked, inbound, showings, chats, deleteRequests] = await Promise.all([
    prisma.client.findMany({
      where: { id: { in: ids } },
      select: { id: true, deletedAt: true, assignedAgentId: true, assignmentRefusedAt: true, assignmentCompletedAt: true, lostAt: true },
    }),
    fetchLastCallContactByClient(ids),
    prisma.incomingCall.groupBy({
      by: ["clientId"],
      where: { clientId: { in: ids }, answered: true, answeredByConsultant: false, talkSeconds: { gt: 0 } },
      _max: { startedAt: true },
    }),
    prisma.interaction.groupBy({
      by: ["clientId"],
      where: { clientId: { in: ids }, type: "SHOWING", ...COUNTED_SHOWING_WHERE },
      _max: { createdAt: true },
    }),
    prisma.botConversation.findMany({ where: { clientId: { in: ids } }, select: { clientId: true, messages: true } }),
    prisma.clientDeleteRequest.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, status: { in: ["PENDING", "APPROVED"] } }, _max: { createdAt: true } }),
  ]);
  const byClient = new Map(clients.map((c) => [c.id, c]));
  const inboundAt = new Map(inbound.map((r) => [r.clientId as string, r._max.startedAt]));
  const showingAt = new Map(showings.map((r) => [r.clientId, r._max.createdAt]));
  const deleteAt = new Map(deleteRequests.map((r) => [r.clientId, r._max.createdAt]));
  const chatsBy = new Map<string, unknown[]>();
  for (const c of chats) if (c.clientId) chatsBy.set(c.clientId, [...(chatsBy.get(c.clientId) ?? []), c.messages]);

  let closed = 0;
  for (const duty of duties) {
    const client = byClient.get(duty.clientId);
    const after = (at: Date | null | undefined) => !!at && at.getTime() >= duty.triggerAt.getTime();
    let reason: MustReachCloseReason | null = null;
    if (!client) reason = "client_gone";
    else if (client.deletedAt || after(deleteAt.get(client.id))) reason = "trash";
    else if (client.assignmentCompletedAt) reason = "work_done";
    else if (client.assignmentRefusedAt || after(client.lostAt)) reason = "refused";
    else if (after(talked.get(client.id)) || after(inboundAt.get(client.id))) reason = "talked";
    else if (after(showingAt.get(client.id))) reason = "showing";
    else if ((chatsBy.get(client.id) ?? []).some((messages) => clientAnsweredStaff(messages, duty.triggerAt))) reason = "chat_reply";
    else if (await clientRefusedContact(client.id, duty.triggerAt)) reason = "refused";
    if (reason) {
      if (await closeMustReachDuty(duty.clientId, reason, { now }).catch((err) => {
        void logSystemError("api", `Дозвон до клиента: задача не закрыта: ${describeError(err)}`, { dedupKey: "must-reach-close" });
        return false;
      })) closed++;
      continue;
    }
    // «Не звоните» (без «не пишите»): задача не закрывается, а становится «напишите клиенту» — станция ему не звонит
    // (дверь отказа, lib/robotCallPolicy.ts), агент переписывается (решение 24.12, поток O).
    if (client && duty.interactionId && (await clientAskedNoCalls(client.id, duty.triggerAt))) {
      await prisma.interaction.updateMany({
        where: { id: duty.interactionId, completedAt: null, NOT: { nextAction: MUST_REACH_NO_CALL_TEXT } },
        data: { nextAction: MUST_REACH_NO_CALL_TEXT },
      });
    }
    // Карточку передали другому агенту — задача уходит вместе с ней (сама передача — существующим путём).
    if (client && client.assignedAgentId && client.assignedAgentId !== duty.agentId) {
      await prisma.mustReachDuty.update({ where: { id: duty.id }, data: { agentId: client.assignedAgentId } });
      if (duty.interactionId) await prisma.interaction.updateMany({ where: { id: duty.interactionId }, data: { subjectAgentId: client.assignedAgentId } });
    }
  }
  return closed;
}

/**
 * ОТКАЗ КЛИЕНТА — ОДНА ТОЧКА ДЛЯ ЭТОГО ПРАВИЛА. «Не пишите мне» (BotConversation.optedOutAt после обращения)
 * закрывает задачу причиной «отказался». Источник отметки — дверь отказа (lib/customerOptOut.ts, поток O): сюда
 * приходит только её ответ, своих фраз здесь нет.
 */
async function clientRefusedContact(clientId: string, since: Date): Promise<boolean> {
  return hasOptedOutOfContact({ clientId }, since).catch(() => false);
}

/** Клиент просил не звонить (в переписке после обращения): «не пишите» уже обработано выше как отказ. */
async function clientAskedNoCalls(clientId: string, since: Date): Promise<boolean> {
  return hasOptedOutOfContact({ clientId }, since, true).catch(() => false);
}

export const MUST_REACH_NO_CALL_TEXT = `${MUST_REACH_TEXT_PREFIX}: клиент просит не звонить — напишите ему в переписке`;

/** В переписке сотрудник написал клиенту после обращения, и клиент ему ответил. Чистая. */
export function clientAnsweredStaff(messages: unknown, since: Date): boolean {
  if (!Array.isArray(messages)) return false;
  let staffAt: number | null = null;
  for (const raw of messages) {
    const m = raw as { role?: unknown; at?: unknown; by?: { kind?: unknown } | null } | null;
    if (!m || typeof m.at !== "string") continue;
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || at < since.getTime()) continue;
    const kind = m.by && typeof m.by === "object" ? m.by.kind : undefined;
    if (m.role === "assistant" && (kind === "agent" || kind === "manual")) staffAt ??= at;
    else if (m.role === "user" && staffAt !== null && at > staffAt) return true;
  }
  return false;
}

/**
 * Конец рабочего дня: обязанности, чей срок прошёл, — одной сводкой руководителю и на следующее рабочее утро;
 * после 3 рабочих дней без разговора — предложение «закрыть», станция и напоминания останавливаются.
 * Каждая обязанность переносится один раз за срок (условие на старый срок): второй тик и второй процесс ничего не удвоят.
 */
async function rollOverdueDuties(settings: MustReachSettings, now: Date): Promise<{ rolled: number; proposed: number; summary: boolean }> {
  const due = await prisma.mustReachDuty.findMany({
    where: { status: "open", deadlineAt: { lte: now } },
    select: { id: true, clientId: true, agentId: true, deadlineAt: true, missedDays: true, interactionId: true },
    orderBy: { deadlineAt: "asc" },
    take: SETTLE_BATCH,
  });
  if (due.length === 0) return { rolled: 0, proposed: 0, summary: false };
  const agentIds = [...new Set(due.map((d) => d.agentId).filter((id): id is string => !!id))];
  const agents = new Map((await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, fullName: true, weeklyDaysOff: true } })).map((a) => [a.id, a]));
  const missed: Array<{ agentId: string | null; clientId: string; deadlineAt: Date }> = [];
  let rolled = 0;
  let proposed = 0;
  for (const d of due) {
    const days = d.missedDays + 1;
    if (days >= MUST_REACH_PROPOSE_AFTER_DAYS) {
      const done = await prisma.mustReachDuty.updateMany({
        where: { id: d.id, status: "open", deadlineAt: d.deadlineAt },
        data: { status: "proposed", missedDays: days, proposedAt: now, lastRolledAt: now },
      });
      if (done.count === 0) continue;
      // Станция больше не звонит. Сначала остановить серию: она снимает обещание «CRM перезвонит сама».
      await closeOutboundRedialByAgent(d.clientId, "must_reach_proposed", now).catch(() => false);
      if (d.interactionId) {
        await prisma.interaction.updateMany({
          where: { id: d.interactionId, completedAt: null },
          data: { nextAction: `${MUST_REACH_TEXT_PREFIX} не вышло за ${MUST_REACH_PROPOSE_AFTER_DAYS} рабочих дня: закройте карточку (в Корзину) или отметьте разговор`, nextActionDate: now },
        });
      }
      // Клиенту здесь ничего не отправляем: текст последнего сообщения ещё не согласован с владельцем (24.12.2026).
      proposed++;
      missed.push({ agentId: d.agentId, clientId: d.clientId, deadlineAt: d.deadlineAt });
      continue;
    }
    const next = nextMustReachWindow(d.deadlineAt, settings.hours, calendarOf(settings, d.agentId ? agents.get(d.agentId) : null));
    const done = await prisma.mustReachDuty.updateMany({
      where: { id: d.id, status: "open", deadlineAt: d.deadlineAt },
      data: { deadlineAt: next.deadline, missedDays: days, lastRolledAt: now },
    });
    if (done.count === 0) continue;
    // Задача переезжает на утро, чтобы быть в «Сегодня»; более позднее время (обещание станции) не трогаем.
    if (d.interactionId) {
      await prisma.interaction.updateMany({
        where: { id: d.interactionId, completedAt: null, OR: [{ nextActionDate: null }, { nextActionDate: { lt: next.start } }] },
        data: { nextActionDate: next.start },
      });
    }
    rolled++;
    missed.push({ agentId: d.agentId, clientId: d.clientId, deadlineAt: d.deadlineAt });
  }
  const summary = missed.length > 0 ? await sendEndOfDaySummary(missed, agents, now) : false;
  return { rolled, proposed, summary };
}

/** Одна сводка в день в колокольчик руководства (без пуша, как «Показ не отмечен»). Пусто — не отправляем. */
async function sendEndOfDaySummary(
  missed: Array<{ agentId: string | null; clientId: string; deadlineAt: Date }>,
  agents: Map<string, { fullName: string }>,
  now: Date
): Promise<boolean> {
  // Ключ — день СРОКА, а не день отправки: после простоя сервера вчерашний хвост, разобранный утром, не съест
  // сегодняшнюю вечернюю сводку.
  const day = dushanbeDateString(new Date(Math.max(...missed.map((m) => m.deadlineAt.getTime()))));
  try {
    await prisma.processedMessage.create({ data: { channel: "must-reach-eod", messageId: day, completedAt: now } });
  } catch (err) {
    if (isUniqueViolation(err)) return false; // сводка за этот день уже ушла
    throw err;
  }
  const clients = new Map((await prisma.client.findMany({ where: { id: { in: missed.map((m) => m.clientId) } }, select: { id: true, fullName: true, kind: true, shortId: true } })).map((c) => [c.id, c]));
  const groups = new Map<string, string[]>();
  for (const m of missed) {
    const name = (m.agentId && agents.get(m.agentId)?.fullName) || "Без агента";
    const c = clients.get(m.clientId);
    if (c) groups.set(name, [...(groups.get(name) ?? []), formatClientName(c)]);
  }
  const body = [...groups.entries()].map(([agent, list]) => `${agent} (${list.length}): ${list.join(", ")}`).join("\n");
  const recipients = await findAgentsWithPermission("clients.assign");
  await notifyFeedOnly(recipients, {
    kind: "oversight",
    title: `Не дозвонились сегодня: ${missed.length}`,
    body,
    url: "/oversight",
    tag: `must-reach-eod-${day}`,
  });
  return true;
}

// ── Чтение: карточка и счётчик первой недели ─────────────────────────────────────────────────────────

export async function mustReachCardView(clientId: string): Promise<MustReachCardView | null> {
  const duty = await prisma.mustReachDuty.findFirst({
    where: { clientId, status: { not: "closed" } },
    select: { status: true, cause: true, deadlineAt: true, missedDays: true },
  });
  if (!duty) return null;
  return {
    status: duty.status as MustReachCardView["status"],
    cause: duty.cause as MustReachCardView["cause"],
    deadlineAt: duty.deadlineAt.toISOString(),
    missedDays: duty.missedDays,
    suggestedTrashReason: duty.status === "proposed" ? "NO_CONTACT_EVER" : null,
  };
}

/** Сколько задач «Дозвониться» на агента в день и чем закрыты — контроль первой недели (без нового экрана). */
export async function mustReachStats(days: number, now: Date = new Date()): Promise<MustReachStatsRow[]> {
  const from = new Date(now.getTime() - Math.max(1, Math.min(31, days)) * DAY_MS);
  const rows = await prisma.mustReachDuty.findMany({
    where: { createdAt: { gte: from } },
    select: { createdAt: true, agentId: true, status: true, closeReason: true },
    take: 20_000,
  });
  const agentIds = [...new Set(rows.map((r) => r.agentId).filter((id): id is string => !!id))];
  const names = new Map((await prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, fullName: true } })).map((a) => [a.id, a.fullName]));
  const out = new Map<string, MustReachStatsRow>();
  for (const r of rows) {
    const day = dushanbeDateString(r.createdAt);
    const key = `${day}|${r.agentId ?? ""}`;
    const row = out.get(key) ?? { day, agentId: r.agentId, agentName: r.agentId ? names.get(r.agentId) ?? null : null, opened: 0, stillOpen: 0, proposed: 0, closed: {} };
    row.opened++;
    if (r.status === "open") row.stillOpen++;
    else if (r.status === "proposed") row.proposed++;
    else if (r.closeReason) {
      const reason = r.closeReason as MustReachCloseReason;
      row.closed[reason] = (row.closed[reason] ?? 0) + 1;
    }
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => (a.day === b.day ? (a.agentName ?? "").localeCompare(b.agentName ?? "") : a.day < b.day ? 1 : -1));
}
