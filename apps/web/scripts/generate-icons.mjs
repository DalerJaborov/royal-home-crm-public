import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import sharp from "sharp";

/**
 * Иконки и экраны запуска для установленного приложения.
 *
 * ЗАЧЕМ ЭТО ВООБЩЕ ПОНАДОБИЛОСЬ. В манифесте и в index.html все иконки были одним
 * файлом icon.svg. Android с SVG в манифесте справляется через раз, а iOS формат
 * apple-touch-icon в SVG не поддерживает ВОВСЕ: при добавлении на домашний экран
 * iPhone рисует вместо логотипа уменьшенный скриншот страницы. То есть приложение,
 * которое человек установил, встречало его чужой картинкой — раньше, чем он успевал
 * что-то нажать (найдено при разборе мобильной версии 10.08.2026).
 *
 * ПОЧЕМУ СКРИПТОМ, А НЕ ФАЙЛАМИ В РЕПОЗИТОРИИ. Логотип живёт в одном месте —
 * public/icon.svg. Положи рядом восемь готовых PNG, и через месяц после смены
 * логотипа половина из них останется старой, причём заметит это только тот, кто
 * поставит приложение заново. Генерация из единственного источника такого расхождения
 * не допускает: `npm run icons` пересобирает всё.
 *
 * Запуск: npm run icons --workspace=apps/web
 */

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");
const brandDir = join(here, "..", "brand-src");
/**
 * Источники нового знака (28.11.2026, «облако»): светлая и тёмная плитки с золотыми
 * зданиями, лежат в apps/web/brand-src (не в public, чтобы не раздувать кэш), нарисованы в ChatGPT и вырезаны без скруглённых углов (iOS и Android
 * скругляют сами), и одноцветный силуэт для Android. icon.svg убран — из него
 * собиралась прежняя синяя иконка.
 */
const sourceLight = join(brandDir, "icon-light.png");
const sourceDark = join(brandDir, "icon-dark.png");
const sourceMono = join(brandDir, "icon-mono.svg");

/** Синий логотипа: им заливается экран запуска, чтобы старт не мигал белым. */
const BRAND = "#2B59FF";

/**
 * Обычные иконки. 180 — apple-touch-icon (единственный размер, который читает iOS),
 * 192 и 512 — минимум, который требует установка на Android.
 */
const ICON_SIZES = [180, 192, 512];

/**
 * Maskable-иконка: Android обрезает её под форму, принятую в системе (круг, капля,
 * квадрат со скруглением). Обрезается до 20% с каждой стороны, поэтому рисунок
 * ужимается до 60% холста — иначе система срежет крышу у дома на логотипе.
 */
const MASKABLE_SIZE = 512;
const MASKABLE_SAFE_RATIO = 0.66;
/** Обычные иконки: рисунок чуть меньше края, чтобы облако не упиралось в рамку. */
const ICON_FILL_RATIO = 0.9;

/**
 * Экраны запуска iOS. Без них при открытии с домашнего экрана секунду висит белый
 * прямоугольник — самое заметное отличие установленного PWA от настоящего приложения.
 * Размеры — в пикселях устройства (логические × плотность), поэтому «1179×2556», а
 * не «393×852»: iOS подбирает файл по точному совпадению, промах означает белый экран.
 *
 * Список покрывает ходовые iPhone последних лет; остальные получат ближайший по
 * медиавыражению или обычный белый старт — это не поломка, а отсутствие украшения.
 */
/**
 * Значки ярлыков быстрых действий — меню по долгому нажатию на иконку
 * приложения (manifest.shortcuts в vite.config.ts).
 *
 * Логотип для них не годится: четыре одинаковых значка в списке отличаются
 * только подписью, и меню перестаёт читаться взглядом — а ради взгляда оно и
 * заведено. Поэтому у каждого ярлыка свой пиктограмный знак на фирменном синем.
 *
 * Рисунки — контуры в сетке 24×24 (та же геометрия, что у lucide-react в самом
 * интерфейсе), увеличенные вдвое и положенные по центру холста 96×96: именно
 * такой размер просит Android, и он же прилично выглядит в меню Windows.
 */
const SHORTCUT_ICON_SIZE = 96;
const SHORTCUT_ICONS = [
  {
    name: "shortcut-property.png",
    glyph: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M9 22V12h6v10"/>',
  },
  {
    name: "shortcut-client.png",
    glyph:
      '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M22 11h-6"/>',
  },
  {
    name: "shortcut-calendar.png",
    glyph:
      '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/>',
  },
  {
    name: "shortcut-messages.png",
    glyph: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  },
];

const SPLASH_SCREENS = [
  { name: "splash-1179x2556.png", width: 1179, height: 2556 }, // iPhone 15/16
  { name: "splash-1290x2796.png", width: 1290, height: 2796 }, // iPhone 15/16 Pro Max
  { name: "splash-1170x2532.png", width: 1170, height: 2532 }, // iPhone 12/13/14
  { name: "splash-1284x2778.png", width: 1284, height: 2778 }, // iPhone 12/13/14 Pro Max
  { name: "splash-828x1792.png", width: 828, height: 1792 }, // iPhone XR/11
  { name: "splash-750x1334.png", width: 750, height: 1334 }, // iPhone SE
];

/** Рисунок по центру холста; поля закрашены им же, размытым и увеличенным, — шва нет. */
const PNG_OPTS = { palette: true, quality: 90, compressionLevel: 9, effort: 8 };

async function padded(file, size, ratio) {
  if (ratio >= 1) return sharp(file).resize(size, size).png().toBuffer();
  const inner = Math.round(size * ratio);
  const bg = await sharp(file).resize(size, size).blur(Math.max(8, size / 14)).png().toBuffer();
  const logo = await sharp(file).resize(inner, inner).png().toBuffer();
  const off = Math.round((size - inner) / 2);
  return sharp(bg).composite([{ input: logo, top: off, left: off }]).png().toBuffer();
}

/** Плитка со скруглением — для вкладки браузера и экрана запуска (iOS там углы не режет). */
async function rounded(file, size) {
  const mask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${Math.round(size * 0.225)}"/></svg>`
  );
  return sharp(file).resize(size, size).composite([{ input: mask, blend: "dest-in" }]).png().toBuffer();
}

async function renderIcons() {
  for (const size of ICON_SIZES) {
    await sharp(await padded(sourceLight, size, ICON_FILL_RATIO)).png(PNG_OPTS).toFile(join(publicDir, `icon-${size}.png`));
    console.log(`icon-${size}.png`);
  }
  for (const size of [192, 512]) {
    await sharp(await padded(sourceDark, size, ICON_FILL_RATIO)).png(PNG_OPTS).toFile(join(publicDir, `icon-dark-${size}.png`));
    console.log(`icon-dark-${size}.png`);
  }
  await sharp(await padded(sourceLight, MASKABLE_SIZE, MASKABLE_SAFE_RATIO)).png(PNG_OPTS).toFile(join(publicDir, "icon-maskable-512.png"));
  console.log("icon-maskable-512.png");
  // Вкладка браузера (29.11.2026): упрощённый знак brand-src/favicon.svg — без облака
  // и мелких деталей, светлая плитка читается и на светлой, и на тёмной вкладке.
  // Облачная иконка приложения на 16 px превращалась в пятно. Запасные форматы для
  // браузеров без SVG-favicon: png 16/32 и .ico (16+32+48, PNG внутри).
  const faviconSvg = join(here, "..", "brand-src", "favicon.svg");
  const lightSvg = await readFile(faviconSvg);
  await writeFile(join(publicDir, "favicon.svg"), lightSvg);
  // Тёмный вариант для PNG: правила из блока /*dark*/ дописываются в конец без @media.
  // Так тёмная плитка для запасных PNG берётся из того же источника, без второй копии цветов.
  const darkRules = /\/\*dark\*\/([\s\S]*?)\/\*\/dark\*\//.exec(lightSvg.toString("utf8"))[1];
  const darkSvg = Buffer.from(lightSvg.toString("utf8").replace("</style>", `${darkRules}</style>`));
  const fav = async (size, svg = lightSvg) => sharp(svg, { density: 96 * Math.ceil(512 / size) }).resize(size, size).png().toBuffer();
  // Поиск: Google берёт значок кратного 48 px, Яндекс — png 120x120 или svg.
  const favFiles = { "favicon-32.png": [32, lightSvg], "favicon-32-dark.png": [32, darkSvg], "favicon-16.png": [16, lightSvg], "favicon-48.png": [48, lightSvg], "favicon-96.png": [96, lightSvg], "favicon-120.png": [120, lightSvg], "favicon-192.png": [192, lightSvg] };
  for (const [name, [size, svg]] of Object.entries(favFiles)) await writeFile(join(publicDir, name), await fav(size, svg));
  const icoSizes = [16, 32, 48];
  const icoPngs = await Promise.all(icoSizes.map((s) => fav(s)));
  const head = Buffer.alloc(6 + 16 * icoSizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(icoSizes.length, 4);
  let offset = head.length;
  icoSizes.forEach((size, i) => {
    const e = 6 + 16 * i;
    head[e] = size;
    head[e + 1] = size;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(icoPngs[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += icoPngs[i].length;
  });
  await writeFile(join(publicDir, "favicon.ico"), Buffer.concat([head, ...icoPngs]));
  console.log("favicon.svg, favicon-{16,32,32-dark,48,96,120,192}.png, favicon.ico");
  // Одноцветный знак: Android красит его под обои (themed icons), а значок в строке
  // уведомлений рисуется белым по прозрачному.
  await sharp(sourceMono, { density: 384 }).resize(512, 512).png().toFile(join(publicDir, "icon-monochrome-512.png"));
  const white = (await readFile(sourceMono, "utf8")).replace(/currentColor/g, "#FFFFFF");
  await sharp(Buffer.from(white), { density: 384 }).resize(96, 96).png().toFile(join(publicDir, "icon-badge-96.png"));
  console.log("icon-monochrome-512.png, icon-badge-96.png");
}

async function renderShortcutIcons() {
  // Поля 24 с каждой стороны при рисунке 48×48: без них контур упирается в край
  // холста, а система ещё и скругляет угол — срезало бы крышу и края конверта.
  const svg = (glyph) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SHORTCUT_ICON_SIZE}" height="${SHORTCUT_ICON_SIZE}" viewBox="0 0 ${SHORTCUT_ICON_SIZE} ${SHORTCUT_ICON_SIZE}">` +
    `<rect width="${SHORTCUT_ICON_SIZE}" height="${SHORTCUT_ICON_SIZE}" rx="22" fill="${BRAND}"/>` +
    `<g transform="translate(24 24) scale(2)" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${glyph}</g>` +
    `</svg>`;

  for (const icon of SHORTCUT_ICONS) {
    await sharp(Buffer.from(svg(icon.glyph))).png().toFile(join(publicDir, icon.name));
    console.log(icon.name);
  }
}

/**
 * Экраны запуска iPhone рисуются из того же блока `boot-splash` в index.html, который
 * показывается внутри приложения (кадр без анимации), поэтому системная картинка и
 * анимация совпадают до пикселя. Рендер идёт в настоящем Chromium: шрифт и вёрстка те же.
 */
async function renderSplashScreens() {
  const html = await readFile(join(here, "..", "index.html"), "utf8");
  const block = html.match(/<!-- boot-splash:start -->([\s\S]*?)<!-- boot-splash:end -->/);
  if (!block) throw new Error("В index.html нет блока boot-splash");
  const style = block[1].match(/<style>[\s\S]*?<\/style>/)[0];
  const inline = async (file) => `data:image/png;base64,${(await readFile(join(publicDir, file))).toString("base64")}`;
  const markup = block[1]
    .match(/<div id="boot"[\s\S]*?(?=\s*<script>)/)[0]
    .replace('id="boot"', 'id="boot" class="still"')
    .replace('src="/icon-192.png"', `src="${await inline("icon-192.png")}"`)
    .replace('src="/icon-dark-192.png"', `src="${await inline("icon-dark-192.png")}"`);
  const font = (await readFile(join(publicDir, "fonts", "onest-latin.woff2"))).toString("base64");
  const page = (theme) =>
    `<!doctype html><html data-boot="1" data-theme="${theme}"><head><meta charset="utf-8"><style>` +
    `@font-face{font-family:Onest;font-weight:100 900;src:url(data:font/woff2;base64,${font}) format("woff2")}` +
    `html,body{margin:0}</style>${style}</head><body>${markup}</body></html>`;

  const browser = await chromium.launch();
  try {
    for (const screen of SPLASH_SCREENS) {
      const ratio = screen.width <= 828 ? 2 : 3;
      const tab = await browser.newPage({
        viewport: { width: screen.width / ratio, height: screen.height / ratio },
        deviceScaleFactor: ratio,
      });
      for (const [prefix, theme] of [
        ["splash", "royal-home-2026-light"],
        ["splash-dark", "royal-home-2026-night"],
      ]) {
        await tab.setContent(page(theme));
        await tab.evaluate(() => document.fonts.ready);
        const shot = await tab.screenshot({ type: "png" });
        const name = screen.name.replace("splash-", `${prefix}-`);
        await sharp(shot).png(PNG_OPTS).toFile(join(publicDir, name));
        console.log(name);
      }
      await tab.close();
    }
  } finally {
    await browser.close();
  }
}

/**
 * Теги <link rel="apple-touch-startup-image"> — их шесть штук с длинными
 * медиавыражениями, и держать их в index.html руками означает однажды разойтись со
 * списком выше. Печатаем готовый блок: если список экранов изменится, скрипт покажет,
 * что вставить.
 */
function printSplashLinks() {
  console.log("\nТеги для index.html (если список экранов менялся):");
  for (const s of SPLASH_SCREENS) {
    const ratio = s.width <= 828 ? 2 : 3;
    const w = Math.round(s.width / ratio);
    const h = Math.round(s.height / ratio);
    const media = `(device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${ratio})`;
    console.log(`<link rel="apple-touch-startup-image" href="/${s.name}" media="${media} and (prefers-color-scheme: light)" />`);
    console.log(`<link rel="apple-touch-startup-image" href="/${s.name.replace("splash-", "splash-dark-")}" media="${media} and (prefers-color-scheme: dark)" />`);
  }
}

await mkdir(publicDir, { recursive: true });
await renderIcons();
await renderShortcutIcons();
await renderSplashScreens();
printSplashLinks();
await writeFile(
  join(publicDir, "icons-generated.txt"),
  // Отметка о том, чем и из чего собрано: иначе через полгода непонятно, можно ли
  // править эти PNG руками (нельзя — их перезапишет следующий запуск скрипта).
  "Файлы icon-*.png, favicon-*.png, shortcut-*.png и splash-*.png собраны scripts/generate-icons.mjs.\n" +
    "Руками не править — пересоберутся. icon-* и splash-* берут рисунок из icon.svg,\n" +
    "значки ярлыков заданы контурами в самом скрипте (SHORTCUT_ICONS).\n" +
    "Пересборка: `npm run icons --workspace=apps/web`.\n"
);
console.log("\nГотово.");
