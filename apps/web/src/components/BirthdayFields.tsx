import { useId } from "react";
import { BIRTH_AGE_MAX, BIRTH_AGE_MIN, type BirthDateInput, type BirthDateView } from "@royal-home/shared";

/**
 * Поле «День рождения» (28.11.2026): день и месяц списками (на телефоне открывается
 * родной выбор), год по желанию. Значение наружу — `{ day, month, year }` или `null`,
 * пока день или месяц не выбраны. Год можно не называть: он нужен только для возраста,
 * коллегам виден лишь день и месяц.
 */
export const BIRTH_MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"] as const;

export interface BirthDraft {
  day: string;
  month: string;
  year: string;
}

export const EMPTY_BIRTH_DRAFT: BirthDraft = { day: "", month: "", year: "" };

export function birthDraftFrom(v: BirthDateView | null | undefined): BirthDraft {
  return v ? { day: String(v.day), month: String(v.month), year: v.year ? String(v.year) : "" } : EMPTY_BIRTH_DRAFT;
}

/** Черновик → то, что принимает сервер. `null` — день или месяц не выбраны. */
export function birthDraftToInput(d: BirthDraft): BirthDateInput | null {
  const day = Number(d.day);
  const month = Number(d.month);
  if (!day || !month) return null;
  const year = d.year.trim() === "" ? null : Number(d.year);
  return { day, month, year };
}

/** Понятная подсказка про год, пока сервер не сказал своё слово; пусто — всё в порядке. */
export function birthDraftProblem(d: BirthDraft): string | null {
  const input = birthDraftToInput(d);
  if (!input) return null;
  if (input.year != null) {
    if (!Number.isInteger(input.year) || d.year.length !== 4) return "Год из четырёх цифр, например 1990. Или оставьте поле пустым.";
    const age = new Date().getFullYear() - input.year;
    if (age < BIRTH_AGE_MIN || age > BIRTH_AGE_MAX) return "Проверьте год: он кажется неверным.";
  }
  const days = new Date(Date.UTC(input.year ?? 1904, input.month, 0)).getUTCDate();
  if (input.day > days) return "В этом месяце нет такого числа.";
  return null;
}

export function BirthdayFields({ value, onChange, disabled, askToPick }: { value: BirthDraft; onChange: (next: BirthDraft) => void; disabled?: boolean; askToPick?: boolean }) {
  const id = useId();
  const problem = birthDraftProblem(value);
  const set = (patch: Partial<BirthDraft>) => onChange({ ...value, ...patch });
  return (
    <div className="bd-fields">
      <div className="bd-row" role="group" aria-label="День рождения">
        <label className="field">
          <span className="lab">День</span>
          <select className="inp" value={value.day} disabled={disabled} onChange={(e) => set({ day: e.target.value })} aria-label="День рождения, число">
            <option value="">Число</option>
            {Array.from({ length: 31 }, (_, i) => (
              <option key={i + 1} value={String(i + 1)}>
                {i + 1}
              </option>
            ))}
          </select>
        </label>
        <label className="field bd-month">
          <span className="lab">Месяц</span>
          <select className="inp" value={value.month} disabled={disabled} onChange={(e) => set({ month: e.target.value })} aria-label="День рождения, месяц">
            <option value="">Выберите</option>
            {BIRTH_MONTHS.map((m, i) => (
              <option key={m} value={String(i + 1)}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="lab">Год, по желанию</span>
          <input
            className="inp"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={4}
            placeholder="1990"
            autoComplete="bday-year"
            value={value.year}
            disabled={disabled}
            onChange={(e) => set({ year: e.target.value.replace(/\D/g, "") })}
            aria-label="Год, по желанию, день рождения"
            aria-describedby={`${id}-hint`}
          />
        </label>
      </div>
      <p id={`${id}-hint`} className={problem ? "state err" : "state"} role={problem ? "alert" : undefined}>
        {problem ?? `${askToPick && !birthDraftToInput(value) ? "Выберите месяц и число. " : ""}Коллегам виден только день и месяц, год никому не показывается.`}
      </p>
    </div>
  );
}
