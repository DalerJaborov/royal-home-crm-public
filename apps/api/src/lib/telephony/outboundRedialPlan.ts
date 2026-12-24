import { isForeignPhone, phoneDigitProblem, REDIAL_MAX_DIALS, stationDialRefusal } from "@royal-home/shared";
import { dushanbeDateString, dushanbeNextOccurrence, dushanbeStartOfToday, dushanbeTimeString } from "../dushanbeTime.js";
import { alignToRedialWindow, type RedialCalendar } from "./redialSchedule.js";

/**
 * РАСПИСАНИЕ АВТОДОЗВОНА АГЕНТА (17.12.2026). Чистые функции без базы: когда звонить клиенту, которому агент
 * не дозвонился, в каком порядке набирать и что сказать агенту в задаче. Очередь и тик — outboundRedial.ts.
 *
 * Паузы зависят от причины недозвона (DIALSTATUS станции, callTracker.describeNoAnswerReason):
 *  · BUSY: клиент говорит по телефону, освободится скоро: 5, потом 30 и 120 минут;
 *  · NOANSWER: не поднял трубку: 30 минут, потом 2 часа;
 *  · CHANUNAVAIL: телефон выключен: 2 часа, потом следующим утром;
 *  · CONGESTION и иностранный номер: станция не пропускает, звонить бесполезно: агенту подсказка написать в WhatsApp.
 * Везде только рабочие часы (Settings.workHoursStart/End, Душанбе): выпало на ночь, переносится на утро; выпало на
 * выходной компании или агента либо на праздник компании, переносится на утро ближайшего рабочего дня.
 */

export type RedialReason = "BUSY" | "NOANSWER" | "CHANUNAVAIL" | "CONGESTION";
type Pause = number | "morning";

/** Паузы по номеру следующего звонка (0 = первый автодозвон). Минуты или «следующее утро». */
export const REDIAL_PAUSES: Record<"BUSY" | "NOANSWER" | "CHANUNAVAIL", readonly Pause[]> = {
  BUSY: [5, 30, 120],
  NOANSWER: [30, 120],
  CHANUNAVAIL: [120, "morning"],
};

/** Не больше стольких наборов в одной серии, как бы ни была длинна таблица. */
export const OUTBOUND_REDIAL_MAX_CALLS = REDIAL_MAX_DIALS;
/** Подпись записи в хронологии: по ней же считается суточный предел звонков клиенту. */
/** Подпись звонка «робот соединяет клиента с агентом» в хронологии (автодозвон «сначала клиент»). */
export const ROBOT_CONNECT_NOTE_PREFIX = "Автодозвон: робот соединил клиента с агентом";
export const OUTBOUND_REDIAL_NOTE_PREFIX = "Автодозвон по недозвону";

/** Станция дала незнакомый или пустой статус: считаем «не ответил», самый частый случай. */
export function normalizeRedialReason(dialStatus: string | null | undefined): RedialReason {
  return dialStatus === "BUSY" || dialStatus === "CHANUNAVAIL" || dialStatus === "CONGESTION" ? dialStatus : "NOANSWER";
}

/** bad_number — таджикский номер с неверным числом цифр (24.12.2026): не «иностранный», а «уточните номер». */
export type RedialWhatsappWhy = "foreign" | "bad_number" | "network" | "exhausted";

/** Почему станция не наберёт номер: опечатка в длине таджикского номера или другая страна. */
export function notDialableWhy(phone: string | null | undefined): "bad_number" | "foreign" {
  return phoneDigitProblem(phone)?.tajik ? "bad_number" : "foreign";
}

export type RedialStep = { kind: "call"; at: Date } | { kind: "whatsapp"; why: RedialWhatsappWhy };

/** Утро следующего дня по Душанбе (начало рабочего окна). */
export function nextMorning(from: Date, workStart: string): Date {
  const nextMidnight = new Date(dushanbeStartOfToday(from).getTime() + 24 * 60 * 60 * 1000);
  return dushanbeNextOccurrence(workStart, nextMidnight);
}

/**
 * Следующий шаг серии. `callsDone`: сколько автодозвонов уже набрано (первый недозвон агента не в счёт).
 * `from`: когда закончился последний недозвон.
 */
export function planRedialStep(input: {
  reason: RedialReason;
  phone: string | null | undefined;
  callsDone: number;
  /** Наборы серии, где трубку не взял агент: клиенту не звонили, но в общий предел они тоже входят. */
  agentMisses?: number;
  from: Date;
  workStart: string;
  workEnd: string;
  /** Выходные компании и агента, праздники компании: звонок с них переносится на ближайший рабочий день. */
  calendar?: RedialCalendar;
}): RedialStep {
  const phone = (input.phone ?? "").trim();
  if (!phone || isForeignPhone(phone) || stationDialRefusal(phone)) return { kind: "whatsapp", why: notDialableWhy(phone) };
  if (input.reason === "CONGESTION") return { kind: "whatsapp", why: "network" };
  if (input.callsDone + (input.agentMisses ?? 0) >= OUTBOUND_REDIAL_MAX_CALLS) return { kind: "whatsapp", why: "exhausted" };
  const pause = REDIAL_PAUSES[input.reason][input.callsDone];
  if (pause === undefined) return { kind: "whatsapp", why: "exhausted" };
  const candidate = pause === "morning" ? nextMorning(input.from, input.workStart) : new Date(input.from.getTime() + pause * 60 * 1000);
  return { kind: "call", at: alignToRedialWindow(candidate, input.workStart, input.workEnd, input.calendar) };
}

export type RedialOrder = "client_first" | "agent_first" | "wait";

/**
 * Почему «сначала клиент» не выбран (19.12.2026). Порядок проверки = порядок в clientFirstSkipReason.
 *  · robot_not_ready: голос робота выключен, линия занята, нет звука со станции или поставщик на паузе;
 *  · route_missing: на станции нет пути royalhome-redial-connect (диалплан не установлен);
 *  · route_unknown: станция не ответила, установлен ли путь (не «да»: клиента в непроверенный путь не ведём);
 *  · prompts_missing: станция ещё не скачала свои фразы («нажмите один» агенту, «перезвонит» клиенту);
 *  · agent_unreachable: перевести некуда (в режиме «мобильный» нет мобильного, в «аппарат» он не в сети).
 */
export type ClientFirstSkip = "robot_not_ready" | "route_missing" | "route_unknown" | "prompts_missing" | "agent_unreachable";

export type RedialOrderInput = {
  clientFirstEnabled: boolean;
  agentBusy: boolean;
  /** Перевод есть куда вести: та же проверка, что у перевода (resolveDialTarget), а не «SIP в сети». */
  agentReachable: boolean;
  /** Путь станции для этого звонка: установлен ("present"), нет ("missing"), станция не ответила ("unknown"). */
  connectRoute: "present" | "missing" | "unknown";
  /** Фразы этого пути уже лежат на станции (stationPrompts.ts, файл «нажмите один» на языке агента). */
  promptsReady: boolean;
  robotReady: boolean;
};

export function clientFirstSkipReason(input: RedialOrderInput): ClientFirstSkip | null {
  if (!input.robotReady) return "robot_not_ready";
  if (input.connectRoute === "missing") return "route_missing";
  if (input.connectRoute !== "present") return "route_unknown";
  if (!input.promptsReady) return "prompts_missing";
  if (!input.agentReachable) return "agent_unreachable";
  return null;
}

/**
 * В каком порядке набирать. «Сначала клиент» (робот набирает клиента, потом соединяет с агентом на мобильный)
 * только когда рубильник включён, путь станции установлен, агенту есть куда звонить и робот готов. Иначе
 * «сначала агент» (станция звонит агенту, потом клиенту), как до 19.12.2026. Агент сейчас в разговоре: ждать.
 */
export function chooseRedialOrder(input: RedialOrderInput): RedialOrder {
  if (input.agentBusy) return "wait";
  if (input.clientFirstEnabled && clientFirstSkipReason(input) === null) return "client_first";
  return "agent_first";
}

/** Одна строка в журнал процесса: почему не «сначала клиент». Без номера телефона, только номер карточки. */
export function clientFirstSkipLogLine(reason: ClientFirstSkip | string, clientShortId: number | null): string {
  const why: Record<ClientFirstSkip, string> = {
    robot_not_ready: "робот не готов (голос выключен, линия занята или нет звука)",
    route_missing: "на станции не установлен путь royalhome-redial-connect",
    route_unknown: "станция не ответила, установлен ли путь royalhome-redial-connect",
    prompts_missing: "станция ещё не скачала фразы «нажмите один» и «перезвонит»",
    agent_unreachable: "агенту некуда звонить (нет мобильного или аппарат не в сети)",
  };
  const text = (why as Record<string, string>)[reason] ?? reason;
  return `[автодозвон] клиент ${clientShortId ?? "?"}: сначала агент, не «сначала клиент» — ${text}`;
}

/** Достигнут ли суточный предел звонков одному клиенту. */
export function redialDailyLimitReached(callsToday: number, dailyMax: number): boolean {
  return callsToday >= Math.max(1, dailyMax);
}

/** «в 14:30», «завтра в 10:00», «19.12 в 10:00»: время по Душанбе для задачи агенту. */
export function redialWhenText(at: Date, now: Date): string {
  const time = dushanbeTimeString(at);
  const day = dushanbeDateString(at);
  if (day === dushanbeDateString(now)) return `в ${time}`;
  if (day === dushanbeDateString(new Date(now.getTime() + 24 * 60 * 60 * 1000))) return `завтра в ${time}`;
  return `${day.slice(8, 10)}.${day.slice(5, 7)} в ${time}`;
}

/** Начало текста задачи-обещания: по нему задачу находят и снимают обещание, когда звонка уже не будет. */
export const REDIAL_PROMISE_PREFIX = "CRM перезвонит сама";

/** Текст задачи агенту вместо «Перезвонить — клиент не ответил (попытка N из 3)». */
export function redialTaskText(step: RedialStep, now: Date): string {
  if (step.kind === "call") return `${REDIAL_PROMISE_PREFIX} ${redialWhenText(step.at, now)}`;
  switch (step.why) {
    case "foreign":
      return "Написать клиенту в WhatsApp: иностранный номер, станция до него не дозванивается";
    case "bad_number":
      return "Уточнить номер у клиента в переписке: в номере не та длина (не хватает или лишняя цифра), станция его не наберёт";
    case "network":
      return "Написать клиенту в WhatsApp: сеть не пропускает вызов, звонить бесполезно";
    default:
      return "Дозвониться не вышло: напишите клиенту в WhatsApp или позвоните сами";
  }
}

/** Задача на WhatsApp срочная (сейчас), «перезвонит сама» стоит на время звонка. */
export function redialTaskDate(step: RedialStep, now: Date): Date {
  return step.kind === "call" ? step.at : now;
}
