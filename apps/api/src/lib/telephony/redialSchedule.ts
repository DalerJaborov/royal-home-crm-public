import { isCompanyHoliday, isDayOff, type DaysOffCalendar } from "@royal-home/shared";
import { dushanbeNextOccurrence, isWithinDushanbeWindow } from "../dushanbeTime.js";

/**
 * РАСПИСАНИЕ ПОВТОРНЫХ ЗВОНКОВ: чистый лист без базы и телефонии (17.12.2026). Его читают и автоперезвон пропущенным
 * (missedCallRedial.ts), и автодозвон агента (outboundRedialPlan.ts). Отдельным файлом, чтобы план автодозвона
 * не тянул за собой callTracker через missedCallRedial (цикл импортов, сторож audit:deps).
 */

const MINUTE_MS = 60 * 1000;

/** Дежурный не снял трубку: попытка клиента не тратится, пробуем снова через это время. Набор при этом
 *  входит в общий предел REDIAL_MAX_DIALS. Одна пауза и пропущенным, и просьбам «перезвоните». */
export const REDIAL_OPERATOR_NO_PICKUP_RETRY_MS = 10 * 60 * 1000;

/**
 * КОГДА СЛЕДУЮЩАЯ ПОПЫТКА (чистая функция). `from` + пауза; если выпало вне рабочего окна по
 * Душанбе (UTC+5), то на ближайшее начало окна. Окно «HH:MM» как в Settings.workHoursStart/End.
 */
export function computeNextAttemptAt(from: Date, delayMinutes: number, workStart: string, workEnd: string): Date {
  const candidate = new Date(from.getTime() + delayMinutes * MINUTE_MS);
  if (isWithinDushanbeWindow(workStart, workEnd, candidate)) return candidate;
  return dushanbeNextOccurrence(workStart, candidate);
}

/**
 * Календарь автодозвона агента: выходные компании и агента (Settings.companyDaysOff, Agent.weeklyDaysOff) и
 * праздники компании (Settings.companyHolidays). Само правило «выходной ли день» — общее, из packages/shared
 * (daysOff.ts, robotCallPolicy.ts); здесь только сложено с часами звонков. Пусто — выходных нет.
 */
export interface RedialCalendar extends DaysOffCalendar {
  companyHolidays?: readonly string[] | null;
}

/** Можно ли звонить в момент `at`: рабочие часы, не выходной компании или агента, не праздник. */
export function isRedialWorkingTime(at: Date, workStart: string, workEnd: string, cal: RedialCalendar = {}): boolean {
  return isWithinDushanbeWindow(workStart, workEnd, at) && !isDayOff(at, cal) && !isCompanyHoliday(at, cal.companyHolidays);
}

/**
 * Ближайший момент не раньше `at`, когда звонить можно (сам `at`, если уже можно). Выходной или праздник —
 * начало рабочих часов ближайшего рабочего дня (находка второго ревью 17.12: раньше смотрелись только часы).
 * Если рабочих дней нет вовсе (семь выходных у компании и агента вместе), отдаёт момент через ~год:
 * серию закроет предел возраста (AUTO_CONNECT_MAX_AGE_MS), бесконечного цикла нет.
 */
export function alignToRedialWindow(at: Date, workStart: string, workEnd: string, cal: RedialCalendar = {}): Date {
  let cursor = at;
  for (let guard = 0; guard < 400; guard++) {
    if (isRedialWorkingTime(cursor, workStart, workEnd, cal)) return cursor;
    // Строго после cursor: начало окна сегодня (если ещё не наступило) или завтра.
    cursor = dushanbeNextOccurrence(workStart, cursor);
  }
  return cursor;
}
