import fs from "node:fs";
import path from "node:path";
import { narrationVoicelessRemix, propertyPriceTjs } from "@royal-home/shared";
import { prisma } from "../db.js";
import { videoHandoffDir } from "../upload.js";
import { framePrice, type FrameCurrency, type FrameFields } from "./clipPriceInFrame.js";
import { loadNarrationConfiguration } from "./narrationGeneration.js";
import { MUSIC_BASE_SOURCE, ownMusicReady } from "./narrationMusic.js";
import { NARRATION_CLOSED_STATUSES } from "./narrationOptOut.js";
import { narrationRate } from "./propertyNarration.js";
import { clipCountsAsPublished } from "./publishedClip.js";

/**
 * КУДА ДЕНЕТСЯ НОВЫЙ ГОЛОС (26.12.2026) — одно решение для обхода перемикса (narrationAutoFlow.ts::remixWanted) и для
 * слов человеку (narrationForecast.ts). Раньше обход молча возвращал null, а агент, нажавший «Одобрить», думал, что ролик
 * выйдет: №184, 192, 197 — озвучка готова и одобрена, а в сети неделями прежний ролик.
 *
 * MASTER — CRM кладёт голос на ролик без голоса от монтажёра. MUSIC — картинка вышедшего ролика + музыка библиотеки +
 * голос; `voiceless` — в вышедшем ролике голоса CRM не было, перевыпускаем только по просьбе человека
 * (PropertyNarrationVersion.releaseAskedAt), волны по старым роликам нет (решения владельца 12.11 и 18.11.2026).
 * MONTAJER — голос вклеивает монтажёр. NONE — ролик с новым голосом НЕ выйдет, `code` — почему.
 */
export type NarrationRouteRefusal =
  | "GONE" | "NARRATION_OFF" | "CLOSED" | "IN_MONTAGE" | "NO_CLIP"
  | "VOICELESS_OFF" | "MUSIC_OFF" | "NO_TRACKS" | "FILE_MISSING" | "PICTURE_OLD_PRICE";
export type NarrationClipRoute =
  | { kind: "MASTER"; published: boolean }
  | { kind: "MUSIC"; since: string; voiceless: boolean; picturePrice: PicturePrice; published: true }
  | { kind: "MONTAJER"; published: boolean }
  | { kind: "NONE"; code: NarrationRouteRefusal; picturePrice?: PicturePrice };

/** Цена, набранная монтажёром в кадр: NONE — её там нет, SAME — та же, OLD — другая (сумма и валюта как на картинке), UNKNOWN — узнать нельзя. */
export type PicturePrice = { status: "NONE" | "SAME" | "UNKNOWN" } | { status: "OLD"; amount: number; currency: FrameCurrency };
/**
 * Допуск, когда валюта на картинке и в карточке разная (сомони на картинке у долларового объекта и наоборот): сомони
 * там посчитаны по курсу дня монтажа, курс с тех пор сдвинулся (ревью #678). ОЦЕНКА: курс доллара к сомони за месяц
 * ходит в пределах 1–2 %, 3 % — с запасом; правку цены меньше 3 % у такого ролика сторож не увидит.
 */
export const PICTURE_CROSS_CURRENCY_SLACK = 0.03;
const sumText = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/gu, " ");
/** «1 367 000 сомони» / «$95 000» — как цена набрана на картинке. */
export function picturePriceText(p: { amount: number; currency: FrameCurrency }, lang: "ru" | "tg" = "ru"): string {
  return p.currency === "USD" ? `$${sumText(p.amount)}` : `${sumText(p.amount)} ${lang === "tg" ? "сомонӣ" : "сомони"}`;
}
/** Цена на картинке — по проверенным кадрам ролика (lib/clipPriceInFrame.ts, 28.12.2026); не проверено — UNKNOWN, без блокировки. */
export function picturePriceOf(p: FrameFields & { price: { toString(): string } | number | null; currency: string | null }, usdToTjs: number | null): PicturePrice {
  const shown = framePrice(p);
  if (shown === "none") return { status: "NONE" };
  if (shown === "unknown" || p.price == null) return { status: "UNKNOWN" };
  const native = Number(p.price.toString());
  const currency = p.currency === "USD" ? "USD" : "TJS";
  // Валюта та же — сравниваем как есть, без курса: в карточке и на картинке одна и та же сумма.
  if (shown.currency === currency) return Math.abs(shown.amount - native) < 1 ? { status: "SAME" } : { status: "OLD", ...shown };
  const card = propertyPriceTjs(p.price.toString(), currency, usdToTjs);
  const pictured = propertyPriceTjs(shown.amount, shown.currency, usdToTjs);
  if (!card || !pictured) return { status: "UNKNOWN" };
  return Math.abs(pictured - card) <= card * PICTURE_CROSS_CURRENCY_SLACK ? { status: "SAME" } : { status: "OLD", ...shown };
}

/**
 * Ролик без голоса от монтажёра — основа перемикса MASTER. Мастер машины (MACHINE, в нём мог остаться старый
 * голос) не используется вовсе; MUSIC_BASE — чистая картинка для своей музыки, звука в ней нет (ревью 18.11).
 */
export function editorMaster(p: { videoMasterStorageKey: string | null; videoMasterSource: string | null }): boolean {
  return !!p.videoMasterStorageKey && p.videoMasterSource !== "MACHINE" && p.videoMasterSource !== MUSIC_BASE_SOURCE;
}

const clipOnDisk = (publicPath: string | null) => !!publicPath && fs.existsSync(path.join(videoHandoffDir, path.basename(publicPath)));

/** `card` — цена, какой она станет (карточка подтверждения смены цены); без неё — цена карточки сейчас. */
export async function narrationClipRoute(propertyId: string, card?: { price: number; currency: string }): Promise<NarrationClipRoute> {
  const found = await prisma.property.findUnique({ where: { id: propertyId } });
  const p = found && { ...found, ...(card ?? {}) };
  if (!p || p.deletedAt) return { kind: "NONE", code: "GONE" };
  if (p.narrationOff) return { kind: "NONE", code: "NARRATION_OFF" };
  if (NARRATION_CLOSED_STATUSES.some((s) => s === p.status)) return { kind: "NONE", code: "CLOSED" };
  if (p.videoHandoffStatus === "QUEUED" || p.videoHandoffStatus === "SENT_TO_EDITOR") return { kind: "NONE", code: "IN_MONTAGE" };
  const published = await clipCountsAsPublished(p.id, p);
  if (p.videoHandoffStatus !== "RECEIVED") return { kind: "NONE", code: "NO_CLIP" };
  if (editorMaster(p)) return { kind: "MASTER", published };
  if (!p.videoHandoffFinalPath) return { kind: "NONE", code: "NO_CLIP" };
  // Ролик сдан без голоса и ещё не вышел — прежний путь: «вклейте голос» монтажёру.
  if (!published) return { kind: "MONTAJER", published };
  const voiced = p.videoMasterNarrationVersionId
    ?? (await prisma.propertyNarrationDelivery.findFirst({ where: { propertyId, status: "SENT" }, select: { id: true } }))?.id ?? null;
  const { config } = await loadNarrationConfiguration({ clones: "all" });
  // Момент включения «своей музыки»: одобренное раньше CRM сама не выпускает (ревью 18.11: без волны старых роликов).
  const since = await ownMusicReady(config) ? config.ownMusicRemixSince : undefined;
  if (voiced) return since ? { kind: "MUSIC", since, voiceless: false, published: true, picturePrice: picturePriceOf(p, await rateFor(p)) } : { kind: "MONTAJER", published };
  if (!narrationVoicelessRemix(config)) return { kind: "NONE", code: "VOICELESS_OFF" };
  if (!since) return { kind: "NONE", code: config.ownMusicRemix === true && config.ownMusicRemixSince ? "NO_TRACKS" : "MUSIC_OFF" };
  // Чистой картинки ещё нет и сам ролик с диска убран — собирать не из чего.
  if (p.videoMasterSource !== MUSIC_BASE_SOURCE && !clipOnDisk(p.videoHandoffFinalPath)) return { kind: "NONE", code: "FILE_MISSING" };
  const picturePrice = picturePriceOf(p, await rateFor(p));
  // Голос назвал бы новую цену, а в кадре осталась бы старая: такой ролик по просьбе не собираем, нужен перемонтаж.
  if (picturePrice.status === "OLD") return { kind: "NONE", code: "PICTURE_OLD_PRICE", picturePrice };
  return { kind: "MUSIC", since, voiceless: true, picturePrice, published: true };
}
const rateFor = async (p: { currency: string | null }) => (p.currency === "USD" ? narrationRate() : null);
