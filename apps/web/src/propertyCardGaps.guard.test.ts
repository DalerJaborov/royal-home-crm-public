import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Сторож «пустоты под галереей» (06.12.2026, пачка F). Корень: колонки карточки объекта связаны общими строками сетки, а вкладки стояли
 * после всей сетки, поэтому высокая сводка растягивала строку галереи и под ней оставался пустой прямоугольник (110–184 px на 1280/1440).
 * Правило слоя вида держит схему: вкладки — область сетки под галереей, сводка занимает обе строки, один порог 1100.
 */
const css = readFileSync(new URL("./theme-look-royal-objects.css", import.meta.url), "utf8");
const page = readFileSync(new URL("./pages/PropertyDetail.tsx", import.meta.url), "utf8");

describe("карточка объекта: нет пустоты под галереей", () => {
  it("слой вида задаёт области gallery/tabs/summary одним порогом 1100", () => {
    expect(css).toContain('grid-template-areas: "gallery summary" "tabs summary"');
    expect(css).toMatch(/grid-template-rows:\s*auto 1fr/);
    expect(css).toMatch(/\.ry-obj-summary\s*\{[^}]*grid-area:\s*summary[^}]*position:\s*sticky/);
    expect(css).not.toMatch(/@media \(min-width: 1440px\)[^@]*clean-property-detail/);
  });

  it("вкладки #rh-pcard-tabs лежат внутри CleanPropertyDetailLayout как слот tabs", () => {
    expect(page).toMatch(/<CleanPropertySlot enabled=\{clean\} area="tabs">\{tabsBlock\}<\/CleanPropertySlot>\s*<\/CleanPropertyDetailLayout>/);
    expect(page).toContain("{!clean && tabsBlock}");
  });
});
