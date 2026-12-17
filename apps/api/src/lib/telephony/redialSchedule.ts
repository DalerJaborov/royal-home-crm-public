import { dushanbeNextOccurrence, isWithinDushanbeWindow } from "../dushanbeTime.js";

/**
 * РАСПИСАНИЕ ПОВТОРНЫХ ЗВОНКОВ: чистый лист без базы и телефонии (17.12.2026). Его читают и автоперезвон пропущенным
 * (missedCallRedial.ts), и автодозвон агента (outboundRedialPlan.ts). Отдельным файлом, чтобы план автодозвона
 * не тянул за собой callTracker через missedCallRedial (цикл импортов, сторож audit:deps).
 */

const MINUTE_MS = 60 * 1000;

/**
 * КОГДА СЛЕДУЮЩАЯ ПОПЫТКА (чистая функция). `from` + пауза; если выпало вне рабочего окна по
 * Душанбе (UTC+5), то на ближайшее начало окна. Окно «HH:MM» как в Settings.workHoursStart/End.
 */
export function computeNextAttemptAt(from: Date, delayMinutes: number, workStart: string, workEnd: string): Date {
  const candidate = new Date(from.getTime() + delayMinutes * MINUTE_MS);
  if (isWithinDushanbeWindow(workStart, workEnd, candidate)) return candidate;
  return dushanbeNextOccurrence(workStart, candidate);
}
