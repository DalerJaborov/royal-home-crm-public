/**
 * ПОДСКАЗКА «КЛИЕНТ, ПОХОЖЕ, УЖЕ КУПИЛ» — ОДНО МЕСТО МАРКЕРА (06.12.2026, разбор заявки 03.12, рубильник boughtSelfCloseEnabled).
 *
 * Детектор явного отказа (lib/explicitRefusalDetector.ts) карточку сам не закрывает (решение Р-6, 17.09.2026): он пишет
 * в историю подсказку с задачей «подтвердить или отклонить», а закрывает агент кнопкой. Пока агент не решил, подсказка
 * «уже купил» должна глушить автоподбор: ФАКТ (прод 03–05.12.2026) — после «уже купили» у клиента появилась 31 запись
 * «Автоподбор». Агент закрыл задачу, не оформив отказ (то есть подсказка ложная), — автоподбор пишет снова.
 *
 * Маркер начинается с общего маркера подсказки об отказе: дедуп детектора видит обе подсказки одной строкой.
 */
import type { Prisma } from "../generated/prisma/client.js";

/** Общий маркер подсказки детектора явного отказа (дедуп — по началу строки). */
export const SUSPECTED_REFUSAL_MARKER_PREFIX = "[explicitRefusalSuspected";
/** Подсказка о любом отказе, кроме «купил». */
export const SUSPECTED_REFUSAL_MARKER = "[explicitRefusalSuspected]";
/** Подсказка «клиент, похоже, уже купил» (сам или через другое агентство). */
export const BOUGHT_HINT_MARKER = "[explicitRefusalSuspected:bought]";
/** Дольше этого открытая подсказка автоподбор уже не держит: агент мог её просто не заметить, а клиент ищет дальше. */
export const BOUGHT_HINT_HOLD_DAYS = 30;

/** Клиент без открытой подсказки «уже купил» — условие для автоподбора (lib/propertyMatchFilter.ts). */
export function noOpenBoughtHintWhere(now: Date = new Date()): Prisma.ClientWhereInput {
  return {
    interactions: {
      none: {
        type: "SYSTEM",
        notes: { startsWith: BOUGHT_HINT_MARKER },
        completedAt: null,
        taskCancelledAt: null,
        createdAt: { gte: new Date(now.getTime() - BOUGHT_HINT_HOLD_DAYS * 24 * 60 * 60 * 1000) },
      },
    },
  };
}

/**
 * Условия «автоподбор этому клиенту пока не пишет» (lib/propertyMatchFilter.ts, рубильник boughtSelfCloseEnabled):
 * открытая подсказка «уже купил» и ждущая решения заявка на удаление (ФАКТ прод 05.12.2026: автоподбор писал после неё).
 * Только автоподбор: счётчик спроса, «Кому подойдёт» и рынок такого клиента видят по-прежнему (ревью #591) — заявку
 * могут отклонить, а подсказку оказаться ложной.
 */
export function autopickQuietWhere(now: Date = new Date()): Prisma.ClientWhereInput[] {
  return [noOpenBoughtHintWhere(now), { deleteRequests: { none: { status: "PENDING" } } }];
}
