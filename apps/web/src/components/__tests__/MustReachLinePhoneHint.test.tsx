import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * НОМЕР ПОД ПОДОЗРЕНИЕМ — В СТРОКЕ У КНОПКИ «ПОЗВОНИТЬ» (24.12.2026, «+992 и восемь цифр»).
 * Текст считает сервер (видит настоящие цифры); строка видна и у карточки без задачи «Дозвониться».
 */
const state = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("../../hooks/useMustReach", () => ({ useMustReach: () => ({ data: state.data, isError: false }) }));
const { MustReachLine } = await import("../MustReachLine");

const render = () => renderToStaticMarkup(<MustReachLine clientId="c1" />);

describe("подсказка о номере в строке дозвона", () => {
  it("старая карточка без задачи: только подсказка о номере", () => {
    state.data = { duty: null, phoneHint: "В номере не хватает одной цифры, уточните у клиента" };
    const html = render();
    expect(html).toContain("В номере не хватает одной цифры, уточните у клиента");
    expect(html).not.toContain("Дозвониться");
  });
  it("есть задача и подсказка — обе строки", () => {
    state.data = { duty: { status: "open", cause: "new_lead", deadlineAt: "2026-12-24T13:00:00Z", missedDays: 0, suggestedTrashReason: null },
      phoneHint: "В номере не хватает одной цифры, уточните у клиента" };
    const html = render();
    expect(html).toContain("Дозвониться");
    expect(html).toContain("не хватает одной цифры");
  });
  it("номер в порядке и задачи нет — ничего", () => {
    state.data = { duty: null, phoneHint: null };
    expect(render()).toBe("");
  });
});
