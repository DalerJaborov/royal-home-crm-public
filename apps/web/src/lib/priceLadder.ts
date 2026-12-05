/**
 * Лестница «цена → сколько покупателей подходит»: из ступеней оставляем только те, где число клиентов изменилось
 * относительно предыдущей ступени (для первой предыдущая — строка «Сейчас»). Повтор того же числа не несёт
 * информации и растягивает блок (владелец 06.12.2026).
 */
export function changedLadderSteps<T extends { total: number }>(fitNow: number, steps: readonly T[]): T[] {
  const out: T[] = [];
  let prev = fitNow;
  for (const s of steps) {
    if (s.total !== prev) out.push(s);
    prev = s.total;
  }
  return out;
}
