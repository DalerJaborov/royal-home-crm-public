import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * ШАПКА И БОКОВОЕ МЕНЮ — МАТОВОЕ СТЕКЛО (владелец 06.12.2026, пачка B, theme-look-royal-glass.css).
 *
 * Ловушка, ради которой этот сторож: backdrop-filter на самом .clean-header делает его содержащим
 * блоком для position: fixed потомков — боковое меню (.clean-tabs) и бренд уехали бы внутрь шапки.
 * Поэтому фильтр живёт ТОЛЬКО на псевдоэлементах (::before шапки и ::before оболочки), а запасные
 * режимы (нет поддержки, «меньше прозрачности», тумблер, повышенная контрастность) обязательны.
 */
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const glass = strip(readFileSync(new URL("./theme-look-royal-glass.css", import.meta.url), "utf8"));
const base = strip(readFileSync(new URL("./theme-look-royal.css", import.meta.url), "utf8"));
const shellSource = readFileSync(new URL("./components/clean/CleanShell.tsx", import.meta.url), "utf8");
const prefsSource = readFileSync(new URL("./store/uiPrefs.ts", import.meta.url), "utf8");

/** Правила («селектор» → тело) файла; @media/@supports прозрачны. */
function rules(css: string): { selector: string; body: string }[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }))
    .filter((r) => !r.selector.startsWith("@"));
}
/** Настоящий фильтр (не `none`): значение читаем целиком, а не заглядываем вперёд. */
const hasFilter = (body: string) => [...body.matchAll(/(?:^|[;\s])(?:-webkit-)?backdrop-filter\s*:\s*([^;]+)/g)].some((m) => m[1].trim() !== "none");

describe("шапка и меню: стекло только на псевдоэлементах", () => {
  it("ни одно правило с настоящим backdrop-filter не стоит на .clean-header, .clean-tabs, .clean-brand или оболочке", () => {
    for (const file of [glass, base]) {
      for (const r of rules(file).filter((x) => hasFilter(x.body))) {
        for (const s of r.selector.split(",").map((part) => part.trim())) {
          const isPseudo = /::(before|after)\s*$/.test(s);
          const isCapsule = /nav\[data-bottomnav\]/.test(s); // нижняя капсула и рейка: fixed-потомков нет
          if (/\.clean-(header|tabs|brand|frame)\b/.test(s) || /\.app-shell\.clean-shell\s*$/.test(s)) {
            expect(isPseudo, `фильтр на элементе, а не на псевдоэлементе: ${s}`).toBe(true);
          } else expect(isCapsule || isPseudo, s).toBe(true);
        }
      }
    }
  });

  it("сторож ловит поломку: фильтр на самом .clean-header (проверен внесением)", () => {
    const broken = `${glass}\n:root[data-ui-look="royal"] .clean-header { backdrop-filter: blur(20px); }`;
    const bad = rules(broken).filter((x) => hasFilter(x.body)).flatMap((r) => r.selector.split(",").map((p) => p.trim()))
      .filter((s) => /\.clean-header\b/.test(s) && !/::(before|after)\s*$/.test(s));
    expect(bad).toEqual([":root[data-ui-look=\"royal\"] .clean-header"]);
  });

  it("прежний backdrop-filter из theme-2026-clean.css (820+) на самом .clean-header перебит на none во всех ширинах", () => {
    const legacy = readFileSync(new URL("./theme-2026-clean.css", import.meta.url), "utf8");
    // Если в прежнем файле фильтр на .clean-header ещё есть, то общее правило без медиазапроса его обязано гасить.
    const legacyHasFilter = /\.clean-shell \.clean-header\s*\{[^}]*backdrop-filter\s*:\s*(?!none)/.test(legacy);
    const header = rules(glass).filter((r) => /\.clean-header$/.test(r.selector)).map((r) => r.body).join("\n");
    if (legacyHasFilter) expect(header).toMatch(/(?:^|[;\s])backdrop-filter:\s*none/);
    expect(header).toMatch(/-webkit-backdrop-filter:\s*none/);
  });

  it("телефон и планшет: без стекла полоса шапки — фон страницы, старая линия ::after скрыта (одна граница)", () => {
    expect(glass).toMatch(/--rh-ui-glass-fill-bar:\s*var\(--rh-ui-bg\)/);
    const bar = rules(glass).find((r) => /\.clean-header::before$/.test(r.selector) && /glass-fill-bar/.test(r.body));
    expect(bar, "::before шапки берёт --rh-ui-glass-fill-bar").toBeTruthy();
    const hidden = rules(glass).find((r) => /\.clean-header::after$/.test(r.selector) && /display:\s*none/.test(r.body));
    expect(hidden).toBeTruthy();
    expect(glass).toMatch(/@media \(max-width: 1023\.98px\)\s*\{[^@]*clean-header::after\s*\{\s*display:\s*none/);
  });

  it("стекло рисуют именно ::before шапки и ::before оболочки", () => {
    const filtered = rules(glass).filter((r) => /backdrop-filter:\s*var\(--rh-ui-glass-blur\)/.test(r.body)).map((r) => r.selector);
    expect(filtered.some((s) => /\.clean-header::before$/.test(s))).toBe(true);
    expect(filtered.some((s) => /\.app-shell\.clean-shell::before$/.test(s))).toBe(true);
  });

  it("сам .clean-header прозрачный, а панель меню — fixed под бренд и вкладки", () => {
    const header = rules(glass).filter((r) => /\.clean-header$/.test(r.selector)).map((r) => r.body).join("\n");
    expect(header).toMatch(/background:\s*transparent/);
    const panel = rules(glass).find((r) => /\.app-shell\.clean-shell::before$/.test(r.selector))!.body;
    expect(panel).toMatch(/position:\s*fixed/);
    expect(panel).toMatch(/z-index:\s*30\b/);
    expect(panel).toMatch(/border-radius:\s*var\(--rh-r-lg\)/);
  });

  it("прежний запрет «никакого backdrop-filter» в основе заменён ссылкой на решение 06.12.2026", () => {
    const raw = readFileSync(new URL("./theme-look-royal.css", import.meta.url), "utf8");
    expect(raw).not.toMatch(/Никакого backdrop-filter: шапка во всю ширину/);
    expect(raw).toMatch(/theme-look-royal-glass\.css/);
  });
});

describe("шапка и меню: запасные режимы", () => {
  it("по умолчанию материал сплошной, стекло включает только @supports", () => {
    const root = rules(glass).filter((r) => r.selector === ':root[data-ui-look="royal"]').map((r) => r.body);
    expect(root.some((b) => b.includes("--rh-ui-glass-fill: var(--rh-ui-card)") && /--rh-ui-glass-blur:\s*none/.test(b))).toBe(true);
    expect(glass).toMatch(/@supports \(\(-webkit-backdrop-filter: blur\(1px\)\) or \(backdrop-filter: blur\(1px\)\)\)\s*\{\s*:root\[data-ui-look="royal"\]\s*\{[^}]*--rh-ui-glass-blur:\s*var\(--rh-ui-glass-filter\)/);
  });
  it("«меньше прозрачности» (системная настройка) и тумблер «Эффект стекла» возвращают сплошной", () => {
    expect(glass).toMatch(/@media \(prefers-reduced-transparency: reduce\)\s*\{\s*:root\[data-ui-look="royal"\]\s*\{[^}]*--rh-ui-glass-fill:\s*var\(--rh-ui-card\);[^}]*--rh-ui-glass-blur:\s*none/);
    expect(glass).toMatch(/:root\[data-ui-look="royal"\]\.fx-no-glass\s*\{[^}]*--rh-ui-glass-fill:\s*var\(--rh-ui-card\);[^}]*--rh-ui-glass-blur:\s*none/);
  });
  it("повышенная контрастность — сплошной с кольцом", () => {
    expect(glass).toMatch(/@media \(prefers-contrast: more\)\s*\{\s*:root\[data-ui-look="royal"\]\s*\{[^}]*--rh-ui-glass-blur:\s*none;[^}]*--rh-ui-glass-line:\s*var\(--rh-ui-ring\)/);
  });
  it("запасные режимы стоят ПОСЛЕ @supports: иначе включённое стекло перебило бы запрет", () => {
    const supports = glass.indexOf("@supports");
    expect(glass.indexOf("prefers-reduced-transparency")).toBeGreaterThan(supports);
    expect(glass.indexOf(".fx-no-glass")).toBeGreaterThan(supports);
    expect(glass.indexOf("prefers-contrast")).toBeGreaterThan(supports);
  });
  it("токены дня и ночи заданы, ночь — тёмное стекло", () => {
    expect(base).toMatch(/--rh-ui-glass-bg:\s*rgba\(255, 255, 255, \.66\)/);
    expect(base).toMatch(/\[data-theme="royal-home-2026-night"\]\s*\{[^}]*--rh-ui-glass-bg:\s*rgba\(22, 25, 32, \.66\)/);
  });
  it("на прокрутке ничего не анимируется и will-change не ставится", () => {
    expect(glass).not.toMatch(/will-change|animation\s*:|transition\s*:/);
  });
  it("слабое устройство: умолчание «Эффекта стекла» учитывает deviceMemory ≤ 4 ГБ (только Chromium, проверка типа)", () => {
    expect(prefsSource).toMatch(/deviceMemory/);
    expect(prefsSource).toMatch(/typeof memory === "number" && memory <= 4/);
  });
});

describe("«Ещё» в боковом меню: точка вместо суммы «99+»", () => {
  const more = shellSource.slice(shellSource.indexOf("function RoyalNavMore"), shellSource.indexOf("export function CleanShell"));
  it("свёрнутая «Ещё» не складывает чужие счётчики в число", () => {
    expect(more.length).toBeGreaterThan(200);
    expect(more).not.toMatch(/99\+/);
    expect(more).not.toMatch(/unread/);
    expect(more).toMatch(/!open && lit\.length > 0 && <NavDot sources=\{lit\} \/>/);
  });
  it("точка называет разделы словами для чтения с экрана, а значок — класс .ry-nav-dot 8 px", () => {
    expect(shellSource).toMatch(/Есть новое: \{sources\.join\(", "\)\}/);
    expect(glass).toMatch(/\.ry-nav-dot\s*\{[^}]*width:\s*8px;\s*height:\s*8px/);
  });
});
