/**
 * ЛЕНИВЫЕ СЛОИ «НОВОГО ВИДА» (30.11.2026, скорость первого открытия).
 *
 * Слой пачки `theme-look-royal-<пачка>.css` действует только под меткой своего
 * раздела `[data-ry-section="<пачка>"]` (сторож theme-look-royal.test.ts). Слои из
 * списка ниже не подключены в index.css: их импортирует сам модуль, который ставит
 * метку (страница раздела, ControlRoot, MarketingSection, CallWindow, AdminRoot), через
 * обёртку look-lazy/<пачка>.css, и CSS едет ссылкой вместе с ленивым чанком экрана —
 * ПОСЛЕ общего файла. Первое открытие («Сегодня», вход) их не ждёт.
 *
 * Почему вид не меняется: правило слоя действует только внутри своей метки, поэтому
 * переезд в конец каскада меняет исход только там, где у того же элемента есть
 * соперник РАВНОЙ специфичности из стартового CSS, стоявший раньше ниже слоя. Таких
 * пар нет, кроме вложенных меток (сверка правил сборки до/после, 30.11.2026, журнал
 * docs/journal/2026-11-30-split-css-icons.md). Вложенности, которые есть в коде, идут
 * в ту же сторону, что и прежний порядок: admin внутри team («Состояние функций» в
 * Настройках) — admin и раньше стоял ниже team; objects внутри analytics («Подготовка
 * объектов») — не делят правил одного элемента.
 *
 * Не ленивые и почему: team (меню профиля в шапке), home/home2/director («Сегодня»),
 * records (экран «Восстанавливаем вход» в LoginSessionGate стоит до всего приложения).
 *
 * Ловушка, ради которой здесь есть проверка сборки: если модуль со слоем попадёт в
 * НЕленивый граф (его статически импортирует оболочка или «Сегодня»), Vite поставит
 * слой В НАЧАЛО общего CSS — до темы, — и при равной специфичности он проиграет
 * правилам, которым раньше не проигрывал. Тогда слой надо вернуть в index.css на
 * его место, а не терпеть. Проверку делает плагин в vite.config.ts.
 */
export const LAZY_LOOK_SECTIONS = [
  "admin",
  "analytics",
  "calendar",
  "calls",
  "chats",
  "clients",
  "control",
  "deals",
  "marketing",
  "money",
  "objects",
  "wizard",
] as const;

/** Метки ленивых слоёв, которые нашлись в CSS (стартовом — значит, ошибка сборки). */
export function lazyLookSectionsIn(css: string): string[] {
  const found = new Set<string>();
  for (const m of css.matchAll(/data-ry-section=["']?([\w-]+)/g)) {
    if ((LAZY_LOOK_SECTIONS as readonly string[]).includes(m[1])) found.add(m[1]);
  }
  return [...found].sort();
}

type BundleItem =
  | { type: "chunk"; isEntry: boolean; imports: string[]; viteMetadata?: { importedCss: Set<string> } }
  | { type: "asset"; source: string | Uint8Array };

/** CSS-файлы, которые грузит старт: входной чанк и всё, что он тянет статически. */
export function eagerCssFiles(bundle: Record<string, BundleItem>): string[] {
  const seen = new Set<string>();
  const queue = Object.entries(bundle).filter(([, item]) => item.type === "chunk" && item.isEntry).map(([name]) => name);
  const css = new Set<string>();
  while (queue.length) {
    const name = queue.shift() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    const item = bundle[name];
    if (!item || item.type !== "chunk") continue;
    for (const file of item.viteMetadata?.importedCss ?? []) css.add(file);
    queue.push(...item.imports);
  }
  return [...css];
}
