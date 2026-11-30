import { prisma, type TxClient } from "../db.js";

/**
 * ПУСТОЙ Agent.kpi — ДВА ПРАВИЛА, ОБА ЗДЕСЬ (30.11.2026).
 *
 * `Agent.kpi` пуст только у нового сотрудника до первого ночного пересчёта
 * (kpi.ts::calculateDailyKpiForAllAgents пишет его всем активным агентам каждую
 * ночь, даже при выключенном Royal Score). До этой правки правило «чем считать
 * пустоту» было вписано числом прямо в восемь мест трёх файлов, и в одном из них
 * (pickStrongestAvailableAgent) стоял 0, в соседних — 100, в рейтинге — −1, без
 * единого слова о том, что это разные вопросы. Это и есть разные вопросы:
 *
 * 1. «Кто ЛУЧШЕ» — рейтинг, место в кабинете, «сильному агенту» для сложного
 *    клиента. Новичок без единого рабочего дня здесь последний: сотня поставила
 *    бы его выше всех, а при включённом счёте (у всех 100) — вровень с лучшими,
 *    и сложный клиент мог уйти человеку в первый день работы.
 * 2. «Какой у него счёт сейчас» — уровень очереди раздачи, порог раздачи, своё
 *    число в кабинете. Здесь пустота = стартовый счёт: работу новичку давать
 *    нужно, и счёт у него ещё никто не снижал.
 *
 * Сторож `tests/royal-score-first-enable.test.ts` (блок «пустой KPI новичка»)
 * не пропускает новое `kpi ?? <число>` в apps/api/src мимо этого файла.
 */

/** Рейтинг «кто лучше»: KPI ещё не считался — ниже любого посчитанного, включая 0. */
export function kpiForRanking(kpi: number | null | undefined): number {
  return kpi ?? -1;
}

/**
 * Место в рейтинге при равных счетах — общее (1, 1, 1, 4), а не порядковый номер
 * в списке (30.11.2026). При включении у всех 100, и «место 5 из 7» у человека с
 * тем же счётом, что у первого, решал порядок строк в базе.
 */
export function rankingPlace(kpi: number | null | undefined, all: (number | null | undefined)[]): number {
  const mine = kpiForRanking(kpi);
  return 1 + all.filter((k) => kpiForRanking(k) > mine).length;
}

/** Стартовый счёт, если настройки ещё не прочитаны (умолчание колонки в schema.prisma). */
export const DEFAULT_STARTING_SCORE = 100;

/**
 * Стартовый счёт из Настроек — ОДНО место чтения на весь сервер (30.11.2026).
 * Владелец может опустить его (например до 50), чтобы счёт различал людей; до
 * этой правки живой счёт (computeRoyalScore) брал Настройки, а пустой KPI
 * новичка в кабинете и в раздаче — зашитые 100, и цифры расходились.
 */
export async function loadStartingScore(db: Pick<TxClient, "settings"> = prisma): Promise<number> {
  const s = await db.settings.findFirst({ select: { royalScoreStartingScore: true } });
  return s?.royalScoreStartingScore ?? DEFAULT_STARTING_SCORE;
}

/** Счёт агента для раздачи и показа: пусто — стартовый счёт (передать из loadStartingScore). */
export function kpiOrStartingScore(kpi: number | null | undefined, startingScore: number = DEFAULT_STARTING_SCORE): number {
  return kpi ?? startingScore;
}
