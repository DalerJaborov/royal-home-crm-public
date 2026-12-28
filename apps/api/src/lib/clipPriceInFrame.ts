/**
 * ЦЕНА НАБРАНА В КАДР ГОТОВОГО РОЛИКА? (26.11.2026, ревью #445; переделано 28.12.2026).
 *
 * До 25.11.2026 задание монтажёру (lib/videoHandoff.ts::propertyFactsForMontajer) несло строку «Цена: …», и признаком
 * «цена в кадре» служила эта строка в фактах, ушедших монтажёру последними (`videoHandoffLastFactsText`). 28.12.2026 по
 * кадрам №184 вышло, что это ложь: в задании «Цена:» была, а на картинке цены нет вовсе (только комнаты, площадь, этаж
 * и адрес) — и CRM отказывалась выпускать ролик с новым голосом («нужен перемонтаж»), которого не было нужно.
 *
 * Теперь ответ — по самому ролику: модель смотрит кадры (lib/clipFramePrice.ts), ответ лежит на объекте вместе с путём
 * ролика, к которому он относится (`clipFramePriceFor`). Новый ролик — ответ не годится, пока его не проверят.
 *   — `checkedFrameVerdict` — только проверенный ответ (null — этот ролик ещё не смотрели);
 *   — `framePrice` — для решения «выпускать ли ролик с новым голосом»: БЛОКИРУЕТ только проверенная цена; не
 *     смотрели — «unknown» (без блокировки), кроме нового задания без строки «Цена:» — там «none», как раньше;
 *   — `clipHasPriceInFrame` — для мест, где ошибиться в сторону «есть» безопасно (история «цена снижена» уйдёт
 *     фото-карточкой, монтажёру сообщат о цене): проверенный ответ, а без него — прежний признак по заданию.
 *
 * Отдельный модуль без импортов: его зовут и videoHandoff-соседи, и instagramStories, а videoHandoff сам
 * импортирует instagramStories — признак, положенный туда, дал бы цикл импортов. Одно место для всех.
 */
export interface FrameFields {
  videoHandoffLastFactsText: string | null;
  videoHandoffFinalPath?: string | null;
  clipFramePriceFor?: string | null;
  clipFramePriceStatus?: string | null;
  clipFramePriceAmount?: number | null;
  clipFramePriceCurrency?: string | null;
}

export type FrameCurrency = "TJS" | "USD";
/** Сумма на картинке — в той валюте, в какой она там набрана (ревью #678: долларовый объект и курс дня). */
export type FrameVerdict = { status: "NONE" } | { status: "PRICE"; amount: number | null; currency: FrameCurrency };

/** Проверенный по кадрам ответ для ТЕКУЩЕГО ролика; null — этот ролик ещё не смотрели. */
export function checkedFrameVerdict(p: FrameFields): FrameVerdict | null {
  if (!p.videoHandoffFinalPath || p.clipFramePriceFor !== p.videoHandoffFinalPath) return null;
  if (p.clipFramePriceStatus === "NONE") return { status: "NONE" };
  if (p.clipFramePriceStatus === "PRICE") return { status: "PRICE", amount: p.clipFramePriceAmount ?? null, currency: p.clipFramePriceCurrency === "USD" ? "USD" : "TJS" };
  return null;
}

/** Задание, ушедшее монтажёру последним, несло строку «Цена:» (или фактов нет вовсе — старые ролики). */
export const legacyPriceLine = (facts: string | null) => facts == null || /^Цена:/m.test(facts);

export function clipHasPriceInFrame(p: FrameFields): boolean {
  const checked = checkedFrameVerdict(p);
  if (checked) return checked.status === "PRICE";
  return legacyPriceLine(p.videoHandoffLastFactsText);
}

/** Цена на картинке: сумма и валюта; «none» — цены нет; «unknown» — не проверено по кадрам или сумма не прочиталась. */
export function framePrice(p: FrameFields): { amount: number; currency: FrameCurrency } | "none" | "unknown" {
  const checked = checkedFrameVerdict(p);
  if (checked) return checked.status === "NONE" ? "none" : checked.amount && checked.amount > 0 ? { amount: checked.amount, currency: checked.currency } : "unknown";
  if (!legacyPriceLine(p.videoHandoffLastFactsText)) return "none";
  return "unknown";
}

/**
 * Картинку нужно проверить, а она не проверена: ответа по кадрам для этого ролика нет, а задание монтажёру несло
 * строку «Цена:» (или фактов нет вовсе). Ролик не блокируется, но человек это видит (ревью #678).
 */
export function frameUnverified(p: FrameFields): boolean {
  return !!p.videoHandoffFinalPath && !checkedFrameVerdict(p) && legacyPriceLine(p.videoHandoffLastFactsText);
}

/** Строка «Цена: …» из сохранённых фактов — чтобы обновление фактов не стёрло признак «цена в задании». */
export function priceLineInFrame(factsText: string | null): string | null {
  return factsText?.match(/^Цена:.*$/m)?.[0] ?? null;
}
