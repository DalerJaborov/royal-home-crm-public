import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Rh2Portal } from "../../rh2/Rh2Scope";
import { hapticTap } from "../../../lib/haptics";
import { useFocusTrap } from "../../../hooks/useFocusTrap";

/**
 * ВЫБОР ИЗ СПИСКА В «НОВОМ ВИДЕ» — вместо серого списка браузера (<select>), 27.11.2026, пачка shell2.
 *
 * Макет не знает родного списка выбора: на телефоне он открывается системным окном, на ПК — серой
 * плашкой браузера, и выглядит чужим (REPORT 27.11, п. 7: «Бот молчит», разделы настроек). Здесь
 * одна деталь на все такие места оболочки: таблетка с текущим значением и стрелкой, по нажатию —
 * шторка снизу со списком вариантов (та же `.sheet.bottom`, что у быстрых действий). Выбор и запрос
 * те же: `onChange` получает то же значение, что получал бы `<select>`.
 *
 * Доступность: кнопка говорит, что выбирается и что выбрано; в шторке варианты — радиокнопки
 * (фокус сразу на выбранном, стрелки, Home/End — как у группы радиокнопок, в Tab стоит один вариант),
 * Escape и нажатие мимо закрывают, фокус возвращается на кнопку.
 */
export interface RoyalPickerOption {
  value: string;
  label: string;
  /** Тихая строка под вариантом (счётчик, пояснение). */
  hint?: string;
  /** Как у `<option disabled>`: показан, но выбрать нельзя. */
  disabled?: boolean;
}

/**
 * События из портала всплывают к родителям по дереву React (не по DOM): меню «Ещё» закрывалось при выборе,
 * свайп-закрытие переписки ловило касания шторки. Корень шторки и подложка гасят всё, что родителям знать не нужно.
 */
const stopBubble = {
  onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onMouseDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onTouchStart: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onTouchMove: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onTouchEnd: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onPointerDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onPointerMove: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onPointerUp: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onKeyDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
};

export function RoyalPicker({ value, options, onChange, label, title, className, id, placeholder = "Выберите", testId, disabled, buttonProps }: {
  value: string;
  options: RoyalPickerOption[];
  onChange: (value: string) => void;
  /** Что выбирается — для экранного чтеца и заголовка шторки. */
  label: string;
  /** Заголовок шторки, если отличается от `label`. */
  title?: string;
  className?: string;
  id?: string;
  placeholder?: string;
  testId?: string;
  /** Как у `<select disabled>`: кнопка не нажимается (пока идёт сохранение). */
  disabled?: boolean;
  /** Атрибуты кнопки, которые у `<select>` стояли на самом поле: `aria-invalid`, `aria-describedby`, `aria-required`,
   *  `data-*` (по ним форма возвращает фокус на ошибочное поле). Служебные атрибуты пикера они не перебивают. */
  buttonProps?: ButtonHTMLAttributes<HTMLButtonElement> & { [attr: `data-${string}`]: string | undefined };
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // Ловушка фокуса на самой шторке списка (06.12.2026): ловушка окна под ней стоит на document в фазе перехвата и
  // раньше собственного Tab-обработчика шторки утаскивала фокус в окно. Верхняя ловушка по очереди открытия — эта.
  const sheet = useFocusTrap<HTMLDivElement>(open);
  const headingId = useId();
  const current = options.find((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    // Фаза перехвата и stopPropagation: выбор может стоять внутри окна (Rh2Sheet, 06.12.2026), а у окна свой
    // Esc на document — без этого один Esc закрывал бы и список, и всё окно с несохранённой формой.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("keydown", onKey, true);
    // Сначала выбранный вариант, и только если его нет — первый. Один селектор «a, b» вернул бы первый
    // в документе из обоих, то есть всегда первый вариант, а не выбранный.
    const radios = sheet.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    (sheet.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]') ?? radios?.[0])?.focus();
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, sheet]);

  const close = () => { setOpen(false); button.current?.focus(); };
  // Стрелки внутри группы — по кругу; выбор по-прежнему Enter/пробелом (кнопка), а не самим переходом.
  const onListKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Tab здесь не обрабатываем: круг по шторке держит useFocusTrap.
    const radios = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    if (!radios.length) return;
    const at = radios.indexOf(document.activeElement as HTMLButtonElement);
    const to = event.key === "ArrowDown" || event.key === "ArrowRight" ? (at + 1) % radios.length
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? (at <= 0 ? radios.length - 1 : at - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? radios.length - 1 : -1;
    if (to < 0) return;
    event.preventDefault();
    radios[to].focus();
  };
  const tabStop = current ? current.value : options[0]?.value;
  const pick = (next: string) => {
    hapticTap();
    setOpen(false);
    button.current?.focus();
    if (next !== value) onChange(next);
  };

  return (
    <>
      <button {...buttonProps} ref={button} type="button" id={id} data-testid={testId} className={`ry-picker${className ? ` ${className}` : ""}`}
        aria-haspopup="dialog" aria-expanded={open} disabled={disabled} aria-label={`${label}: ${current?.label ?? placeholder}`} onClick={() => setOpen(true)}>
        <span className="ry-picker-value">{current?.label ?? placeholder}</span>
        <ChevronDown aria-hidden="true" className="ry-picker-chev" />
      </button>
      {open && (
        <Rh2Portal>
          <div className="sheet-back ry-picker-back" {...stopBubble} onClick={(event) => { event.stopPropagation(); close(); }} />
          <div ref={sheet} className="sheet bottom ry-picker-sheet" role="dialog" aria-modal="true" aria-labelledby={headingId} data-no-sheet {...stopBubble}>
            <div className="grab" aria-hidden />
            <div className="sheet-b">
              <h2 id={headingId} className="ry-picker-title">{title ?? label}</h2>
              <div className="ry-picker-list" role="radiogroup" aria-labelledby={headingId} onKeyDown={onListKey}>
                {options.length === 0 && <p className="ry-picker-empty">Пока нет вариантов</p>}
                {options.map((option) => {
                  const selected = option.value === value;
                  return (
                    <button key={option.value} type="button" role="radio" aria-checked={selected} tabIndex={option.value === tabStop ? 0 : -1} className="ry-picker-option" disabled={option.disabled} onClick={() => pick(option.value)}>
                      <span className="ry-picker-option-text">
                        <span className="ry-picker-option-label">{option.label}</span>
                        {option.hint && <span className="ry-picker-option-hint">{option.hint}</span>}
                      </span>
                      {selected && <Check aria-hidden="true" className="ry-picker-check" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </Rh2Portal>
      )}
    </>
  );
}
