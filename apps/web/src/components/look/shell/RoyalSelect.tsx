import { Children, Fragment, isValidElement, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { RoyalPicker, type RoyalPickerOption } from "./RoyalPicker";

/**
 * `<select>` → RoyalPicker без переписывания списка вариантов (06.12.2026, пачка pickers).
 *
 * Варианты остаются дочерними `<option value="…">текст</option>` (допустимы фрагменты, массивы из `.map`,
 * `<optgroup label>` — подпись группы уходит в подсказку каждого её варианта), как у родного списка.
 * Отличие одно: `onChange` получает само значение, а не событие. Остальное — как у `<select>`: `value`,
 * `disabled`, пустой вариант `value=""`, подпись для чтеца (`label`), `name` (скрытое поле для
 * нативной отправки формы), `required` и `aria-*`/`data-*` на кнопке (`buttonProps`).
 *
 * Своё поле формы (а не таблетка-фильтр) — `className="ry-picker-field"`: на всю ширину, как соседние поля.
 */
export function collectPickerOptions(children: ReactNode, group?: string): RoyalPickerOption[] {
  const out: RoyalPickerOption[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const el = child as ReactElement<{ children?: ReactNode; value?: string | number; disabled?: boolean; label?: string }>;
    if (el.type === Fragment) {
      out.push(...collectPickerOptions(el.props.children, group));
    } else if (el.type === "optgroup") {
      out.push(...collectPickerOptions(el.props.children, el.props.label));
    } else if (el.type === "option") {
      const text = Children.toArray(el.props.children)
        .map((part) => (typeof part === "string" || typeof part === "number" ? String(part) : ""))
        .join("");
      out.push({
        value: el.props.value === undefined ? text : String(el.props.value),
        label: text,
        ...(group ? { hint: group } : {}),
        ...(el.props.disabled ? { disabled: true } : {}),
      });
    }
  });
  return out;
}

export function RoyalSelect({ value, onChange, label, title, className, id, placeholder, testId, disabled, name, required, buttonProps, children }: {
  value: string | number;
  onChange: (value: string) => void;
  label: string;
  title?: string;
  className?: string;
  id?: string;
  placeholder?: string;
  testId?: string;
  disabled?: boolean;
  /** Как `<select name>`: значение уйдёт в нативную отправку формы (FormData). */
  name?: string;
  required?: boolean;
  buttonProps?: ButtonHTMLAttributes<HTMLButtonElement> & { [attr: `data-${string}`]: string | undefined };
  children: ReactNode;
}) {
  const current = String(value);
  return (
    <>
      <RoyalPicker
        value={current}
        options={collectPickerOptions(children)}
        onChange={onChange}
        label={label}
        title={title}
        className={className}
        id={id}
        placeholder={placeholder}
        testId={testId}
        disabled={disabled}
        buttonProps={required ? { "aria-required": true, ...buttonProps } : buttonProps}
      />
      {name && <input type="hidden" name={name} value={current} />}
    </>
  );
}
