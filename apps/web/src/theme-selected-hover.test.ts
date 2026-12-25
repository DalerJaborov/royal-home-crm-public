import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ВЫБРАННАЯ КНОПКА ПОД МЫШЬЮ ОСТАЁТСЯ ЧИТАЕМОЙ (25.12.2026).
 *
 * У выбранной вкладки свой фон и свой цвет текста. Правило наведения на ту же кнопку без оговорки «кроме
 * выбранной» весит больше и меняет только текст: чёрный по чёрному. Правило наведения, которое красит текст,
 * обязано исключать выбранную: `:not([aria-selected="true"])` или `:not([aria-pressed="true"])`.
 */
const SELECTED = /\[aria-(?:selected|pressed)=["']?true["']?\]/;
const textColor = (body: string) => /(?:^|[;\s])color\s*:\s*([^;}]+)/.exec(body)?.[1]?.trim();
const withoutNot = (s: string) => s.replace(/:not\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "");
/** Кнопка без состояний: по ней узнаём, что два правила про одно и то же. */
const base = (s: string) => withoutNot(s).replace(/:hover/g, "").replace(new RegExp(SELECTED, "g"), "").replace(/\s+/g, " ").trim();
const weight = (s: string) => (s.match(/\.[\w-]+|\[[^\]]+\]|:(?:root|hover|focus-visible|focus|active|disabled|first-child|last-child)/g) ?? []).length;

function splitSelectors(list: string): string[] {
  const out: string[] = []; let depth = 0, cur = "";
  for (const ch of list) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  return [...out, cur.trim()].filter(Boolean);
}

export function unreadableHovers(css: string): string[] {
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .flatMap((m, order) => { const color = textColor(m[2]!); return color ? splitSelectors(m[1]!).map((selector) => ({ selector, order, color })) : []; });
  const selected = rules.filter((r) => SELECTED.test(withoutNot(r.selector)));
  return rules
    .filter((r) => r.selector.includes(":hover") && !SELECTED.test(r.selector))
    .filter((hover) => selected.some((s) => !s.selector.includes(":hover") && s.color !== hover.color && base(s.selector) === base(hover.selector)
      && (weight(hover.selector) > weight(s.selector) || (weight(hover.selector) === weight(s.selector) && hover.order > s.order))
      && !selected.some((h) => h.selector.includes(":hover") && base(h.selector) === base(hover.selector))))
    .map((r) => r.selector);
}

describe("наведение не гасит выбранную вкладку", () => {
  it("правило распознаётся: без оговорки ошибка, с оговоркой нет", () => {
    const on = `.t button[aria-selected="true"]{background:#111;color:#fff}`;
    expect(unreadableHovers(`${on} .t button:not(:disabled):hover{color:#111}`)).toHaveLength(1);
    expect(unreadableHovers(`${on} .t button:not([aria-selected="true"]):hover{color:#111}`)).toEqual([]);
    expect(unreadableHovers(`${on} .t button:hover{background:#eee}`)).toEqual([]);
  });

  const src = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(src).filter((f) => f.endsWith(".css"));
  it.each(files)("%s", (file) => {
    expect(unreadableHovers(readFileSync(join(src, file), "utf8"))).toEqual([]);
  });
});
