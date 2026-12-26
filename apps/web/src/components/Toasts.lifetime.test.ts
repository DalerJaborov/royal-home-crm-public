import { describe, expect, it } from "vitest";
import { toastLifetimeMs } from "./Toasts";

describe("сколько висит уведомление", () => {
  it("короткое — как раньше, длинный ответ о цене — чтобы успеть прочитать, но не дольше 20 секунд", () => {
    expect(toastLifetimeMs({ kind: "success", text: "Сохранено" })).toBe(2200);
    expect(toastLifetimeMs({ kind: "error", text: "Не вышло" })).toBe(5000);
    expect(toastLifetimeMs({ kind: "success", text: "я".repeat(200) })).toBe(11_000);
    expect(toastLifetimeMs({ kind: "success", text: "я".repeat(900) })).toBe(20_000);
  });
});
