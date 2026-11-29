import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { dushanbeDateTimeString } from "../dushanbeTime.js";
import { escapeXml } from "../video/svgText.js";

/**
 * ФИРМЕННЫЕ КАРТИНКИ ШАБНАМ (28.11.2026, docs/shabnam/ROLES-2026-11-28.md §3.2): итог дня, цена против рынка,
 * рынок, поздравления. SVG → PNG через sharp (как карточки историй, lib/video/storyCard.ts), без новых библиотек.
 *
 * Один стиль: логотип Royal Home, шрифт Onest, акцент #1d5fe0, подпись «Шабнам · Royal Home» и дата по Душанбе,
 * строка источника и n внизу. Четыре варианта оформления чередуются, чтобы лента не выглядела одной картинкой.
 * Цифры приходят готовыми из базы: шаблон их не считает и не придумывает.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(HERE, "../../../assets/cover/royal-green-logo.png");
let logoB64: string | null | undefined;
function logo(): string | null {
  if (logoB64 === undefined) {
    try {
      logoB64 = readFileSync(LOGO_PATH).toString("base64");
    } catch {
      logoB64 = null;
    }
  }
  return logoB64;
}

export interface CardVariant {
  bg: string;
  panel: string;
  ink: string;
  muted: string;
  accent: string;
}

export const CARD_VARIANTS: readonly CardVariant[] = [
  { bg: "#ffffff", panel: "#eaf1fe", ink: "#0d1b33", muted: "#5b6b85", accent: "#1d5fe0" },
  { bg: "#0f3a95", panel: "#1d5fe0", ink: "#ffffff", muted: "#c9d8f7", accent: "#ffffff" },
  { bg: "#f6f8fb", panel: "#ffffff", ink: "#0d1b33", muted: "#5b6b85", accent: "#0f3a95" },
  { bg: "#e2eaf5", panel: "#ffffff", ink: "#0d1b33", muted: "#4a5a74", accent: "#1d5fe0" },
];

/** Вариант по дню и виду: соседние дни и разные материалы не совпадают оформлением. */
export function pickVariant(seed: string): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % CARD_VARIANTS.length;
}

export interface CardMetric {
  label: string;
  value: string;
}

export interface CardInput {
  kicker: string;
  title: string;
  metrics?: CardMetric[];
  lines?: string[];
  /** «Источник: CRM Royal Home, записи за 28.11 (n = 31)». Без источника материал не собирается. */
  source: string;
  variant?: number;
  at?: Date;
  /** Своя графика между заголовком и подвалом (график распределения цен). */
  extraSvg?: string;
  width?: number;
  height?: number;
}

const FONT = "Onest, 'Segoe UI', Arial, sans-serif";

function wrap(text: string, max: number): string[] {
  const words = text.split(/\s+/);
  const out: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > max && cur) {
      out.push(cur);
      cur = w;
    } else cur = (cur + " " + w).trim();
  }
  if (cur) out.push(cur);
  return out;
}

export function cardSvg(input: CardInput): string {
  if (!input.source.trim()) throw new Error("Материал Шабнам без строки источника не собирается");
  const W = input.width ?? 1080;
  const H = input.height ?? 1350;
  const v = CARD_VARIANTS[(input.variant ?? 0) % CARD_VARIANTS.length]!;
  const parts: string[] = [];
  parts.push(`<rect width="${W}" height="${H}" fill="${v.bg}"/>`);
  const lg = logo();
  if (lg) parts.push(`<rect x="64" y="56" width="132" height="132" rx="28" fill="#ffffff"/><image x="78" y="70" width="104" height="104" href="data:image/png;base64,${lg}"/>`);
  parts.push(`<text x="${lg ? 224 : 64}" y="112" font-family="${FONT}" font-size="30" font-weight="600" fill="${v.muted}">${escapeXml(input.kicker)}</text>`);
  parts.push(`<text x="${lg ? 224 : 64}" y="158" font-family="${FONT}" font-size="30" font-weight="500" fill="${v.muted}">Шабнам · Royal Home</text>`);
  let y = 270;
  for (const line of wrap(input.title, 28).slice(0, 3)) {
    parts.push(`<text x="64" y="${y}" font-family="${FONT}" font-size="60" font-weight="800" fill="${v.ink}">${escapeXml(line)}</text>`);
    y += 72;
  }
  y += 20;
  const metrics = (input.metrics ?? []).slice(0, 6);
  const colW = (W - 64 * 2 - 24) / 2;
  metrics.forEach((m, i) => {
    const x = 64 + (i % 2) * (colW + 24);
    const top = y + Math.floor(i / 2) * 176;
    parts.push(`<rect x="${x}" y="${top}" width="${colW}" height="152" rx="28" fill="${v.panel}"/>`);
    parts.push(`<text x="${x + 32}" y="${top + 82}" font-family="${FONT}" font-size="64" font-weight="800" fill="${v.accent}">${escapeXml(m.value)}</text>`);
    parts.push(`<text x="${x + 32}" y="${top + 126}" font-family="${FONT}" font-size="28" font-weight="500" fill="${v.muted}">${escapeXml(m.label)}</text>`);
  });
  y += Math.ceil(metrics.length / 2) * 176 + 16;
  if (input.extraSvg) {
    parts.push(`<g transform="translate(64 ${y})">${input.extraSvg}</g>`);
    y += 420;
  }
  for (const line of (input.lines ?? []).flatMap((l) => wrap(l, 46)).slice(0, Math.max(0, Math.floor((H - 190 - y) / 46)))) {
    parts.push(`<text x="64" y="${y + 34}" font-family="${FONT}" font-size="34" font-weight="500" fill="${v.ink}">${escapeXml(line)}</text>`);
    y += 46;
  }
  const at = dushanbeDateTimeString(input.at ?? new Date());
  parts.push(`<line x1="64" y1="${H - 140}" x2="${W - 64}" y2="${H - 140}" stroke="${v.muted}" stroke-opacity="0.35" stroke-width="2"/>`);
  parts.push(`<text x="64" y="${H - 92}" font-family="${FONT}" font-size="26" font-weight="500" fill="${v.muted}">${escapeXml(input.source.slice(0, 80))}</text>`);
  parts.push(`<text x="64" y="${H - 52}" font-family="${FONT}" font-size="26" font-weight="600" fill="${v.muted}">Шабнам · Royal Home · ${escapeXml(at)} (Душанбе)</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join("")}</svg>`;
}

export async function renderCard(input: CardInput): Promise<Buffer> {
  return sharp(Buffer.from(cardSvg(input))).png({ compressionLevel: 9 }).toBuffer();
}

/**
 * Распределение цены за м² сегмента столбиками и наш объект отметкой. Ширина 952, высота 400 (вписывается в
 * карточку). Значения — уже посчитанные базой цены объявлений сегмента.
 */
export function priceDistributionSvg(values: number[], ours: number, v: CardVariant, labels: { ours: string; median: string }): string {
  const W = 952;
  const H = 360;
  if (values.length === 0) return "";
  const sorted = [...values].sort((a, b) => a - b);
  const lo = Math.min(sorted[0]!, ours);
  const hi = Math.max(sorted[sorted.length - 1]!, ours);
  const bins = 14;
  const step = (hi - lo) / bins || 1;
  const counts = new Array<number>(bins).fill(0);
  for (const x of sorted) counts[Math.min(bins - 1, Math.floor((x - lo) / step))]!++;
  const maxC = Math.max(...counts, 1);
  const bw = W / bins;
  const parts: string[] = [];
  counts.forEach((c, i) => {
    const h = (c / maxC) * (H - 80);
    parts.push(`<rect x="${i * bw + 4}" y="${H - 40 - h}" width="${bw - 8}" height="${h}" rx="8" fill="${v.accent}" fill-opacity="0.35"/>`);
  });
  const med = sorted[Math.floor(sorted.length / 2)]!;
  const xOf = (val: number) => ((val - lo) / (hi - lo || 1)) * W;
  parts.push(`<line x1="${xOf(med)}" y1="10" x2="${xOf(med)}" y2="${H - 40}" stroke="${v.muted}" stroke-width="3" stroke-dasharray="8 8"/>`);
  parts.push(`<text x="${Math.min(W - 200, xOf(med) + 8)}" y="30" font-family="${FONT}" font-size="24" fill="${v.muted}">${escapeXml(labels.median)}</text>`);
  parts.push(`<line x1="${xOf(ours)}" y1="10" x2="${xOf(ours)}" y2="${H - 40}" stroke="${v.accent}" stroke-width="6"/>`);
  parts.push(`<text x="${Math.min(W - 220, xOf(ours) + 10)}" y="64" font-family="${FONT}" font-size="26" font-weight="700" fill="${v.accent}">${escapeXml(labels.ours)}</text>`);
  parts.push(`<line x1="0" y1="${H - 40}" x2="${W}" y2="${H - 40}" stroke="${v.muted}" stroke-opacity="0.4" stroke-width="2"/>`);
  return parts.join("");
}
