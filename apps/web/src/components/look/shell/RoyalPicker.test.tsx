// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoyalPicker } from "./RoyalPicker";
import { useFocusTrap } from "../../../hooks/useFocusTrap";

/**
 * Шторка выбора «Нового вида» вместо серого <select> (пачка shell2, 27.11.2026): клавиатура как у
 * группы радиокнопок. Ревью 27.11 нашло: фокус при открытии вставал на ПЕРВЫЙ вариант, а не на
 * выбранный (селектор «a, b» в querySelector отдаёт первый в документе), стрелок не было.
 */
const OPTIONS = [
  { value: "0", label: "10 минут" },
  { value: "1", label: "1 час" },
  { value: "2", label: "До завтра" },
];

afterEach(cleanup);

function open(value = "1", onChange = vi.fn()) {
  render(<RoyalPicker label="Бот молчит" value={value} options={OPTIONS} onChange={onChange} />);
  fireEvent.click(screen.getByRole("button", { name: /Бот молчит/ }));
  return onChange;
}

describe("RoyalPicker", () => {
  it("фокус при открытии — на выбранном варианте, в Tab стоит только он", () => {
    open("1");
    const radios = screen.getAllByRole("radio");
    expect(document.activeElement).toBe(radios[1]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
  });

  it("ничего не выбрано — фокус на первом варианте", () => {
    open("нет такого");
    expect(document.activeElement).toBe(screen.getAllByRole("radio")[0]);
  });

  it("стрелки ходят по кругу, Home/End — к краям; переход не выбирает", () => {
    const onChange = open("1");
    const radios = screen.getAllByRole("radio");
    fireEvent.keyDown(radios[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[2]);
    fireEvent.keyDown(radios[2], { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[0]);
    fireEvent.keyDown(radios[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(radios[2]);
    fireEvent.keyDown(radios[2], { key: "Home" });
    expect(document.activeElement).toBe(radios[0]);
    fireEvent.keyDown(radios[0], { key: "End" });
    expect(document.activeElement).toBe(radios[2]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("выбор отдаёт то же значение, что <select>; Escape закрывает и возвращает фокус на кнопку", () => {
    const onChange = open("1");
    fireEvent.click(screen.getByRole("radio", { name: /До завтра/ }));
    expect(onChange).toHaveBeenCalledWith("2");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Бот молчит/ }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Бот молчит/ }));
  });
  // Выбор стоит внутри окон (Rh2Sheet, 06.12.2026): у окна свой Esc на document и своя ловушка Tab.
  it("Escape в открытом списке не долетает до окна под ним (одно нажатие — один слой)", () => {
    const parentEscape = vi.fn();
    document.addEventListener("keydown", parentEscape);
    try {
      open("1");
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(parentEscape).not.toHaveBeenCalled();
      // Список закрыт — Escape снова доходит до окна.
      fireEvent.keyDown(document, { key: "Escape" });
      expect(parentEscape).toHaveBeenCalledTimes(1);
    } finally { document.removeEventListener("keydown", parentEscape); }
  });

  it("Tab в списке внутри окна с ловушкой фокуса ходит по кругу списка, а не уходит в окно под ним", () => {
    // jsdom не считает раскладку: у ловушки фокуса фильтр по offsetParent, поэтому «показываем» все элементы.
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
    Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentNode; } });
    function Window() {
      const trap = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={trap} tabIndex={-1} role="dialog" aria-label="Окно">
          <button type="button">Назад</button>
          <RoyalPicker label="Бот молчит" value="1" options={OPTIONS} onChange={vi.fn()} />
          <button type="button">Дальше</button>
        </div>
      );
    }
    try {
      render(<Window />);
      fireEvent.click(screen.getByRole("button", { name: /Бот молчит/ }));
      const radios = screen.getAllByRole("radio");
      expect(document.activeElement).toBe(radios[1]);
      // Последний вариант → первый (круг по списку); фокус не попадает на кнопки окна.
      radios[2].focus();
      fireEvent.keyDown(radios[2], { key: "Tab" });
      expect(document.activeElement).toBe(radios[0]);
      fireEvent.keyDown(radios[0], { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(radios[2]);
      expect(screen.getByRole("button", { name: "Дальше" })).not.toBe(document.activeElement);
    } finally {
      if (desc) Object.defineProperty(HTMLElement.prototype, "offsetParent", desc);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetParent;
    }
  });

  it("пустой список — строка «Пока нет вариантов», а не пустая шторка", () => {
    render(<RoyalPicker label="Район" value="" options={[]} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Район/ }));
    expect(screen.getByText("Пока нет вариантов")).toBeTruthy();
  });

  it("disabled и buttonProps доходят до кнопки; служебные атрибуты пикера не перебиваются", () => {
    render(<RoyalPicker label="Канал" value="" options={OPTIONS} onChange={vi.fn()} disabled
      buttonProps={{ "data-expense-field": "source", "aria-invalid": true, "aria-label": "чужая подпись" }} />);
    const button = screen.getByRole("button", { name: /Канал/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("data-expense-field")).toBe("source");
    expect(button.getAttribute("aria-invalid")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Канал: Выберите");
  });

  it("события шторки не долетают до родителей по дереву React (меню «Ещё», свайп переписки)", () => {
    const parentClick = vi.fn();
    const parentTouch = vi.fn();
    const parentKey = vi.fn();
    render(
      <div onClick={parentClick} onTouchStart={parentTouch} onKeyDown={parentKey}>
        <RoyalPicker label="Бот молчит" value="1" options={OPTIONS} onChange={vi.fn()} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Бот молчит/ }));
    parentClick.mockClear();
    const radios = screen.getAllByRole("radio");
    fireEvent.touchStart(radios[0]);
    fireEvent.keyDown(radios[0], { key: "ArrowDown" });
    fireEvent.click(radios[2]);
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentTouch).not.toHaveBeenCalled();
    expect(parentKey).not.toHaveBeenCalled();
  });

  it("выбор, сам увёдший фокус на другое место, не получает фокус обратно на кнопку", () => {
    function Host() {
      const trap = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={trap} tabIndex={-1}>
          <RoyalPicker label="Бот молчит" value="1" options={OPTIONS} onChange={() => document.getElementById("elsewhere")?.focus()} />
          <h2 id="elsewhere" tabIndex={-1}>Раздел</h2>
        </div>
      );
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: /Бот молчит/ }));
    fireEvent.click(screen.getAllByRole("radio")[2]);
    expect(document.activeElement?.id).toBe("elsewhere");
  });
});
