import { normalizeCompanyHolidays, normalizeDaysOff } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { calendarFor } from "./daysOffCalendar.js";
import { dushanbeDateString, dushanbeInputToDate } from "./dushanbeTime.js";
import { alignToRedialWindow, type RedialCalendar } from "./telephony/redialSchedule.js";

/**
 * ЛИСТ ЗАДАЧИ «ДОЗВОНИТЬСЯ» (24.12.2026): то, что нужно двери автозадач (lib/autoTasks.ts), без остального правила
 * (lib/mustReach.ts тянет timeline, телефонию и настройки; autoTasks.ts не должен тянуть их за собой — цикл импортов).
 *
 * ОДНА ЗАДАЧА НА КЛИЕНТА, А НЕ ПЯТЬ (владелец 24.12: «одна задача на клиента… заменить старые дубли, а не добавить
 * к ним»). Пока у клиента живая обязанность дозвониться, генераторы задач того же смысла («Перезвонить — клиент
 * не ответил», «клиент звонил сам», голосовая почта, консультант, «окно чата закрыто», «CRM перезвонит сама»)
 * не заводят свою запись, а пишут текст и срок в задачу «Дозвониться». Расписание и тексты остаются их (станция,
 * причины недозвона), задача у агента одна. Пока обязанность в виде предложения «закрыть» (3 рабочих дня без
 * ответа), напоминания прекращены: генератор её не переписывает, но новое обращение самого клиента (пропущенный звонок,
 * голосовая почта) возвращает её в работу (ревью 24.12, п.2).
 *
 * Чужие задачи не поглощаются (ревью 24.12, п.5): «перезвонить» консультанта поглощается, только если её адресат и есть
 * агент карточки, а не названный клиентом сотрудник или дежурный; проверка недозвонов — руководству; карточка, чей агент
 * уволен или заморожен, — тоже общая задача.
 * Рубильник выключен — не поглощается ничего (п.6).
 */
export const MUST_REACH_TASK_KIND = "must_reach";

// 25.12.2026 — у поглощённого звонка есть и автор, и адресат.
export function transferredTaskSubjectWhere(subjectAgentId: string) {
  return { subjectAgentId, OR: [{ agentId: null }, { autoTaskKind: MUST_REACH_TASK_KIND }] };
}

export function taskAssigneeWhere(agentId: string) {
  return { OR: [{ subjectAgentId: agentId }, { subjectAgentId: null, agentId }] };
}

/** Автозадача этого агента или ещё ничья: обещание перезвона система ставит без исполнителя, вторую рядом не заводим. */
export function ownOrUnassignedTaskWhere(agentId: string) {
  return { OR: [...taskAssigneeWhere(agentId).OR, { subjectAgentId: null, agentId: null }] };
}

/** Виды автозадач, которые задача «Дозвониться» поглощает (тот же смысл: связаться с клиентом). */
export const MUST_REACH_ABSORBED_KINDS: ReadonlySet<string> = new Set([
  "inbound_missed_callback",
  "voicemail_callback",
  "no_answer_retry",
  "no_answer_agent_followup",
  "no_answer_tail_retry",
  "chat_window_closed",
  // «Перезвонить» после разговора с консультантом — только когда её адресат и есть агент карточки (ревью PR 642):
  // консультант мог назвать другого сотрудника или отдать звонок дежурному, такая задача остаётся своей.
  "consultant_callback",
]);

/** Виды, которые поглощаются, только если генератор назвал адресата и это агент карточки. */
const ADDRESSED_KINDS: ReadonlySet<string> = new Set(["consultant_callback"]);

/** Обращение самого клиента: такие задачи возвращают предложение «закрыть» в работу (консультант — клиент звонил сам). */
const CLIENT_INBOUND_KINDS: ReadonlySet<string> = new Set(["inbound_missed_callback", "voicemail_callback", "consultant_callback"]);

type Db = Pick<TxClient, "$queryRaw" | "interaction" | "settings" | "client" | "mustReachDuty">;

/** Рубильник правила «Дозвониться» (Настройки, по умолчанию ВКЛ). */
export async function mustReachSwitchOn(db: Pick<TxClient, "settings"> = prisma): Promise<boolean> {
  const row = await db.settings.findUnique({ where: { id: "singleton" }, select: { mustReachEnabled: true } });
  return row?.mustReachEnabled ?? true;
}

export interface LiveMustReachTask {
  dutyId: string;
  interactionId: string;
  status: "open" | "proposed";
}

/** Живая обязанность клиента и её задача. `lock` — строка обязанности под FOR UPDATE (вызывающий в транзакции). */
export async function liveMustReachTask(db: Db, clientId: string, lock = false): Promise<LiveMustReachTask | null> {
  const rows = lock
    ? await db.$queryRaw<Array<{ id: string; interactionId: string | null; status: string }>>`
        SELECT "id","interactionId","status" FROM "MustReachDuty" WHERE "clientId" = ${clientId} AND "status" <> 'closed' FOR UPDATE`
    : await db.$queryRaw<Array<{ id: string; interactionId: string | null; status: string }>>`
        SELECT "id","interactionId","status" FROM "MustReachDuty" WHERE "clientId" = ${clientId} AND "status" <> 'closed'`;
  const row = rows[0];
  if (!row?.interactionId || (row.status !== "open" && row.status !== "proposed")) return null;
  return { dutyId: row.id, interactionId: row.interactionId, status: row.status };
}

/**
 * Генератор вида `kind` хочет завести или продлить задачу. Если её поглощает живая задача «Дозвониться» —
 * текст и срок уходят в неё (только пока обязанность открыта), вернётся её id. Иначе null: генератор работает как раньше.
 */
export async function absorbIntoMustReach(
  db: Db,
  clientId: string,
  kind: string,
  nextAction: string,
  nextActionDate: Date,
  /** Кому генератор адресует задачу (для `consultant_callback`): поглощается, только если это агент карточки. */
  addresseeAgentId?: string | null
): Promise<string | null> {
  if (!MUST_REACH_ABSORBED_KINDS.has(kind)) return null;
  const live = await liveMustReachTask(db, clientId, true);
  if (!live || !(await mustReachSwitchOn(db))) return null;
  // Агент карточки не работает (уволен, заморожен): задача генератора уходит как раньше — общей, руководству.
  const owner = await db.client.findUnique({ where: { id: clientId },
    select: { assignedAgentId: true, assignedAgent: { select: { isActive: true, frozenAt: true } } } });
  if (!owner?.assignedAgent?.isActive || owner.assignedAgent.frozenAt) return null;
  if (addresseeAgentId && addresseeAgentId !== owner.assignedAgentId) return null;
  if (ADDRESSED_KINDS.has(kind) && (!addresseeAgentId || addresseeAgentId !== owner.assignedAgentId)) return null;
  if (live.status === "proposed") {
    if (!CLIENT_INBOUND_KINDS.has(kind)) return live.interactionId; // напоминания прекращены
    await reopenProposedMustReach(db, live.dutyId, new Date());
  }
  await db.interaction.updateMany({
    where: { id: live.interactionId, completedAt: null, taskCancelledAt: null },
    data: { nextAction: mustReachTaskTextFrom(nextAction), nextActionDate },
  });
  return live.interactionId;
}

/** Начало каждой задачи «Дозвониться» — по нему агент узнаёт её в «Сегодня», а «CRM перезвонит сама…» остаётся как есть. */
export const MUST_REACH_TEXT_PREFIX = "Дозвониться";

/**
 * Текст генератора внутри задачи «Дозвониться». Обещание станции («CRM перезвонит сама в 14:30») оставляем дословно:
 * по этому началу его находят и снимают очередь автодозвона и уборка (outboundRedialQueue.ts, nextActionAutoClose.ts).
 */
export function mustReachTaskTextFrom(generatorText: string): string {
  const text = generatorText.trim();
  if (text.startsWith("CRM перезвонит сама") || text.startsWith(MUST_REACH_TEXT_PREFIX)) return text;
  return `${MUST_REACH_TEXT_PREFIX}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/**
 * Станция (автодозвон «CRM перезвонит сама») этому клиенту новую серию не ставит: 3 рабочих дня без ответа
 * (предложение «закрыть», lib/mustReach.ts) или клиент после обращения просил не звонить (дверь отказа
 * lib/robotCallPolicy.ts, поток O 24.12). Только для клиентов с живой задачей «Дозвониться» — остальных не касается.
 */
export const MUST_REACH_STATION_HELD_TEXT = `${MUST_REACH_TEXT_PREFIX}: CRM этому клиенту не звонит — позвоните сами или напишите ему`;

export async function mustReachStationHold(clientId: string): Promise<boolean> {
  const duty = await prisma.mustReachDuty.findFirst({ where: { clientId, status: { not: "closed" } }, select: { status: true } });
  if (!duty || !(await mustReachSwitchOn())) return false;
  if (duty.status === "proposed") return true;
  // Та же дверь, что у станции (robotCallPolicy.ts): просьба «не звоните» без нижней границы по времени (ревью 24.12, п.3).
  const { clientOptedOutOfCalls } = await import("./robotCallPolicy.js");
  return clientOptedOutOfCalls(clientId).catch(() => false);
}

/**
 * Для очереди пропущенных (lib/telephony/missedCallRedial.ts): у клиента открытая задача «Дозвониться», и её адресат
 * работает — агент занимается, станция ждёт. Предложение «закрыть» и задача уволенного агента станцию не держат.
 */
export async function mustReachTaskBusy(clientId: string): Promise<boolean> {
  const duty = await prisma.mustReachDuty.findFirst({ where: { clientId, status: "open" }, select: { interactionId: true } });
  if (!duty?.interactionId || !(await mustReachSwitchOn())) return false;
  const n = await prisma.interaction.count({
    where: { id: duty.interactionId, nextAction: { not: null }, completedAt: null, taskCancelledAt: null,
      subjectAgent: { isActive: true, frozenAt: null } },
  });
  return n > 0;
}

/**
 * Слияние карточек (lib/clientMerge.ts, в его транзакции): живая обязанность дубля переходит на основную карточку, если
 * у той нет своей; есть своя — обязанность дубля закрывается («карточки больше нет»), её задача тоже (иначе у основной
 * карточки было бы две задачи «Дозвониться»). История закрытых переходит вместе с карточкой (ревью 24.12, п.7).
 */
export async function moveMustReachOnMerge(tx: Pick<TxClient, "mustReachDuty" | "interaction">, duplicateId: string, primaryId: string, now: Date): Promise<void> {
  const [own, dup] = await Promise.all([
    tx.mustReachDuty.findFirst({ where: { clientId: primaryId, status: { not: "closed" } }, select: { id: true } }),
    tx.mustReachDuty.findFirst({ where: { clientId: duplicateId, status: { not: "closed" } }, select: { id: true, interactionId: true } }),
  ]);
  if (own && dup) {
    await tx.mustReachDuty.update({ where: { id: dup.id }, data: { status: "closed", closedAt: now, closeReason: "client_gone" } });
    if (dup.interactionId) {
      await tx.interaction.updateMany({ where: { id: dup.interactionId, completedAt: null }, data: { nextAction: null, nextActionDate: null, completedAt: now } });
    }
  }
  await tx.mustReachDuty.updateMany({ where: { clientId: duplicateId }, data: { clientId: primaryId } });
}

// ── Срок и настройки правила (общие для lib/mustReach.ts и двери автозадач; без телефонии и уведомлений) ──

export interface Hours { start: string; end: string }
export interface MustReachSettings {
  enabled: boolean;
  since: Date | null;
  hours: Hours;
  companyDaysOff: number[];
  companyHolidays: string[];
}

export async function loadMustReachSettings(db: Pick<TxClient, "settings"> = prisma): Promise<MustReachSettings> {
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

export function calendarOf(s: MustReachSettings, agent: { weeklyDaysOff?: readonly number[] | null } | null | undefined): RedialCalendar {
  return { ...calendarFor(s.companyDaysOff, agent), companyHolidays: s.companyHolidays };
}

/**
 * Когда задача встаёт и до какого момента надо дозвониться. Обращение в рабочее время — сразу, до конца этого
 * рабочего дня; вечером, ночью, в выходной или праздник — с начала ближайшего рабочего утра до его конца.
 */
export function mustReachWindow(at: Date, hours: Hours, cal: RedialCalendar = {}): { start: Date; deadline: Date } {
  const start = alignToRedialWindow(at, hours.start, hours.end, cal);
  return { start, deadline: dushanbeInputToDate(dushanbeDateString(start), hours.end) };
}

/**
 * Предложение «закрыть» снова в работе: клиент сам обратился (звонок, сообщение, голосовая почта). Новый срок — от
 * сейчас, пропущенных дней ноль, сигнал можно снова (ревью 24.12, п.2). Текст задачи пишет вызывающий. false — уже не предложение.
 */
export async function reopenProposedMustReach(db: Pick<TxClient, "mustReachDuty" | "settings"> & Partial<Pick<TxClient, "agent">>, dutyId: string, now: Date): Promise<{ start: Date } | null> {
  const duty = await db.mustReachDuty.findUnique({ where: { id: dutyId }, select: { agentId: true, status: true } });
  if (!duty || duty.status !== "proposed") return null;
  const settings = await loadMustReachSettings(db);
  const agent = duty.agentId ? await (db.agent ?? prisma.agent).findUnique({ where: { id: duty.agentId }, select: { weeklyDaysOff: true } }) : null;
  const window = mustReachWindow(now, settings.hours, calendarOf(settings, agent));
  const done = await db.mustReachDuty.updateMany({
    where: { id: dutyId, status: "proposed" },
    data: { status: "open", missedDays: 0, proposedAt: null, deadlineAt: window.deadline, signalledAt: null, lastCheckedAt: now },
  });
  return done.count > 0 ? { start: window.start } : null;
}

