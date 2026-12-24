import { prisma, type TxClient } from "../db.js";

/**
 * ЛИСТ ЗАДАЧИ «ДОЗВОНИТЬСЯ» (24.12.2026): то, что нужно двери автозадач (lib/autoTasks.ts), без остального правила
 * (lib/mustReach.ts тянет timeline, телефонию и настройки; autoTasks.ts не должен тянуть их за собой — цикл импортов).
 *
 * ОДНА ЗАДАЧА НА КЛИЕНТА, А НЕ ПЯТЬ (владелец 24.12: «одна задача на клиента… заменить старые дубли, а не добавить
 * к ним»). Пока у клиента живая обязанность дозвониться, генераторы задач того же смысла («Перезвонить — клиент
 * не ответил», «клиент звонил сам», голосовая почта, консультант, «окно чата закрыто», «CRM перезвонит сама»)
 * не заводят свою запись, а пишут текст и срок в задачу «Дозвониться». Расписание и тексты остаются их (станция,
 * причины недозвона), задача у агента одна. Пока обязанность в виде предложения «закрыть» (3 рабочих дня без
 * ответа), напоминания прекращены: генератор её не переписывает.
 */
export const MUST_REACH_TASK_KIND = "must_reach";

/** Виды автозадач, которые задача «Дозвониться» поглощает (тот же смысл: связаться с клиентом). */
export const MUST_REACH_ABSORBED_KINDS: ReadonlySet<string> = new Set([
  "inbound_missed_callback",
  "voicemail_callback",
  "consultant_callback",
  "no_answer_retry",
  "no_answer_supervisor_check",
  "no_answer_agent_followup",
  "no_answer_tail_retry",
  "chat_window_closed",
]);

type Db = Pick<TxClient, "$queryRaw" | "interaction">;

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
  nextActionDate: Date
): Promise<string | null> {
  if (!MUST_REACH_ABSORBED_KINDS.has(kind)) return null;
  const live = await liveMustReachTask(db, clientId, true);
  if (!live) return null;
  if (live.status === "open") {
    await db.interaction.updateMany({
      where: { id: live.interactionId, completedAt: null, taskCancelledAt: null },
      data: { nextAction: mustReachTaskTextFrom(nextAction), nextActionDate },
    });
  }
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
  const duty = await prisma.mustReachDuty.findFirst({ where: { clientId, status: { not: "closed" } }, select: { status: true, triggerAt: true } });
  if (!duty) return false;
  if (duty.status === "proposed") return true;
  const { hasOptedOutOfContact } = await import("./robotCallPolicy.js");
  return hasOptedOutOfContact({ clientId }, duty.triggerAt, true).catch(() => false);
}
