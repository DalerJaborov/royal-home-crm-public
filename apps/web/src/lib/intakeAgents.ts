/**
 * КТО МОЖЕТ БЫТЬ В «КТО ПРИНЯЛ ОБЪЕКТ» (владелец 27.11.2026, живой кадр с iPhone:
 * в списке мастера стояли директор и учредитель).
 *
 * Одно правило — одно место: его держат и мастер (`property-wizard/StepSeller`), и
 * обычная форма (`PropertyFormModal`). Сервер всё равно отвергает не-агента
 * (`assignableAgentError`, routes/properties/shared.ts), так что лишнее имя в списке
 * не просто «некрасиво» — выбор такого имени кончается отказом при сохранении.
 *
 * Берём действующих агентов и РОП (те же роли, что принимает сервер), не замороженных (отпуск, больничный): долю за
 * приём объекта получает тот, кто принял продавца, а не руководство.
 */
import { isAssignableSalesAgent } from "@royal-home/shared";

export interface IntakeAgentLike {
  id: string;
  role: string;
  isActive: boolean;
  frozenAt?: string | null;
  fullName?: string;
}

export function intakeAgentCandidates<T extends IntakeAgentLike>(agents: readonly T[] | undefined): T[] {
  return (agents ?? []).filter(isAssignableSalesAgent);
}

/** Пункты выбора «Кто принял». При правке текущий принявший остаётся в списке, даже если он в отпуске (заморожен):
 *  иначе поле выглядело бы пустым, а сохранение с другим выбором переносило долю за приём. */
export function intakeAgentOptions(agents: readonly IntakeAgentLike[] | undefined, currentId?: string | null): Array<{ value: string; label: string }> {
  const options = intakeAgentCandidates(agents).map((a) => ({ value: a.id, label: a.fullName ?? a.id }));
  if (!currentId || options.some((o) => o.value === currentId)) return options;
  const current = (agents ?? []).find((a) => a.id === currentId);
  if (current && current.isActive && current.frozenAt) return [{ value: current.id, label: `${current.fullName ?? current.id} (в отпуске)` }, ...options];
  return options;
}
