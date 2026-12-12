/**
 * Сборка PDF воронки Royal Home: «Проверка квартиры перед покупкой» + юридическая
 * часть + страница о компании, одним файлом.
 *
 *   node docs/lead-magnets/build-checklist-pdf.mjs              # оба языка (ru и tj)
 *   node docs/lead-magnets/build-checklist-pdf.mjs --lang=tj    # один язык
 *
 * Текст лежит отдельно (checklist-apartment.data.js), вёрстка — здесь. Правка
 * формулировок не требует трогать разметку, а пересборка PDF — одна команда.
 *
 * ДВЕ ВЕЩИ, БЕЗ КОТОРЫХ ФАЙЛ СОБИРАЕТСЯ РАЗНЫМ НА РАЗНЫХ МАШИНАХ:
 *  1. Шрифт (Onest, есть кириллица с таджикскими буквами) вшит в HTML base64-строкой. Иначе Chromium подставит системный.
 *  2. Страницы НАРЕЗАЮТСЯ ЗДЕСЬ, а не отдаются на волю переноса: у каждого блока
 *     свой предел пунктов на страницу. Автоматический перенос рвал карточки
 *     посередине и оставлял пустые листы между разделами.
 *
 * Иллюстрации — собственная векторная графика (SVG в разметке): растровых картинок
 * в файле нет вовсе, поэтому PDF весит мегабайты, а не десятки мегабайт, и
 * проходит в директ Instagram (там предел 25 МБ).
 */
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import * as DATA_RU from "./checklist-apartment.data.js";
import * as DATA_TJ from "./checklist-apartment.data.tj.js";
import { UI } from "./checklist-ui.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FONT_DIR = process.env.RH_FONT_DIR ?? join(HERE, "fonts");
const DATA = { ru: DATA_RU, tj: DATA_TJ };
const outPdf = (lang) => join(HERE, `Royal-Home-pered-pokupkoy-kvartiry-${lang}.pdf`);
const outHtml = (lang) => join(HERE, `.checklist.build-${lang}.html`);

const langArg = process.argv.find((a) => a.startsWith("--lang="))?.slice(7);
if (langArg && !DATA[langArg]) {
  console.error(`Неизвестный язык: ${langArg} (нужно ru или tj)`);
  process.exit(1);
}
const LANGS = langArg ? [langArg] : ["ru", "tj"];

const C = {
  /** Фирменные цвета Royal Home: тёмно-зелёный фон и золото логотипа. Синий из
   *  CRM здесь не при чём — это цвет интерфейса, а не бренда. */
  ink: '#0B3125',
  inkDeep: '#07211A',
  paper: '#FFFFFF',
  text: '#12211B',
  muted: '#63736B',
  line: '#E3E8E4',
  accent: '#0E5C43',
  gold: '#C9982F',
  goldLight: '#F0C75A',
};

/**
 * СКОЛЬКО КАРТОЧЕК ВЛЕЗЕТ НА ЛИСТ — НЕ УГАДЫВАЕМ, А МЕРЯЕМ.
 *
 * Карточки разной высоты: у одного пункта проверки одна строка, у другого шесть,
 * у юридического вопроса ответ на пять строк. Любое фиксированное число («4 на
 * страницу») даёт либо переполнение, либо лист, занятый на треть. Поэтому сборка
 * идёт в два прохода: сначала страница рендерится ради измерения высот, потом
 * карточки раскладываются по листам жадно, по настоящим размерам.
 *
 * Запас в 6 мм — на округления Chromium при переводе миллиметров в пиксели.
 */
const PAGE_H_MM = 297;
const PAGE_PAD_MM = 17;
const SAFETY_MM = 6;
const CARD_GAP_MM = 4.5;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Разрезает список карточек по страницам.
 *
 * Первый проход (layout=null) страниц не режет вовсе: все карточки идут одним
 * списком, чтобы их можно было измерить. Второй проход получает готовую раскладку
 * из измерений и просто раздаёт карточки по листам.
 */
const split = (arr, layout, key) => {
  if (!layout) return [arr];
  const sizes = layout[key];
  if (!sizes || sizes.length === 0) return [arr];
  const out = [];
  let at = 0;
  for (const count of sizes) {
    out.push(arr.slice(at, at + count));
    at += count;
  }
  if (at < arr.length) out.push(arr.slice(at));
  return out.filter((part) => part.length > 0);
};

/**
 * Логотип агентства — из репозитория сайта (public/images/logo-royal-2026.webp),
 * положен рядом в brand/. Вшивается base64: картинку по file:// страница,
 * собранная через setContent, не загружает вовсе (проверено — naturalWidth=0).
 * Прислали файл покрупнее — просто замените brand/logo.webp, вёрстку трогать не надо.
 */
async function logoDataUri() {
  const buf = await readFile(join(HERE, "brand", "logo.webp"));
  return `data:image/webp;base64,${buf.toString("base64")}`;
}

/** Onest — переменный вес; unicode-range как у Google Fonts, чтобы кириллица (в том
 *  числе таджикские ғ ӣ қ ӯ ҳ ҷ из cyrillic-ext) бралась из своего файла. */
const FONT_FILES = [
  ["onest-cyrillic", "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116"],
  ["onest-cyrillic-ext", "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F"],
  [
    "onest-latin",
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  ],
  [
    "onest-latin-ext",
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
  ],
];

async function fontFaces() {
  const faces = await Promise.all(
    FONT_FILES.map(async ([name, range]) => {
      const buf = await readFile(join(FONT_DIR, `${name}.woff2`));
      return `@font-face{font-family:'Onest';font-style:normal;font-weight:100 900;font-display:block;src:url(data:font/woff2;base64,${buf.toString(
        "base64"
      )}) format('woff2');unicode-range:${range};}`;
    })
  );
  return faces.join("\n");
}

/* ─────────────────────────── векторная графика ─────────────────────────── */

const svg = (body, size = 24) =>
  `<svg viewBox="0 0 ${size} ${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const ICONS = {
  home: svg('<path d="M3 10 12 3l9 7"/><path d="M6 9v12h12V9"/><path d="M10 21v-6h4v6"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M19 5l-1.5 1.5M6.5 17.5 5 19"/>'),
  bolt: svg('<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/>'),
  brush: svg('<path d="M4 20c2 0 3-1 3-3s-1-3-3-3-3 1-3 3c0 2-1 3-1 3s2 0 4 0Z"/><path d="M8.5 15.5 20 4l1 1L9.5 16.5"/>'),
  drop: svg('<path d="M12 3s6 6.5 6 10.5A6 6 0 0 1 6 13.5C6 9.5 12 3 12 3Z"/>'),
  pin: svg('<path d="M12 21s7-6 7-11a7 7 0 1 0-14 0c0 5 7 11 7 11Z"/><circle cx="12" cy="10" r="2.6"/>'),
  doc: svg('<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>'),
  shield: svg('<path d="M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>'),
  lock: svg('<rect x="4.5" y="10" width="15" height="10" rx="2.4"/><path d="M8 10V7.5a4 4 0 0 1 8 0V10"/>'),
  people: svg('<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M16 5.5a3.2 3.2 0 0 1 0 6.4M17.5 14.6c2.1.6 3.5 2.4 3.5 5"/>'),
  money: svg('<rect x="3" y="6" width="18" height="12" rx="2.4"/><circle cx="12" cy="12" r="2.8"/><path d="M6.5 12h.01M17.5 12h.01"/>'),
  key: svg('<circle cx="8" cy="12" r="4"/><path d="M12 12h9M18 12v3M15 12v2"/>'),
  alert: svg('<path d="M12 4 3 20h18L12 4Z"/><path d="M12 10v4M12 17h.01"/>'),
};

const SECTION_ICONS = ["home", "sun", "bolt", "brush", "drop", "pin"];

/** Обложка: фасад дома с окнами и лупой. Геометрия намеренно простая — линия
 *  печатается чисто и не превращается в кашу на телефонном экране. */
const COVER_ART = `
<svg viewBox="0 0 320 320" fill="none" stroke-linecap="round" stroke-linejoin="round">
  <g stroke="rgba(255,255,255,.22)" stroke-width="1.4">
    <path d="M40 300V120l70-46 70 46v180"/>
    <path d="M180 300V160l60-38 60 38v140"/>
    <path d="M20 300h290"/>
  </g>
  <g stroke="rgba(255,255,255,.35)" stroke-width="1.2">
    <rect x="62" y="140" width="30" height="34" rx="2"/><rect x="126" y="140" width="30" height="34" rx="2"/>
    <rect x="62" y="196" width="30" height="34" rx="2"/><rect x="126" y="196" width="30" height="34" rx="2"/>
    <rect x="200" y="180" width="26" height="30" rx="2"/><rect x="254" y="180" width="26" height="30" rx="2"/>
    <rect x="200" y="228" width="26" height="30" rx="2"/><rect x="254" y="228" width="26" height="30" rx="2"/>
    <path d="M96 300v-46h28v46"/>
  </g>
  <g stroke="${C.gold}" stroke-width="1.8">
    <rect x="62" y="140" width="30" height="34" rx="2" fill="rgba(240,199,90,.16)"/>
  </g>
  <g stroke="${C.goldLight}" stroke-width="2.4">
    <circle cx="150" cy="196" r="46" fill="rgba(240,199,90,.10)"/>
    <path d="m184 230 26 26"/>
  </g>
</svg>`;

/** Разворот «Осмотр»: план квартиры с отмеченными точками проверки. */
const PART_ART_INSPECT = `
<svg viewBox="0 0 320 200" fill="none" stroke-linecap="round" stroke-linejoin="round">
  <g stroke="rgba(255,255,255,.28)" stroke-width="1.4">
    <rect x="20" y="20" width="280" height="160" rx="4"/>
    <path d="M140 20v70M140 120v60M20 90h120M200 20v160"/>
    <path d="M140 90v30M200 108v34"/>
  </g>
  <g stroke="${C.gold}" stroke-width="1.6">
    <circle cx="76" cy="52" r="9"/><circle cx="250" cy="60" r="9"/><circle cx="76" cy="140" r="9"/><circle cx="250" cy="140" r="9"/>
    <path d="m72 52 3 3 6-7M246 60l3 3 6-7M72 140l3 3 6-7M246 140l3 3 6-7"/>
  </g>
  <g stroke="rgba(240,199,90,.55)" stroke-width="1.6">
    <rect x="150" y="30" width="40" height="50" rx="3"/><path d="M170 30v50"/>
  </g>
</svg>`;

/** Разворот «Юридическая часть»: документ, печать и ключ. */
const PART_ART_LEGAL = `
<svg viewBox="0 0 320 200" fill="none" stroke-linecap="round" stroke-linejoin="round">
  <g stroke="rgba(255,255,255,.28)" stroke-width="1.4">
    <path d="M60 20h100l40 40v120H60z"/><path d="M160 20v40h40"/>
    <path d="M84 84h92M84 106h92M84 128h60"/>
  </g>
  <g stroke="${C.gold}" stroke-width="1.8">
    <circle cx="232" cy="140" r="30"/><circle cx="232" cy="140" r="21"/>
    <path d="m222 140 7 7 14-16"/>
  </g>
  <g stroke="rgba(240,199,90,.6)" stroke-width="1.8">
    <circle cx="248" cy="52" r="13"/><path d="M261 52h34M295 52v10M287 52v7"/>
  </g>
</svg>`;

/** Страница о компании: силуэт города. */
const COMPANY_ART = `
<svg viewBox="0 0 640 120" fill="none" stroke="${C.line}" stroke-width="1.4" stroke-linejoin="round">
  <path d="M0 118h640"/>
  <path d="M30 118V64l34-20 34 20v54M120 118V44l40-24 40 24v74M222 118V78l30-18 30 18v40"/>
  <path d="M300 118V52l44-26 44 26v66M410 118V70l32-19 32 19v48M500 118V40l38-22 38 22v78"/>
  <g stroke="${C.accent}" stroke-opacity=".55">
    <rect x="46" y="72" width="12" height="14" rx="1.5"/><rect x="146" y="52" width="12" height="14" rx="1.5"/>
    <rect x="330" y="60" width="14" height="16" rx="1.5"/><rect x="524" y="48" width="14" height="16" rx="1.5"/>
  </g>
</svg>`;

/* ─────────────────────────────── блоки ─────────────────────────────── */

/**
 * Маркер пункта — ЧЕРТА, А НЕ КВАДРАТИК ПОД ГАЛОЧКУ (замечание владельца 16.08.2026:
 * «люди думают, что это викторина и надо отмечать»). Пустая клетка в печатном
 * документе читается как форма, которую от читателя ждут заполненной; здесь же
 * это просто перечисление того, на что посмотреть. Черта задаёт ритм списка и
 * ничего не требует.
 */
const BOX = '<span class="tick"></span>';

const itemHtml = (key, t) => (item) => `
  <article class="item" data-card="${key}">
    <div class="item-head"><span class="num">${item.n}</span><h3>${esc(item.title)}</h3></div>
    <ul class="checks">${item.check.map((c) => `<li>${BOX}<span>${esc(c)}</span></li>`).join("")}</ul>
    <p class="why"><span>${esc(t.why)}</span>${esc(item.why)}</p>
  </article>`;

const qaHtml = (key) => (qa) => `
  <article class="qa" data-card="${key}">
    <h3><span class="q">?</span>${esc(qa.q)}</h3>
    <p>${esc(qa.a)}</p>
  </article>`;

function sectionPages(section, index, layout, t) {
  const icon = ICONS[SECTION_ICONS[index % SECTION_ICONS.length]];
  return split(section.items, layout, `s${index}`)
    .map(
      (part, page) => `
  <div class="page">
    <header class="section-head" data-head="s${index}">
      <div class="eyebrow-row"><span class="ico">${icon}</span>
        <span class="eyebrow">${esc(t.sectionWord)} ${String(index + 1).padStart(2, "0")}${page > 0 ? " · " + esc(t.continued) : ""}</span></div>
      <h2>${esc(section.title)}</h2>
      ${page === 0 ? `<p>${esc(section.caption)}</p>` : ""}
    </header>
    <div class="items">${part.map(itemHtml(`s${index}`, t)).join("")}</div>
  </div>`
    )
    .join("");
}

function legalPages(block, index, layout, t) {
  const icon = ICONS[block.icon] ?? ICONS.doc;
  return split(block.qa, layout, `l${index}`)
    .map(
      (part, page) => `
  <div class="page">
    <header class="section-head" data-head="l${index}">
      <div class="eyebrow-row"><span class="ico gold">${icon}</span>
        <span class="eyebrow gold">${esc(t.legalWord)} · ${String(index + 1).padStart(2, "0")}${
          page > 0 ? " · " + esc(t.continued) : ""
        }</span></div>
      <h2>${esc(block.title)}</h2>
    </header>
    <div class="items">${part.map(qaHtml(`l${index}`)).join("")}</div>
  </div>`
    )
    .join("");
}

function buildHtml(lang, fonts, logo, layout = null) {
  const { CHECKLIST, LEGAL, COMPANY } = DATA[lang];
  const t = UI[lang];
  const { spotlight, pro } = CHECKLIST;
  const legalCount = LEGAL.blocks.reduce((n, b) => n + b.qa.length, 0);
  const itemsCount = CHECKLIST.sections.reduce((n, s) => n + s.items.length, 0);
  return `<!doctype html>
<html lang="${t.htmlLang}"><head><meta charset="utf-8"><title>${esc(t.htmlTitle)}</title>
<style>
${fonts}
*{box-sizing:border-box;margin:0;padding:0}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:'Onest',system-ui,sans-serif;color:${C.text};font-size:10.5pt;line-height:1.5}
@page{size:A4;margin:0}
.page{width:210mm;height:297mm;padding:17mm 16mm;page-break-after:always;position:relative;overflow:hidden}
.page:last-child{page-break-after:auto}
svg{width:100%;height:100%;display:block}

/* — фирменный блок — */
.brand{display:flex;align-items:center;gap:4mm}
.brand .mark{width:13mm;height:13mm;flex:none}
.cover .brand .mark{width:19mm;height:19mm}
.cover .brand b{font-size:14pt}
.cover .brand em{font-size:8pt}
.brand .mark img{width:100%;height:100%;object-fit:contain;display:block}
.brand b{font-weight:800;letter-spacing:.06em;font-size:11.5pt;text-transform:uppercase;display:block}
.brand em{font-style:normal;display:block;font-weight:600;font-size:7.5pt;color:#93A0B8;letter-spacing:.14em;text-transform:uppercase}

/* — обложка — */
.cover{background:${C.ink};color:#fff;display:flex;flex-direction:column;justify-content:space-between;padding:20mm 16mm}
.cover::after{content:"";position:absolute;right:-45mm;top:-35mm;width:130mm;height:130mm;border-radius:50%;
  background:radial-gradient(circle,rgba(201,152,47,.30) 0%,rgba(201,152,47,0) 70%)}
.cover>*{position:relative;z-index:1}
.cover .art{position:absolute;right:8mm;top:78mm;width:78mm;height:78mm;z-index:0;opacity:.95}
.kicker{font-size:8.5pt;font-weight:800;letter-spacing:.2em;text-transform:uppercase;color:${C.gold}}
.cover h1{font-size:34pt;font-weight:800;line-height:1.05;letter-spacing:-.022em;margin:6mm 0 5mm;max-width:120mm}
.cover .rule{width:24mm;height:1.1mm;background:${C.gold};border-radius:1mm}
.cover .sub{margin-top:5mm;font-size:12pt;font-weight:500;color:#C3CCDD;max-width:112mm;line-height:1.45}
.stat{display:flex;gap:9mm;margin-top:9mm}
.stat div{border-left:.6mm solid ${C.accent};padding-left:3.5mm}
.stat strong{display:block;font-size:19pt;font-weight:800;line-height:1}
.stat span{font-size:8pt;color:#93A0B8;font-weight:600}
.cover-foot{display:flex;justify-content:space-between;align-items:flex-end;
  border-top:.3mm solid rgba(255,255,255,.16);padding-top:5mm;font-size:8.5pt;color:#93A0B8}
.cover-foot b{display:block;color:#fff;font-weight:800;font-size:10.5pt;margin-bottom:.8mm}

/* — тёмные развороты — */
.dark{background:${C.ink};color:#fff}
.dark h2{font-size:23pt;font-weight:800;letter-spacing:-.015em;margin:3mm 0 4mm}
.dark .lead{font-size:11pt;color:#C3CCDD;max-width:140mm;margin-bottom:8mm;line-height:1.5}
.part{display:flex;flex-direction:column;justify-content:center;gap:8mm}
.part .art{height:56mm}
.part .num{font-size:9pt;font-weight:800;letter-spacing:.2em;text-transform:uppercase;color:${C.gold}}
.part h2{font-size:30pt;line-height:1.1;max-width:150mm}
.part ul{list-style:none;display:grid;grid-template-columns:1fr 1fr;gap:3mm 8mm;margin-top:2mm}
.part li{display:flex;gap:3.5mm;font-size:10pt;font-weight:500;color:#C3CCDD;align-items:flex-start}
.part li::before{content:"";flex:none;width:2mm;height:2mm;border-radius:50%;background:${C.accent};margin-top:2mm}

/* — вводная — */
.intro h2{font-size:21pt;font-weight:800;letter-spacing:-.012em;margin-bottom:4mm}
.intro .lead{font-size:11pt;color:${C.muted};max-width:150mm;margin-bottom:8mm;line-height:1.55}
.how{display:grid;grid-template-columns:repeat(3,1fr);gap:5mm;margin-bottom:9mm}
.how div{border:.3mm solid ${C.line};border-radius:3mm;padding:5.5mm 5mm}
.how b{display:block;font-size:9pt;font-weight:800;color:${C.accent};margin-bottom:2mm}
.how p{font-size:9pt;color:${C.muted};line-height:1.5}
.toc-cols{display:grid;grid-template-columns:1fr 1fr;gap:9mm}
.toc-title{display:block;font-size:8pt;font-weight:800;letter-spacing:.14em;text-transform:uppercase;
  color:${C.muted};padding-bottom:2.5mm;border-bottom:.5mm solid ${C.text}}
.toc .row{display:flex;align-items:center;gap:3.5mm;padding:3.4mm 0;border-bottom:.3mm solid ${C.line}}
.toc .ico{width:6mm;height:6mm;color:${C.accent};flex:none}
.toc .t{font-weight:700;font-size:11pt;flex:1}
.toc .c{font-size:8.5pt;color:${C.muted}}

/* — карточки — */
.section-head{margin-bottom:5.5mm}
.eyebrow-row{display:flex;align-items:center;gap:3mm;margin-bottom:2.5mm}
.ico{width:6.5mm;height:6.5mm;color:${C.accent};flex:none}
.ico.gold{color:#B8891C}
.eyebrow{font-size:8pt;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:${C.accent}}
.eyebrow.gold{color:#B8891C}
.section-head h2{font-size:18pt;font-weight:800;letter-spacing:-.012em;margin-bottom:2mm}
.section-head p{font-size:9.5pt;color:${C.muted};max-width:145mm}
.items{display:flex;flex-direction:column;gap:4.5mm}
.item,.qa{break-inside:avoid;border:.3mm solid ${C.line};border-radius:3.5mm;padding:5mm 5.5mm}
.item-head{display:flex;align-items:baseline;gap:4mm;margin-bottom:3mm}
.num{font-size:14pt;font-weight:800;color:${C.accent};min-width:8mm;letter-spacing:-.02em}
.item h3{font-size:12pt;font-weight:800;letter-spacing:-.01em}
.checks{list-style:none;display:grid;grid-template-columns:1fr 1fr;gap:2.2mm 6mm;margin-bottom:3.5mm}
.checks li{display:flex;align-items:flex-start;gap:2.8mm;font-size:9.5pt;font-weight:500}
.tick{flex:none;width:3mm;height:.6mm;border-radius:.6mm;background:${C.gold};margin-top:2.1mm}
.why{font-size:9pt;color:${C.muted};line-height:1.5;border-left:.7mm solid ${C.gold};padding-left:3.5mm}
.why span{display:block;font-size:7pt;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:${C.text};margin-bottom:1mm}
.qa h3{font-size:11.5pt;font-weight:800;letter-spacing:-.01em;display:flex;gap:3.5mm;margin-bottom:2.5mm;line-height:1.35}
.qa .q{flex:none;width:6mm;height:6mm;border-radius:50%;background:${C.accent};color:#fff;font-size:9pt;
  display:flex;align-items:center;justify-content:center;margin-top:.4mm}
.qa p{font-size:9.5pt;color:${C.muted};line-height:1.55}

/* — «скрытые проблемы» — */
.pair{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:5mm;
  padding:4.2mm 0;border-bottom:.3mm solid rgba(255,255,255,.12)}
.pair .a{font-weight:700;font-size:10pt}
.pair .arrow{color:${C.gold};font-weight:800}
.pair .b{color:#AEB9CC;font-size:9.5pt;font-weight:500}
.rule-card{border:.4mm solid ${C.gold};border-radius:3.5mm;padding:5.5mm 6mm;margin-top:8mm}
.rule-card b{display:block;font-size:7pt;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:${C.gold};margin-bottom:2mm}
.rule-card p{font-size:12.5pt;font-weight:700;line-height:1.35}
.pro-list{list-style:none;display:grid;grid-template-columns:1fr 1fr;gap:2.8mm 7mm}
.pro-list li{display:flex;gap:3.5mm;font-size:9.5pt;font-weight:500;color:#DCE3EF;align-items:flex-start}
.pro-list li::before{content:"";flex:none;width:2mm;height:2mm;border-radius:50%;background:${C.accent};margin-top:1.8mm}

/* — о компании — */
.about h2{font-size:26pt;font-weight:800;letter-spacing:-.02em;margin:3mm 0 4mm}
.about .lead{font-size:11.5pt;color:${C.muted};max-width:150mm;margin-bottom:9mm;line-height:1.55}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:5mm;margin-bottom:9mm}
.grid2 div{border:.3mm solid ${C.line};border-radius:3.5mm;padding:6mm}
.grid2 b{display:block;font-size:11.5pt;font-weight:800;margin-bottom:2mm}
.grid2 p{font-size:9.5pt;color:${C.muted};line-height:1.55}
.seller{background:#F4F6FB;border-radius:3.5mm;padding:6mm 7mm;margin-bottom:8mm}
.seller b{display:block;font-size:12pt;font-weight:800;margin-bottom:1.5mm}
.seller p{font-size:10pt;color:${C.muted};max-width:150mm}
.about .art{height:26mm;margin-top:2mm}

/* — финал — */
.cta{display:flex;flex-direction:column;justify-content:center;height:100%;text-align:center;align-items:center}
.cta h2{font-size:26pt;font-weight:800;letter-spacing:-.02em;max-width:145mm;line-height:1.15}
.cta p{font-size:11.5pt;color:${C.muted};max-width:125mm;margin:5mm 0 9mm;line-height:1.55}
.contacts{display:flex;gap:7mm}
.contacts div{border:.3mm solid ${C.line};border-radius:3mm;padding:5mm 8mm;min-width:52mm}
.contacts b{display:block;font-size:7pt;font-weight:800;letter-spacing:.16em;text-transform:uppercase;color:${C.muted};margin-bottom:1.5mm}
.contacts span{font-size:12pt;font-weight:800}
.disclaimer{position:absolute;left:16mm;right:16mm;bottom:12mm;font-size:7.5pt;color:${C.muted};text-align:center;line-height:1.5}
</style></head>
<body>

<div class="page cover">
  <div class="brand">
    <span class="mark"><img src="${logo}" alt="Royal Home"></span>
    <span><b>Royal Home</b><em>${esc(t.brandTag)}</em></span>
  </div>
  <div class="art">${COVER_ART}</div>
  <div>
    <span class="kicker">${esc(t.coverKicker)}</span>
    <h1>${esc(t.coverTitle)}</h1>
    <div class="rule"></div>
    <p class="sub">${esc(t.coverSub)}</p>
    <div class="stat">
      <div><strong>${itemsCount}</strong><span>${esc(t.itemsLabel(itemsCount))}</span></div>
      <div><strong>${legalCount}</strong><span>${esc(t.answersLabel(legalCount))}</span></div>
      <div><strong>2</strong><span>${esc(t.partsLabel)}</span></div>
    </div>
  </div>
  <div class="cover-foot">
    <span><b>royalhome.tj</b>${esc(t.footSite)}</span>
    <span><b>@royal.home.tj</b>${esc(t.footInstagram)}</span>
    <span><b>+992 777 776 001</b>${esc(t.footPhone)}</span>
  </div>
</div>

<div class="page intro">
  <h2>${esc(t.introTitle)}</h2>
  <p class="lead">${esc(t.introLead)}</p>
  <div class="how">
    <div><b>01</b><p>${esc(t.how1)}</p></div>
    <div><b>02</b><p>${esc(t.how2)}</p></div>
    <div><b>03</b><p>${esc(t.how3)}</p></div>
  </div>
  <div class="toc-cols">
    <div class="toc">
      <span class="toc-title">${esc(t.tocPart1)}</span>
      ${CHECKLIST.sections
        .map(
          (s, i) =>
            `<div class="row"><span class="ico">${ICONS[SECTION_ICONS[i % SECTION_ICONS.length]]}</span>
             <span class="t">${esc(s.title)}</span><span class="c">${s.items.length}</span></div>`
        )
        .join("")}
      <div class="row"><span class="ico">${ICONS.alert}</span><span class="t">${esc(spotlight.title)}</span><span class="c">${spotlight.pairs.length}</span></div>
      <div class="row"><span class="ico">${ICONS.shield}</span><span class="t">${esc(pro.title)}</span><span class="c">${pro.items.length}</span></div>
    </div>
    <div class="toc">
      <span class="toc-title">${esc(t.tocPart2)}</span>
      ${LEGAL.blocks
        .map(
          (b) =>
            `<div class="row"><span class="ico gold">${ICONS[b.icon] ?? ICONS.doc}</span>
             <span class="t">${esc(b.title)}</span><span class="c">${b.qa.length}</span></div>`
        )
        .join("")}
      <div class="row about-row"><span class="ico gold">${ICONS.key}</span><span class="t">${esc(t.tocAbout)}</span><span class="c">—</span></div>
    </div>
  </div>
</div>

<div class="page dark part">
  <div class="art">${PART_ART_INSPECT}</div>
  <div>
    <span class="num">${esc(t.partFirst)}</span>
    <h2>${esc(CHECKLIST.title)}</h2>
    <p class="lead">${esc(CHECKLIST.subtitle)}</p>
    <ul>
      ${CHECKLIST.sections.map((s) => `<li>${esc(s.title)}</li>`).join("")}
    </ul>
  </div>
</div>

${CHECKLIST.sections.map((s, i) => sectionPages(s, i, layout, t)).join("")}

<div class="page dark">
  <div class="eyebrow-row"><span class="ico" style="color:${C.gold}">${ICONS.alert}</span>
    <span class="eyebrow" style="color:${C.gold}">${esc(t.hiddenProblems)}</span></div>
  <h2>${esc(spotlight.title)}</h2>
  <p class="lead">${esc(spotlight.lead)}</p>
  <div>
    ${spotlight.pairs
      .map(
        ([a, b]) =>
          `<div class="pair"><span class="a">${esc(a)}</span><span class="arrow">→</span><span class="b">${esc(b)}</span></div>`
      )
      .join("")}
  </div>
  <div class="rule-card"><b>${esc(t.mainRule)}</b><p>${esc(spotlight.rule)}</p></div>
</div>

<div class="page dark">
  <div class="eyebrow-row"><span class="ico" style="color:${C.gold}">${ICONS.shield}</span>
    <span class="eyebrow" style="color:${C.gold}">${esc(t.proView)}</span></div>
  <h2>${esc(pro.title)}</h2>
  <p class="lead">${esc(pro.lead)}</p>
  <ul class="pro-list">${pro.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>
  <div class="rule-card"><b>${esc(t.mainPrinciple)}</b><p>${esc(pro.rule)}</p></div>
</div>

<div class="page dark part">
  <div class="art">${PART_ART_LEGAL}</div>
  <div>
    <span class="num">${esc(t.partSecond)}</span>
    <h2>${esc(LEGAL.title)}</h2>
    <p class="lead">${esc(LEGAL.subtitle)}</p>
    <ul>${LEGAL.blocks.map((b) => `<li>${esc(b.title)}</li>`).join("")}</ul>
  </div>
</div>

${LEGAL.blocks.map((b, i) => legalPages(b, i, layout, t)).join("")}

<div class="page about">
  <div class="brand">
    <span class="mark"><img src="${logo}" alt="Royal Home"></span>
    <span><b>Royal Home</b><em style="color:${C.muted}">${esc(t.brandTag)}</em></span>
  </div>
  <h2>${esc(t.aboutTitle)}</h2>
  <p class="lead">${esc(COMPANY.lead)}</p>
  <div class="grid2">
    ${COMPANY.points.map(([t, d]) => `<div><b>${esc(t)}</b><p>${esc(d)}</p></div>`).join("")}
  </div>
  <div class="seller"><b>${esc(COMPANY.seller.title)}</b><p>${esc(COMPANY.seller.text)}</p></div>
  <div class="art">${COMPANY_ART}</div>
</div>

<div class="page">
  <div class="cta">
    <h2>${esc(t.ctaTitle)}</h2>
    <p>${esc(t.ctaText)}</p>
    <div class="contacts">
      <div><b>${esc(t.contactPhone)}</b><span>+992 777 776 001</span></div>
      <div><b>${esc(t.contactSite)}</b><span>royalhome.tj</span></div>
      <div><b>${esc(t.contactInstagram)}</b><span>@royal.home.tj</span></div>
    </div>
  </div>
  <p class="disclaimer">${esc(t.disclaimer)}<br>${esc(t.copyright)}</p>
</div>

</body></html>`;
}

const fonts = await fontFaces();
const logo = await logoDataUri();
const browser = await chromium.launch();

async function buildLang(lang) {
  const page = await browser.newPage();


  /* ПРОХОД ПЕРВЫЙ — измерение. Страницы ещё не нарезаны: каждый раздел идёт одним
     списком, и мы узнаём настоящую высоту заголовка и каждой карточки. */
  await page.setContent(buildHtml(lang, fonts, logo), { waitUntil: "networkidle" });
  const layout = await page.evaluate(
    ({ pageH, pad, safety, gap }) => {
      /**
       * Высота, в которую реально можно класть карточки: clientHeight листа СЧИТАЕТ
       * поля вместе с содержимым, и раскладка по нему разрешала лишние два
       * сантиметра — ровно на них лист и переполнялся.
       */
      const first = document.querySelector(".page");
      const style = getComputedStyle(first);
      const bodyPx =
        first.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
      const mm = (v) => (v * bodyPx) / (pageH - 2 * pad);
      const gapPx = mm(gap);
      /**
       * Меряем на РАСТЯНУТОЙ странице.
       *
       * `.items` — колоночный флекс внутри листа фиксированной высоты, а флекс по
       * умолчанию сжимает детей, когда им не хватает места. На первом проходе все
       * карточки раздела лежат на одном листе, то есть заведомо не помещаются, и
       * измеренная высота выходила меньше настоящей — раскладка получалась плотнее,
       * чем влезает, и лист переполнялся ровно на разницу.
       */
      for (const el of document.querySelectorAll(".page")) el.style.height = "auto";
      for (const el of document.querySelectorAll("[data-card]")) el.style.flexShrink = "0";
      const plan = {};
      for (const head of document.querySelectorAll("[data-head]")) {
        const key = head.dataset.head;
        if (plan[key]) continue;
        const cards = [...document.querySelectorAll(`[data-card="${key}"]`)].map((c) => c.offsetHeight);
        const body = bodyPx - mm(safety);
        // Отступ под заголовком — часть занятого им места: offsetHeight его не
        // считает, и без этого на каждой странице терялось по два сантиметра.
        const headMargin = parseFloat(getComputedStyle(head).marginBottom) || 0;
        const firstRoom = body - head.offsetHeight - headMargin;
        const pages = [];
        let room = firstRoom;
        let onPage = 0;
        for (const h of cards) {
          const need = h + (onPage > 0 ? gapPx : 0);
          if (onPage > 0 && need > room) {
            pages.push(onPage);
            // На странице-продолжении заголовок короче (без подписи раздела), но
            // считаем по полному: лишний запас безопаснее переполнения.
            room = firstRoom - h;
            onPage = 1;
            continue;
          }
          room -= need;
          onPage += 1;
        }
        if (onPage > 0) pages.push(onPage);
        plan[key] = pages;
      }
      return plan;
    },
    { pageH: PAGE_H_MM, pad: PAGE_PAD_MM, safety: SAFETY_MM, gap: CARD_GAP_MM }
  );

  /* ПРОХОД ВТОРОЙ — та же вёрстка, но карточки уже разложены по листам. */
  const html = buildHtml(lang, fonts, logo, layout);
  await writeFile(outHtml(lang), html, "utf8");
  await page.setContent(html, { waitUntil: "networkidle" });

  /**
   * Проверка вёрстки прямо в сборке: страница, содержимое которой выше листа,
   * в PDF молча уезжает на следующий и тянет за собой пустоту. Ловим это здесь,
   * а не глазами в готовом файле.
   */
  const overflow = await page.evaluate(() =>
    [...document.querySelectorAll(".page")]
      .map((el, i) => ({ i, over: el.scrollHeight - el.clientHeight }))
      .filter((p) => p.over > 2)
  );

  await page.pdf({
    path: outPdf(lang),
    format: "A4",
    printBackground: true,
    displayHeaderFooter: true,
    headerTemplate: "<div></div>",
    footerTemplate:
      `<div style="width:100%;padding:0 16mm;font-family:sans-serif;font-size:7pt;color:#9AA3B2;` +
      `display:flex;justify-content:space-between"><span>Royal Home · royalhome.tj · +992 777 776 001</span>` +
      `<span class="pageNumber"></span></div>`,
    margin: { top: "0", bottom: "10mm", left: "0", right: "0" },
  });

  await page.close();

  const { CHECKLIST, LEGAL } = DATA[lang];
  const items = CHECKLIST.sections.reduce((n, sec) => n + sec.items.length, 0);
  const qa = LEGAL.blocks.reduce((n, b) => n + b.qa.length, 0);
  const info = execFileSync("pdfinfo", [outPdf(lang)], { encoding: "utf8" });
  const pages = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1] ?? NaN);
  const over = overflow.length ? JSON.stringify(overflow) : "0";
  console.log(`LANG=${lang} PAGES=${pages} ITEMS=${items} QA=${qa} OVERFLOW=${over}`);
}

try {
  for (const lang of LANGS) await buildLang(lang);
} finally {
  await browser.close();
}
