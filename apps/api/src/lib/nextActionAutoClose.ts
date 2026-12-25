/**
 * Автозакрытие «зависших» подсказок на Главной (18.08.2026).
 *
 * Подсказки «Мой фокус» / «Далее по приоритету» — это открытые Interaction с
 * nextAction != null && completedAt == null (см. routes/dashboard.ts). До сих пор
 * единственным местом, где completedAt проставлялся, была ручная кнопка
 * «Отметить выполненной» (routes/interactions.ts PATCH /:id/complete) — если
 * агент вместо этого просто перезвонил клиенту, ответил ему в переписке или
 * провёл показ, старая подсказка так и висела на Главной, будто ничего не
 * произошло.
 *
 * Это НЕ то же самое, что серия недозвонов в lib/noAnswerStreak.ts — та считает
 * подряд идущие NO_ANSWER и решает, продолжать ли цепочку или эскалировать
 * руководителю; её логику эта функция не трогает и не дублирует. Здесь другая
 * задача: любое НОВОЕ реальное взаимодействие с клиентом закрывает ЕГО СТАРЫЕ
 * открытые подсказки, независимо от того, что там было написано.
 */

import { prisma } from "../db.js";
import { REDIAL_PROMISE_PREFIX } from "./telephony/outboundRedialPlan.js";
import { MUST_REACH_TASK_KIND } from "./mustReachTask.js";

/**
 * Назначенный показ и встреча — не подсказка (25.12.2026). Сообщение с адресом, звонок «выезжаем» или наша же просьба
 * подтвердить показ закрывали завтрашнюю встречу: она пропадала из календаря, напоминание не приходило (18 из 46 за 60 дней).
 * До назначенного времени и ещё столько после него их завершает только человек: «Сделано», итог, перенос, отмена.
 */
export const APPOINTMENT_GRACE_MS = 3 * 60 * 60_000;

/**
 * Закрыть все открытые (nextAction != null, completedAt == null) подсказки
 * клиента, КРОМЕ той, что могла быть заведена этим же событием.
 *
 * `excludeInteractionId` обязателен там, где событие само создаёт новую
 * подсказку (новый недозвон, новый показ) — иначе свежесозданная запись гасила
 * бы сама себя в той же операции.
 *
 * Не бросает: вызывающий код — обработчики звонков/сообщений, где сама
 * доставка/запись важнее этой уборки, и она не должна их ронять. Отказ уходит
 * вызывающему как false, чтобы тот при желании записал его в лог сам (as эти
 * места и так оборачивают дополнительные шаги в `.catch`).
 */
export async function closeStaleNextActions(
  clientId: string | null | undefined,
  /** Одна запись или список: пропущенный звонок оставляет открытой и свою новую запись, и уже
   *  существующую задачу «перезвонить», которую только что продлил (18.11.2026). */
  excludeInteractionId?: string | null | ReadonlyArray<string | null | undefined>,
  now: Date = new Date(),
  /** Событие — дело самого человека (агент написал клиенту): тогда гасится и «CRM перезвонит сама». */
  opts: { includeRedialPromise?: boolean } = {}
): Promise<number> {
  if (!clientId) return 0;
  const excluded = (Array.isArray(excludeInteractionId) ? excludeInteractionId : [excludeInteractionId]).filter((id): id is string => !!id);
  const result = await prisma.interaction.updateMany({
    where: {
      clientId,
      nextAction: { not: null },
      completedAt: null, taskCancelledAt: null,
      ...(excluded.length > 0 ? { id: { notIn: excluded } } : {}),
      // «CRM перезвонит сама» — обещание станции, а не дело агента: его ведёт очередь автодозвона
      // (lib/telephony/outboundRedial.ts) и снимает разговор или закрытие серии. Чужое событие (недозвон другой
      // очереди, сообщение бота, показ) его не гасит: иначе тик принимал закрытие за «агент сам занялся» и бросал
      // серию (второе ревью автодозвона 17.12.2026, п.2). Агент сам написал клиенту — это его дело, гасим.
      ...(opts.includeRedialPromise ? {} : { NOT: { nextAction: { startsWith: REDIAL_PROMISE_PREFIX } } }),
      // Задачу «Дозвониться» чужое событие не гасит (недозвон её переносит): закрывает только lib/mustReach.ts
      // с причиной. Тот же запрет держит триггер базы must_reach_task_guard; здесь — чтобы счёт был честным.
      AND: [
        { OR: [{ autoTaskKind: null }, { autoTaskKind: { not: MUST_REACH_TASK_KIND } }] },
        // Явный OR, а не NOT: показ без даты (NULL) отрицание выбросило бы из выборки.
        { OR: [
          { type: { notIn: ["SHOWING", "MEETING"] } },
          { nextActionDate: null },
          { nextActionDate: { lt: new Date(now.getTime() - APPOINTMENT_GRACE_MS) } },
        ] },
      ],
    },
    data: { completedAt: now },
  });
  return result.count;
}
