type ClientKind = "BUYER" | "SELLER";

/** Keep the entry route in the key and the selected kind in the snapshot. */
export interface ClientFormDraft<Form> {
  version: 1;
  /** С чего человек начал правку (25.12.2026): без этого восстановленный черновик выдал бы чужие новые
   *  значения за правки человека и затёр их. У черновиков прошлой сборки поля нет. */
  base?: Form;
  form: Form;
  step: number;
  newKind: ClientKind;
}

// Historical snapshots lack newKind: retain the entry kind for those drafts.
export function clientDraftKind(draft: { newKind?: unknown }, initialKind: ClientKind): ClientKind {
  return draft.newKind === "BUYER" || draft.newKind === "SELLER" ? draft.newKind : initialKind;
}

export function isClientDraftUnchanged<Form extends object>(
  draft: { form: Form; newKind?: unknown }, initialForm: Form, initialKind: ClientKind, isEdit: boolean,
): boolean {
  return (isEdit || clientDraftKind(draft, initialKind) === initialKind)
    && (Object.keys(initialForm) as (keyof Form)[]).every((key) => draft.form[key] === initialForm[key]);
}

/** Поля, которые имеют смысл только вместе: число без своей валюты или половина диапазона врут. */
const TOGETHER = [["budgetMin", "budgetMax", "currency"], ["desiredFloorMin", "desiredFloorMax"]];

/**
 * Правка карточки отправляет только то, что человек изменил (25.12.2026). Раньше форма слала все поля,
 * и открытая с утра карточка затирала бюджет и пожелания, которые за это время записал другой сотрудник.
 */
export function clientFormPatch<T extends Record<string, unknown>>(before: Record<string, unknown>, after: T): Partial<T> {
  const changed = new Set(Object.keys(after).filter((key) =>
    after[key] !== undefined && JSON.stringify(after[key]) !== JSON.stringify(before[key])));
  for (const group of TOGETHER) if (group.some((key) => changed.has(key))) group.forEach((key) => changed.add(key));
  return Object.fromEntries(Object.entries(after).filter(([key]) => changed.has(key))) as Partial<T>;
}
