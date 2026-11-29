import sharp from "sharp";
import { escapeXml, fitFontSize, wrapText } from "../video/svgText.js";

/**
 * МЕМ НА ВНУТРЕННЮЮ ШУТКУ ГРУППЫ (29.11.2026, решение владельца): подпись сверху и снизу на фирменной картинке
 * Royal Home, без слова «Шабнам». Подписи придумывает она (wake.ts), рисует сервер: SVG → PNG через sharp, как
 * карточки историй (lib/video/storyCard.ts). Шесть фонов бренда — чтобы мемы не были одинаковыми.
 * Без чужих лиц и фото людей: только фон, крупный эмодзи-образ и текст.
 */

const SIZE = 1080;
const FONT = "Onest";
const BACKDROPS: Array<[string, string]> = [
  ["#1d5fe0", "#0f3a95"], ["#0f3a95", "#3d7bff"], ["#154ab0", "#1d5fe0"],
  ["#1d5fe0", "#6a5cff"], ["#0b2a6b", "#1d5fe0"], ["#2a6df0", "#0f3a95"],
];

export interface MemeInput { top: string; bottom: string; emoji?: string; seed?: number }

function lines(text: string, maxSize: number): { size: number; rows: string[] } {
  const clean = text.trim().toUpperCase().slice(0, 120);
  const size = fitFontSize(clean, maxSize, 44, true, SIZE - 140);
  return { size, rows: wrapText(clean, size, true, SIZE - 140).slice(0, 3) };
}

/** SVG мема — отдельно от растра, чтобы тест сверял текст без картинки. */
export function memeSvg(input: MemeInput): string {
  const [a, b] = BACKDROPS[Math.abs(input.seed ?? 0) % BACKDROPS.length]!;
  const top = lines(input.top, 86);
  const bottom = lines(input.bottom, 86);
  const block = (rows: string[], size: number, y0: number, up: boolean) => rows.map((row, i) => {
    const y = up ? y0 + i * size * 1.15 : y0 - (rows.length - 1 - i) * size * 1.15;
    return `<text x="${SIZE / 2}" y="${y.toFixed(0)}" text-anchor="middle" font-family="${FONT}" font-weight="800" font-size="${size}" fill="#ffffff" stroke="#0b1f4d" stroke-width="6" paint-order="stroke">${escapeXml(row)}</text>`;
  }).join("");
  const emoji = (input.emoji ?? "").slice(0, 4);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
<rect width="${SIZE}" height="${SIZE}" fill="url(#g)"/>
<circle cx="${SIZE / 2}" cy="${SIZE / 2}" r="250" fill="#ffffff" fill-opacity="0.08"/>
${emoji ? `<text x="${SIZE / 2}" y="${SIZE / 2 + 90}" text-anchor="middle" font-size="260">${escapeXml(emoji)}</text>` : ""}
${block(top.rows, top.size, 70 + top.size, true)}
${block(bottom.rows, bottom.size, SIZE - 80, false)}
<text x="${SIZE - 40}" y="${SIZE - 24}" text-anchor="end" font-family="${FONT}" font-weight="600" font-size="26" fill="#ffffff" fill-opacity="0.7">Royal Home</text>
</svg>`;
}

export async function renderMeme(input: MemeInput): Promise<Buffer> {
  return sharp(Buffer.from(memeSvg(input))).png().toBuffer();
}
