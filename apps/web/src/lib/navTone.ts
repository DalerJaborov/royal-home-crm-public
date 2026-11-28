/**
 * Тон фона под нижней капсулой меню телефона (28.11.2026, «как на apple.com»): под стеклом
 * проезжают светлые карточки, тёмные секции и цветные блоки, и капсула перекрашивается под них
 * (CSS — theme-2026-clean-nav-tone.css, атрибут `data-nav-tone` на `nav[data-bottomnav]`).
 *
 * Здесь только чистая часть: разбор цвета, яркость по WCAG, порог с гистерезисом и выборка тона
 * по стопке элементов. Хук-наблюдатель — hooks/useNavTone.ts. Секция может сказать тон сама:
 * `data-nav-tone="dark|light"` — это сильнее вычисления (фото, градиенты и картинки цвета не
 * отдают, считать по ним нельзя).
 */
export type NavTone = "light" | "dark";

/** Ниже — фон считается тёмным; выше `LIGHT_ABOVE` — светлым; между ними тон не меняется (гистерезис). */
export const DARK_BELOW = 0.22;
export const LIGHT_ABOVE = 0.34;

type Rgb = { r: number; g: number; b: number };
type Rgba = Rgb & { a: number };

/** `rgb(…)`, `rgba(…)` (запятые и пробельный синтаксис), `#rgb`/`#rrggbb`; всё остальное — null. */
export function parseCssColor(input: string | null | undefined): Rgba | null {
  if (!input) return null;
  const s = input.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split("").map((c) => c + c).join("") : hex[1];
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!fn) return null;
  const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const chan = (p: string) => (p.endsWith("%") ? (parseFloat(p) / 100) * 255 : parseFloat(p));
  const r = chan(parts[0]);
  const g = chan(parts[1]);
  const b = chan(parts[2]);
  const a = parts[3] === undefined ? 1 : parts[3].endsWith("%") ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
  if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
  return { r, g, b, a: Math.min(1, Math.max(0, a)) };
}

/** Относительная яркость по WCAG 2.x, 0 (чёрный) … 1 (белый). */
export function relativeLuminance({ r, g, b }: Rgb): number {
  const lin = (v: number) => {
    const c = Math.min(255, Math.max(0, v)) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Тон по яркости; в зоне между порогами остаётся прежний, чтобы тон не мигал на средне-серых фонах. */
export function toneFromLuminance(lum: number, prev: NavTone | null): NavTone {
  if (lum < DARK_BELOW) return "dark";
  if (lum > LIGHT_ABOVE) return "light";
  return prev ?? (lum < (DARK_BELOW + LIGHT_ABOVE) / 2 ? "dark" : "light");
}

/** Слой поверх нижележащего цвета (обычное альфа-смешивание). */
export function over(top: Rgba, below: Rgb): Rgb {
  return {
    r: top.r * top.a + below.r * (1 - top.a),
    g: top.g * top.a + below.g * (1 - top.a),
    b: top.b * top.a + below.b * (1 - top.a),
  };
}

const isTone = (v: string | null): v is NavTone => v === "light" || v === "dark";

/**
 * Тон фона по стопке элементов под точкой (сверху вниз, как отдаёт `elementsFromPoint`).
 * Собственные элементы капсулы пропускаются. Явная метка секции — сразу ответ; иначе копим
 * полупрозрачные слои фона, пока не наберётся почти сплошной цвет; картинки и `background-image`
 * не читаются. Не набралось — подмешиваем `fallbackColor` (цвет страницы), под ним — белый.
 */
export function toneFromStack(
  stack: readonly Element[],
  win: Window,
  opts: { ignore?: Element | null; prev?: NavTone | null; fallbackColor?: string | null } = {},
): NavTone {
  const layers: Rgba[] = [];
  let covered = 0;
  for (const el of stack) {
    if (opts.ignore && (el === opts.ignore || opts.ignore.contains(el))) continue;
    const mark = el.getAttribute("data-nav-tone");
    if (isTone(mark)) return mark;
    const col = parseCssColor(win.getComputedStyle(el).backgroundColor);
    if (!col || col.a <= 0) continue;
    layers.push(col);
    covered = 1 - (1 - covered) * (1 - col.a);
    if (covered >= 0.96) break;
  }
  let base: Rgb = { r: 255, g: 255, b: 255 };
  if (covered < 0.96) {
    const page = parseCssColor(opts.fallbackColor);
    if (page && page.a > 0) base = over(page, base);
  }
  for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
  return toneFromLuminance(relativeLuminance(base), opts.prev ?? null);
}
