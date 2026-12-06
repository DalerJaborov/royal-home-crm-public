import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Шторка выбора из списка (RoyalPicker/RoyalSelect) открывается ПОВЕРХ любого окна (06.12.2026, ревью пачки pickers).
 * Раньше подложка и шторка жили на слоях 40/41 общего прототипа и прятались под окнами расхода (z 100), чата телефона (45),
 * окном ориентира (50). Сторож собирает ВСЕ числовые z-index в src (css, инлайн `zIndex`, tailwind `z-[N]`) и требует,
 * чтобы слой подложки и шторки списка был выше каждого из них.
 */
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "generated") continue;
      walk(full, out);
    } else if (/\.(css|tsx)$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function zIndexValues(code: string): number[] {
  const found: number[] = [];
  for (const m of code.matchAll(/z-index\s*:\s*(\d+)/g)) found.push(Number(m[1]));
  for (const m of code.matchAll(/zIndex\s*:\s*(\d+)/g)) found.push(Number(m[1]));
  for (const m of code.matchAll(/\bz-\[(\d+)\]/g)) found.push(Number(m[1]));
  return found;
}

describe("слой шторки RoyalPicker выше любого окна", () => {
  const sheetCss = readFileSync(join(SRC, "theme-look-royal-sheet.css"), "utf8");
  const back = Number(/--rh-z-picker-back:\s*(\d+)/.exec(sheetCss)?.[1]);
  const sheet = Number(/--rh-z-picker:\s*(\d+)/.exec(sheetCss)?.[1]);

  it("токены слоя заданы, шторка выше подложки, правила подключают токены", () => {
    expect(back).toBeGreaterThan(0);
    expect(sheet).toBeGreaterThan(back);
    expect(sheetCss).toMatch(/\.sheet-back\.ry-picker-back\s*\{\s*z-index:\s*var\(--rh-z-picker-back\)/);
    expect(sheetCss).toMatch(/\.sheet\.ry-picker-sheet\s*\{\s*z-index:\s*var\(--rh-z-picker\)/);
  });

  it("выше каждого z-index в src (окна расхода, чата, ориентира и прочие)", () => {
    const all = walk(SRC).flatMap((file) => zIndexValues(readFileSync(file, "utf8")));
    expect(all.length).toBeGreaterThan(50);
    expect(Math.max(...all)).toBeLessThan(back);
    // Названные в ревью окна на месте (значения читаются сторожем, а не помнятся).
    expect(all).toEqual(expect.arrayContaining([100, 45, 50]));
  });

  it("сторож краснеет на слое ниже окна (поломка нарочно)", () => {
    expect(Math.max(...zIndexValues(".cef-sheet-backdrop { z-index: 100 } .x { z-index:2001 }"))).toBeGreaterThanOrEqual(2001);
    expect(zIndexValues('style={{ zIndex: 50 }} className="z-[45]"')).toEqual([50, 45]);
  });
});
