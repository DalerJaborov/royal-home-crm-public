import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * ОБЩИЙ ОБЛИК ОКОН (06.12.2026, пачка C, theme-look-royal-sheet.css): окна Rh2Sheet без правил своего
 * раздела (главная, «+» в шапке, «Быстрые действия») больше не рисует старый прототип.
 * Файл обязан быть подключён ПОСЛЕ всех theme-look-royal-* (иначе слои раздела не перебьют общий облик
 * по порядку при равном весе) и не нести метку раздела (иначе он перестал бы быть общим).
 */
const sheet = readFileSync(new URL("./theme-look-royal-sheet.css", import.meta.url), "utf8");
const index = readFileSync(new URL("./index.css", import.meta.url), "utf8");
const code = sheet.replace(/\/\*[\s\S]*?\*\//g, "");

describe("theme-look-royal-sheet.css", () => {
  it("подключён в index.css и стоит после всех theme-look-royal-*", () => {
    const imports = [...index.matchAll(/@import '\.\/(theme-look-royal[^']*\.css)'/g)].map((m) => m[1]);
    expect(imports).toContain("theme-look-royal-sheet.css");
    expect(imports[imports.length - 1]).toBe("theme-look-royal-sheet.css");
  });
  it("не содержит метки раздела", () => {
    expect(code).not.toMatch(/data-ry-section/);
  });
  it("каждое правило под :root[data-ui-look=\"royal\"] (без признака вид не меняется)", () => {
    const heads = [...code.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((h) => !h.startsWith("@"));
    expect(heads.length).toBeGreaterThan(15);
    const split = (list: string) => { const out: string[] = []; let depth = 0; let cur = ""; for (const ch of list) { if (ch === "(" || ch === "[") depth++; if (ch === ")" || ch === "]") depth--; if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch; } return [...out, cur.trim()]; };
    expect(heads.flatMap(split).filter((s) => !s.startsWith(':root[data-ui-look="royal"]'))).toEqual([]);
  });
  it("переносит эталон окна: радиус, поля 48 px с рамкой, ошибка 2 px, подписи, кнопки 48 px", () => {
    expect(code).toMatch(/\.rh2 \.sheet \{[^}]*border-radius:\s*var\(--rh-r-lg\)/);
    expect(code).toMatch(/min-height:\s*48px;[^}]*box-shadow:\s*inset 0 0 0 1px var\(--rh-ui-field-line\)/);
    expect(code).toMatch(/\.fld\.bad :is\(input, select, textarea\)\s*\{\s*box-shadow:\s*inset 0 0 0 2px var\(--rh-ui-crit\)/);
    expect(code).toMatch(/\.lab \{[^}]*font-size:\s*var\(--rh-fs-sm\);\s*font-weight:\s*600;\s*color:\s*var\(--rh-ui-hint\)/);
    expect(code).toMatch(/\.sheet-f \.pill:not\(:where\([^)]*\)\) \{[^}]*min-height:\s*48px;[^}]*background:\s*var\(--rh-ui-primary\)/);
    expect(code).toMatch(/\.pill\.ghost:not\(:where\([^)]*\)\) \{\s*background:\s*var\(--rh-ui-press\)/);
  });
  it("не перебивает раздел по весу: исключения кнопок в :where, у кнопок нет .rh2", () => {
    const pills = code.split("\n").filter((l) => /^:root/.test(l) && /\.pill/.test(l));
    expect(pills.length).toBeGreaterThan(3);
    for (const line of pills) {
      expect(line, line).not.toMatch(/\.rh2/);
      expect(line, line).not.toMatch(/:not\(:is\(/);
    }
  });
  it("запас под полоску iPhone у .sheet-f и .sheet-b не трогает (padding)", () => {
    expect(code).not.toMatch(/\.sheet-(f|b)\s*\{[^}]*padding/);
  });
});
