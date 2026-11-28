import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DARK_BELOW, LIGHT_ABOVE, over, parseCssColor, relativeLuminance, toneFromLuminance, toneFromStack } from "../navTone";

/**
 * Нижняя капсула телефона перекрашивается по фону под ней (28.11.2026, «как на apple.com»).
 * Сторож держит две вещи: формулу (яркость, порог с гистерезисом, выборка по стопке элементов) и
 * правила CSS (переход, стекло только на капсуле, сплошной фон без прозрачности, без анимации
 * по системной настройке, контраст подписи не ниже 4.5:1 на обеих палитрах в худшем случае).
 */
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const css = fs.readFileSync(path.join(SRC, "theme-2026-clean-nav-tone.css"), "utf8");

describe("яркость и порог", () => {
  it("белый и чёрный — края шкалы", () => {
    expect(relativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
    expect(relativeLuminance({ r: 0, g: 0, b: 0 })).toBeCloseTo(0, 5);
  });

  it("разбирает rgb, rgba, пробельный синтаксис и hex", () => {
    expect(parseCssColor("rgb(24, 28, 36)")).toEqual({ r: 24, g: 28, b: 36, a: 1 });
    expect(parseCssColor("rgba(0, 0, 0, 0)")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseCssColor("rgb(255 255 255 / .72)")?.a).toBeCloseTo(0.72);
    expect(parseCssColor("#1d5fe0")).toEqual({ r: 29, g: 95, b: 224, a: 1 });
    expect(parseCssColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor("oklch(.5 .1 200)")).toBeNull();
    expect(parseCssColor("")).toBeNull();
  });

  it("светлое — light, тёмное и цветное — dark", () => {
    expect(toneFromLuminance(relativeLuminance({ r: 255, g: 255, b: 255 }), null)).toBe("light");
    expect(toneFromLuminance(relativeLuminance({ r: 238, g: 240, b: 244 }), null)).toBe("light");
    expect(toneFromLuminance(relativeLuminance({ r: 14, g: 15, b: 18 }), null)).toBe("dark");
    expect(toneFromLuminance(relativeLuminance({ r: 29, g: 95, b: 224 }), null)).toBe("dark"); // акцент приложения
  });

  it("гистерезис: между порогами тон не меняется, за порогом — меняется", () => {
    const mid = (DARK_BELOW + LIGHT_ABOVE) / 2;
    expect(DARK_BELOW).toBeLessThan(LIGHT_ABOVE);
    expect(toneFromLuminance(mid, "dark")).toBe("dark");
    expect(toneFromLuminance(mid, "light")).toBe("light");
    expect(toneFromLuminance(LIGHT_ABOVE + 0.01, "dark")).toBe("light");
    expect(toneFromLuminance(DARK_BELOW - 0.01, "light")).toBe("dark");
  });
});

/** Элемент-заглушка: тесту нужны только метка и цвет фона, jsdom здесь не нужен. */
function fake(bg: string, mark?: string): Element {
  return { getAttribute: (n: string) => (n === "data-nav-tone" ? (mark ?? null) : null), contains: () => false, __bg: bg } as unknown as Element;
}
const win = { getComputedStyle: (el: Element) => ({ backgroundColor: (el as unknown as { __bg: string }).__bg }) } as unknown as Window;

describe("тон по стопке элементов под капсулой", () => {
  it("берёт первый сплошной фон сверху вниз", () => {
    expect(toneFromStack([fake("rgba(0, 0, 0, 0)"), fake("rgb(20, 22, 28)"), fake("rgb(255, 255, 255)")], win)).toBe("dark");
    expect(toneFromStack([fake("rgb(255, 255, 255)"), fake("rgb(20, 22, 28)")], win)).toBe("light");
  });

  it("явная метка секции сильнее вычисленного цвета", () => {
    expect(toneFromStack([fake("rgba(0, 0, 0, 0)", "dark"), fake("rgb(255, 255, 255)")], win)).toBe("dark");
    expect(toneFromStack([fake("rgb(0, 0, 0)", "light")], win)).toBe("light");
  });

  it("полупрозрачные слои смешиваются, а не берётся только верхний", () => {
    // 45% чёрного поверх белого — серый 140, L ≈ 0.26: между порогами, решает прежний тон.
    expect(toneFromStack([fake("rgba(0, 0, 0, .45)"), fake("rgb(255, 255, 255)")], win, { prev: "light" })).toBe("light");
    expect(toneFromStack([fake("rgba(0, 0, 0, .45)"), fake("rgb(255, 255, 255)")], win, { prev: "dark" })).toBe("dark");
    // 90% чёрного поверх белого — явно тёмный.
    expect(toneFromStack([fake("rgba(0, 0, 0, .9)"), fake("rgb(255, 255, 255)")], win)).toBe("dark");
  });

  it("ничего не нашли: цвет страницы, а без него — светлый", () => {
    expect(toneFromStack([fake("rgba(0, 0, 0, 0)")], win, { fallbackColor: "#0b0d12" })).toBe("dark");
    expect(toneFromStack([fake("rgba(0, 0, 0, 0)")], win)).toBe("light");
    expect(toneFromStack([], win, { fallbackColor: "" })).toBe("light");
  });

  it("собственные элементы капсулы пропускаются", () => {
    const nav = fake("rgb(24, 28, 36)");
    const inner = fake("rgb(24, 28, 36)");
    (nav as unknown as { contains: (e: Element) => boolean }).contains = (e) => e === inner;
    expect(toneFromStack([nav, inner, fake("rgb(255, 255, 255)")], win, { ignore: nav })).toBe("light");
  });
});

function blockOf(source: string, needle: string): string {
  const at = source.indexOf(needle);
  expect(at, `правило «${needle}» не найдено`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf("{", at);
  return source.slice(open + 1, source.indexOf("}", open));
}

describe("правила CSS капсулы", () => {
  const nav = ':root[data-ui-look="royal"][data-mobile-ux] nav[data-bottomnav]';

  it("две палитры по заданным цветам", () => {
    expect(blockOf(css, `${nav}[data-nav-tone="light"] {`)).toMatch(/--rh-ui-nav-bg:\s*rgb\(255 255 255 \/ \.72\)/);
    expect(blockOf(css, `${nav}[data-nav-tone="dark"] {`)).toMatch(/--rh-ui-nav-bg:\s*rgb\(24 28 36 \/ \.62\)/);
  });

  it("переход 200–280 мс с кривой .2,.8,.2,1 на капсуле и вкладках", () => {
    const t = blockOf(css, `${nav}[data-nav-tone] {\n  transition`);
    expect(t).toContain("cubic-bezier(.2, .8, .2, 1)");
    const ms = [...t.matchAll(/\.(\d+)s cubic/g)].map((m) => Number(`0.${m[1]}`) * 1000);
    expect(ms.length).toBeGreaterThan(0);
    for (const v of ms) expect(v).toBeGreaterThanOrEqual(200), expect(v).toBeLessThanOrEqual(280);
    expect(t).toContain("!important"); // «чистая» оболочка гасит переходы своим !important
  });

  it("размытие 20px + насыщенность 160% только у капсулы, не у страницы", () => {
    expect(css).toMatch(/backdrop-filter:\s*blur\(20px\) saturate\(160%\)/);
    for (const m of css.matchAll(/backdrop-filter:[^;]*blur/g)) {
      const head = css.slice(0, m.index).split("{").slice(-2, -1)[0] ?? "";
      expect(head).toContain("nav[data-bottomnav]");
    }
  });

  it("prefers-reduced-motion гасит переход, prefers-reduced-transparency и «Эффект стекла» дают сплошной фон", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*transition:\s*none !important/);
    expect(css).toMatch(/@media \(prefers-reduced-transparency: reduce\)[\s\S]*background:\s*var\(--rh-ui-nav-solid\)/);
    expect(css).toMatch(/\.fx-no-glass nav\[data-bottomnav\]\[data-nav-tone\] \{[^}]*background:\s*var\(--rh-ui-nav-solid\)/);
  });

  it("не трогает раскладку: ни размеров, ни отступов, ни позиции", () => {
    expect(css).not.toMatch(/\b(width|height|padding|margin|position|bottom|left|right|top|display)\s*:/);
  });

  it("подпись читается: контраст не ниже 4.5:1 на обеих палитрах даже в худшем случае под стеклом", () => {
    const pal = (tone: "light" | "dark") => {
      const b = blockOf(css, `${nav}[data-nav-tone="${tone}"] {`);
      const get = (name: string) => parseCssColor(new RegExp(`${name}:\\s*([^;]+);`).exec(b)![1].replace(/\/\s*\./, "/ 0.").trim())!;
      return { bg: get("--rh-ui-nav-bg"), fg: get("--rh-ui-nav-fg"), onFg: get("--rh-ui-nav-on-fg") };
    };
    const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    for (const tone of ["light", "dark"] as const) {
      const { bg, fg, onFg } = pal(tone);
      // Под стеклом бывает что угодно, в том числе противоположный по яркости фон (до смены тона).
      for (const under of [{ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }]) {
        const glass = over(bg, under);
        const lg = relativeLuminance(glass);
        const text = over(fg, glass);
        expect(contrast(lg, relativeLuminance(text)), `${tone} на ${under.r}`).toBeGreaterThanOrEqual(4.5);
        void onFg;
      }
    }
  });

  it("подключён в index.css", () => {
    expect(fs.readFileSync(path.join(SRC, "index.css"), "utf8")).toContain("theme-2026-clean-nav-tone.css");
  });
});
