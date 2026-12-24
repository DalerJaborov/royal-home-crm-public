import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { AutoMatchItems } from "./AutoMatchItems";
import type { Interaction } from "../../types";

type Items = NonNullable<Interaction["autoMatchItems"]>;

/** Суточная строка автоподбора (25.12.2026): номера объектов дня ссылками, без отдельного экрана. */
describe("объекты суточной строки автоподбора", () => {
  const items: Items = Array.from({ length: 8 }, (_, k) => ({ id: `p${k}`, shortId: 100 + k, drop: k === 1 }));
  const html = (list: Items) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <AutoMatchItems items={list} />
      </MemoryRouter>
    );

  it("первые шесть — ссылки на объект, остальное — «ещё N»", () => {
    const out = html(items);
    expect(out).toContain('href="/properties/100"');
    expect(out).toContain('href="/properties/105"');
    expect(out).not.toContain('href="/properties/106"');
    expect(out).toContain("ещё 2");
  });

  it("подешевевший — со стрелкой вниз и подписью", () => {
    const out = html(items.slice(0, 2));
    expect(out).toContain("↓ №101");
    expect(out).toContain("подешевел");
    expect(out).not.toContain("ещё");
  });

  it("объект без id — номер без ссылки", () => {
    const out = html([{ id: null, shortId: 7, drop: false }]);
    expect(out).toContain("№7");
    expect(out).not.toContain("href=");
  });
});
