import { useId, useRef, type KeyboardEvent } from "react";
import { BirthdayCakeIcon } from "./BirthdayArt";
import { BIRTH_AGE_MAX, BIRTH_AGE_MIN, type BirthDateInput, type BirthDateView } from "@royal-home/shared";
import { RoyalSelect } from "./look/shell/RoyalSelect";

/**
 * Поле «День рождения» (28.11.2026): день и месяц списками (на телефоне открывается
 * родной выбор), год по желанию. Значение наружу — `{ day, month, year }` или `null`,
 * пока день или месяц не выбраны. Год можно не называть: он нужен только для возраста,
 * коллегам виден лишь день и месяц.
 */
export const BIRTH_MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"] as const;

/** Названия месяцев для сетки выбора (29.11.2026): в списке — именительный, на кнопке — три буквы. */
const BIRTH_MONTHS_NOM = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"] as const;
const BIRTH_MONTHS_SHORT = ["Янв", "Фев", "Мар", "Апр", "Май", "Июн", "Июл", "Авг", "Сен", "Окт", "Ноя", "Дек"] as const;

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

export function BirthdayFields({
  value,
  onChange,
  disabled,
  askToPick,
  variant = "select",
}: {
  value: BirthDraft;
  onChange: (next: BirthDraft) => void;
  disabled?: boolean;
  askToPick?: boolean;
  /** `select` — три списка (профиль); `chips` — сетка месяцев, крупное число и живое превью (окно про день рождения). */
  variant?: "select" | "chips";
}) {
  const id = useId();
  const problem = birthDraftProblem(value);
  const set = (patch: Partial<BirthDraft>) => onChange({ ...value, ...patch });
  if (variant === "chips") return <BirthdayChips value={value} set={set} disabled={disabled} problem={problem} id={id} />;
  return (
    <div className="bd-fields">
      <div className="bd-row" role="group" aria-label="День рождения">
        <label className="field">
          <span className="lab">День</span>
          <RoyalSelect label="День рождения, число" className="ry-picker-field" value={value.day} disabled={disabled} onChange={(v) => set({ day: v })}>
            <option value="">Число</option>
            {Array.from({ length: 31 }, (_, i) => (
              <option key={i + 1} value={String(i + 1)}>
                {i + 1}
              </option>
            ))}
          </RoyalSelect>
        </label>
        <label className="field bd-month">
          <span className="lab">Месяц</span>
          <RoyalSelect label="День рождения, месяц" className="ry-picker-field" value={value.month} disabled={disabled} onChange={(v) => set({ month: v })}>
            <option value="">Выберите</option>
            {BIRTH_MONTHS.map((m, i) => (
              <option key={m} value={String(i + 1)}>
                {m}
              </option>
            ))}
          </RoyalSelect>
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

/**
 * Вид окна про день рождения: месяц — сетка из двенадцати кнопок (переключатель со стрелками),
 * число — крупная цифра, под которой лежит родной список (на телефоне открывается «колёсико»),
 * год — маленькое необязательное поле. Данные те же, что у списков: `{ day, month, year }`.
 */
function BirthdayChips({ value, set, disabled, problem, id }: { value: BirthDraft; set: (patch: Partial<BirthDraft>) => void; disabled?: boolean; problem: string | null; id: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const input = birthDraftToInput(value);
  const ready = !!input && !problem;
  const chosen = Number(value.month) || 0;
  const focusable = chosen || 1;

  const move = (to: number) => {
    const next = ((to - 1 + 12) % 12) + 1;
    set({ month: String(next) });
    refs.current[next - 1]?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, m: number) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (step) {
      e.preventDefault();
      move(m + step);
    } else if (e.key === "Home") {
      e.preventDefault();
      move(1);
    } else if (e.key === "End") {
      e.preventDefault();
      move(12);
    }
  };

  return (
    <div className="bd-fields bd-chips">
      <span className="lab" aria-hidden="true">
        Месяц
      </span>
      <div className="bd-months" role="radiogroup" aria-label="День рождения, месяц">
        {BIRTH_MONTHS_SHORT.map((short, i) => {
          const m = i + 1;
          const on = chosen === m;
          return (
            <button
              key={short}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={BIRTH_MONTHS_NOM[i]}
              data-month={m}
              className={on ? "bd-m on" : "bd-m"}
              tabIndex={m === focusable ? 0 : -1}
              disabled={disabled}
              onClick={() => set({ month: String(m) })}
              onKeyDown={(e) => onKey(e, m)}
            >
              {short}
            </button>
          );
        })}
      </div>

      <div className="bd-day-row">
        <label className="bd-day" data-empty={value.day ? undefined : ""}>
          <span className="lab">Число</span>
          <span className="bd-day-box">
            <span className="bd-day-face" aria-hidden="true">
              {value.day || "–"}
            </span>
            <RoyalSelect label="День рождения, число" className="bd-day-sel" value={value.day} disabled={disabled} onChange={(v) => set({ day: v })}>
              <option value="">Число</option>
              {Array.from({ length: 31 }, (_, i) => (
                <option key={i + 1} value={String(i + 1)}>
                  {i + 1}
                </option>
              ))}
            </RoyalSelect>
          </span>
        </label>
        <label className="field bd-year">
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

      <div className="bd-preview" data-ready={ready ? "" : undefined} aria-live="polite">
        <BirthdayCakeIcon className="bd-preview-ic" />
        <span>
          {ready ? (
            <>
              Поздравим вас <b>{input!.day} {BIRTH_MONTHS[input!.month - 1]}</b>
            </>
          ) : input ? (
            "Проверьте дату"
          ) : (
            "Выберите месяц и число"
          )}
        </span>
      </div>
      <p id={`${id}-hint`} className={problem ? "state err" : "state"} role={problem ? "alert" : undefined}>
        {problem ?? "Коллегам виден только день и месяц, год никому не показывается."}
      </p>
    </div>
  );
}
