import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { uploadsDir } from "../../upload.js";
import { escapeXml } from "../video/svgText.js";

/**
 * ПРАЗДНИЧНАЯ ОТКРЫТКА ШАБНАМ (16.12.2026, владелец: «слишком обычно, нет нормального фото, на одном языке»).
 * Фото объекта на весь верх, портрет сотрудника, таджикский и русский, конфетти. Нет фото объекта или портрета —
 * открытка всё равно собирается (цветной фон, инициалы). Сумм на открытке нет.
 */

const W = 1080;
const H = 1350;
const PHOTO_H = 880;
const NAVY = "#0b1f4d";
const GOLD = "#ffc53d";
const FONT = "Onest, 'Segoe UI', Arial, sans-serif";
const LOGO_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../assets/cover/royal-green-logo.png");

export interface CelebrationCardInput {
  /** Крупная плашка: таджикский и русский. */
  ribbonTj: string;
  ribbonRu: string;
  gold: boolean;
  name: string;
  /** Короткие строки под именем (факты объекта, поздравление). */
  lines: string[];
  date: string;
  /** Ссылки вида `/uploads/…` из базы; файла нет — рисуем без него. */
  photoUrl?: string | null;
  avatarUrl?: string | null;
  seed: string;
}

async function embed(url: string | null | undefined, width: number, height: number): Promise<string | null> {
  if (!url) return null;
  try {
    const buf = await sharp(path.join(uploadsDir, path.basename(url)))
      .rotate()
      .resize(width, height, { fit: "cover", position: "attention" })
      .jpeg({ quality: 90 })
      .toBuffer();
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

function logoData(): string | null {
  try {
    return `data:image/png;base64,${readFileSync(LOGO_PATH).toString("base64")}`;
  } catch {
    return null;
  }
}

/** Повторяемый «случай» по ключу повода: конфетти не прыгает при повторной сборке. */
function randomFrom(seed: string): () => number {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return () => {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    return h / 4294967296;
  };
}

function confetti(seed: string, count: number, maxY: number): string {
  const rand = randomFrom(seed);
  const colors = [GOLD, "#ff6b6b", "#4ecb8d", "#5aa2ff", "#ffffff"];
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const x = Math.round(rand() * W);
    const y = Math.round(rand() * maxY);
    const color = colors[Math.floor(rand() * colors.length)]!;
    const size = 10 + Math.round(rand() * 14);
    parts.push(
      rand() < 0.35
        ? `<circle cx="${x}" cy="${y}" r="${size / 2}" fill="${color}"/>`
        : `<rect x="${x}" y="${y}" width="${size}" height="${Math.round(size * 2.1)}" rx="3" fill="${color}" transform="rotate(${Math.round(rand() * 180)} ${x} ${y})"/>`,
    );
  }
  return parts.join("");
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");
}

function text(y: number, value: string, size: number, weight: number, fill: string): string {
  // Длинная строка ужимается по ширине, а не уезжает за край.
  const fit = value.length * size * 0.55 > W - 120 ? ` textLength="${W - 120}" lengthAdjust="spacingAndGlyphs"` : "";
  return `<text x="${W / 2}" y="${y}" text-anchor="middle" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}"${fit}>${escapeXml(value)}</text>`;
}

export async function celebrationCardSvg(input: CelebrationCardInput): Promise<string> {
  const photo = await embed(input.photoUrl, W, PHOTO_H);
  const avatar = await embed(input.avatarUrl, 300, 300);
  const accent = input.gold ? GOLD : "#5aa2ff";
  const logo = logoData();
  const avatarY = 690;
  const parts: string[] = [
    `<defs><linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${NAVY}" stop-opacity="0"/><stop offset="1" stop-color="${NAVY}"/></linearGradient>` +
      `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2b6cf0"/><stop offset="1" stop-color="${NAVY}"/></linearGradient>` +
      `<clipPath id="face"><circle cx="${W / 2}" cy="${avatarY}" r="150"/></clipPath></defs>`,
    `<rect width="${W}" height="${H}" fill="${NAVY}"/>`,
    photo
      ? `<image x="0" y="0" width="${W}" height="${PHOTO_H}" href="${photo}"/><rect x="0" y="420" width="${W}" height="${PHOTO_H - 420}" fill="url(#fade)"/>`
      : `<rect width="${W}" height="${PHOTO_H}" fill="url(#bg)"/><rect x="0" y="420" width="${W}" height="${PHOTO_H - 420}" fill="url(#fade)"/>`,
    confetti(input.seed, photo ? 45 : 110, photo ? 520 : 620),
  ];
  if (logo) parts.push(`<rect x="44" y="44" width="124" height="124" rx="28" fill="#ffffff"/><image x="57" y="57" width="98" height="98" href="${logo}"/>`);
  parts.push(
    `<circle cx="${W / 2}" cy="${avatarY}" r="164" fill="${accent}"/>`,
    avatar
      ? `<image x="${W / 2 - 150}" y="${avatarY - 150}" width="300" height="300" href="${avatar}" clip-path="url(#face)"/>`
      : `<circle cx="${W / 2}" cy="${avatarY}" r="150" fill="#ffffff"/>${text(avatarY + 38, initials(input.name), 108, 800, NAVY)}`,
  );
  parts.push(
    `<rect x="60" y="884" width="${W - 120}" height="150" rx="36" fill="${accent}"/>`,
    text(952, input.ribbonTj, 54, 800, NAVY),
    text(1008, input.ribbonRu, 38, 600, NAVY),
    text(1112, input.name, 66, 800, "#ffffff"),
  );
  input.lines.slice(0, 2).forEach((line, i) => parts.push(text(1180 + i * 52, line, 36, 500, "#cfdcff")));
  parts.push(text(H - 40, `Шабнам · Royal Home · ${input.date}`, 26, 600, "#8ea3d6"));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join("")}</svg>`;
}

export async function renderCelebrationCard(input: CelebrationCardInput): Promise<Buffer> {
  return sharp(Buffer.from(await celebrationCardSvg(input))).png({ compressionLevel: 9 }).toBuffer();
}
