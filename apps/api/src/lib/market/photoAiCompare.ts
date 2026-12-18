import { promises as fs } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { callGemini } from "../../ai/geminiClient.js";
import type { ImageInput } from "../../ai/shared.js";
import { prisma } from "../../db.js";
import { uploadsDir } from "../../upload.js";
import { automationSwitchOn } from "../automationSwitches.js";
import { describeError } from "../describeError.js";
import { dushanbeStartOfToday } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { fetchImage, listingPhotoUrls } from "./photoHash.js";

/**
 * СВЕРКА ФОТО «НАШ ОБЪЕКТ ↔ ОБЪЯВЛЕНИЕ» МОДЕЛЬЮ (29.11.2026). Отпечаток фото (photoHash.ts) ловит только перезалитые
 * те же снимки; собственник часто снимает заново — другой ракурс, другое время. Для пар «возможно» (точка на карте или
 * параметры без независимого подтверждения) модель смотрит фото обеих сторон «глазами».
 *
 * Проверено вживую 29.11 на 5 парах (scratchpad/photomatch/GEMINI-REPORT.md): обе настоящие «та же» найдены (98 и 100),
 * ложных «same» нет; ~$0,04 за пару. Отсюда правила:
 *  - доверяем только «same» с уверенностью ≥ AI_SAME_MIN_CONFIDENCE (90) И хотя бы одному независимому признаку
 *    (этаж, этажность, точка рядом) — тогда пара «точно»; 70–89 — пометка «возможно», агенту не пишем;
 *  - flash первым, pro — только если flash сказал unsure или уверенность < 70;
 *  - пара не чаще раза в неделю, не больше AI_PAIRS_PER_DAY пар в сутки (Душанбе), рубильник shabnamPhotoAiEnabled.
 */

export const AI_SAME_MIN_CONFIDENCE = 90;
export const AI_MAYBE_MIN_CONFIDENCE = 70;
export const AI_PAIRS_PER_DAY = 50;
export const AI_RECHECK_DAYS = 7;
/**
 * УВЕРЕННОЕ «РАЗНЫЕ» ПЕРЕПРОВЕРЯЕТСЯ РАЗ В МЕСЯЦ, А НЕ В НЕДЕЛЮ (17.12.2026, разбор счёта Google).
 * Пара «разные» с уверенностью ≥ AI_MAYBE_MIN_CONFIDENCE остаётся «возможно» по другим признакам и раньше
 * каждые 7 дней снова уходила модели (до 50 пар в сутки, ~$0,04 за пару): те же фото — тот же ответ.
 * Объявление может обновить фото, поэтому не «никогда», а раз в 30 дней. «Не уверена» и слабое «разные» — как было.
 */
export const AI_FINAL_RECHECK_DAYS = 30;
/** Сбой сверки (нет фото, пустой или испорченный ответ модели): повтор не раньше чем через столько часов. */
export const AI_ERROR_RETRY_HOURS = 24;
export const AI_ERROR = "error";
const MAX_PHOTOS = 6;
const AI_TIMEOUT_MS = 90_000;
const FLASH_MODEL = process.env.PHOTO_AI_FLASH_MODEL || "gemini-3.7-flash";
const PRO_MODEL = process.env.PHOTO_AI_PRO_MODEL || "gemini-3.1-pro-preview";

export const PHOTO_AI_PROMPT = `Ты эксперт по недвижимости. Ниже два набора фото. Набор A — фото нашей квартиры (до 6). Набор B — фото из объявления на другой площадке. Определи: B показывает ТУ ЖЕ САМУЮ квартиру, что и A (возможно, с другого ракурса или в другое время)?
Правила:
- Ищи индивидуальные признаки: планировка и расположение комнат, вид из окна, форма и расположение окон, двери, плитка и её раскладка, потолок (формы, ниши, споты), пол, ремонт и мебель, фасад/дом.
- Типовая отделка застройщика (белые стены, одинаковые двери, серая стяжка, стандартные окна) НЕ доказательство: в доме десятки одинаковых квартир.
- Фото фасада/плана этажа/двора доказывает только тот же дом, не ту же квартиру.
- Если фото слишком разные по состоянию (у нас голая стройка, там ремонт) и нет общих неизменных деталей — unsure или different, не гадай.
Ответь ТОЛЬКО JSON: {"verdict":"same|different|unsure","confidence":0-100,"matched":["признак: что совпало"],"mismatches":["что расходится"],"reasoning":"1-3 предложения по-русски"}`;

export interface AiVerdict {
  verdict: "same" | "different" | "unsure";
  confidence: number;
  reasoning?: string;
}

/** Ответ модели → вердикт. Pro отдаёт массив из одного объекта, flash — объект: разбираем оба (отчёт 29.11). */
export function parseAiVerdict(raw: unknown): AiVerdict | null {
  const obj = Array.isArray(raw) ? raw[0] : raw;
  if (!obj || typeof obj !== "object") return null;
  const v = String((obj as { verdict?: unknown }).verdict ?? "").toLowerCase();
  const c = Number((obj as { confidence?: unknown }).confidence);
  if (v !== "same" && v !== "different" && v !== "unsure") return null;
  return { verdict: v, confidence: Number.isFinite(c) ? Math.max(0, Math.min(100, Math.round(c))) : 0, reasoning: String((obj as { reasoning?: unknown }).reasoning ?? "").slice(0, 300) };
}

async function toImage(buf: Buffer | null): Promise<ImageInput | null> {
  if (!buf) return null;
  try {
    const jpeg = await sharp(buf).rotate().resize(768, 768, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    return { mediaType: "image/jpeg", data: jpeg.toString("base64") };
  } catch {
    return null;
  }
}

async function ask(model: string, images: ImageInput[], countA: number, signal: AbortSignal): Promise<AiVerdict | null> {
  const raw = await callGemini<unknown>({
    endpoint: "market_photo_compare",
    system: PHOTO_AI_PROMPT,
    user: `Первые ${countA} фото — набор A (наша квартира), остальные ${images.length - countA} — набор B (объявление).`,
    images,
    maxTokens: 800,
    preferModel: model,
    signal,
  });
  return parseAiVerdict(raw);
}

/** Сравнить фото пары. null — нечего сравнивать или модель не ответила (сбой в журнале). */
export async function comparePairPhotos(ownUrls: readonly string[], listingSource: string, listingRaw: unknown): Promise<AiVerdict | null> {
  const ours = (await Promise.all(ownUrls.slice(0, MAX_PHOTOS).map((u) => fs.readFile(path.join(uploadsDir, path.basename(u))).catch(() => null).then(toImage))))
    .filter((x): x is ImageInput => x !== null);
  const theirs = (await Promise.all(listingPhotoUrls(listingSource, listingRaw, MAX_PHOTOS).map((u) => fetchImage(u).then(toImage))))
    .filter((x): x is ImageInput => x !== null);
  if (ours.length === 0 || theirs.length === 0) return null;
  const signal = AbortSignal.timeout(AI_TIMEOUT_MS);
  const flash = await ask(FLASH_MODEL, [...ours, ...theirs], ours.length, signal);
  if (flash && flash.verdict !== "unsure" && flash.confidence >= AI_MAYBE_MIN_CONFIDENCE) return flash;
  return (await ask(PRO_MODEL, [...ours, ...theirs], ours.length, signal)) ?? flash;
}

/** Независимый признак в причинах пары: этаж, этажность, точка рядом или «тот же объект» по точке. */
export function hasIndependentSign(reasons: ReadonlyArray<{ code: string }>): boolean {
  return reasons.some((r) => r.code === "floor" || r.code === "totalFloors" || r.code === "near" || r.code === "geo");
}

/** Причина для пары по вердикту: «точно» добавляет photoAi; 70–89 — пометка без смены уверенности. */
export function aiReason(v: AiVerdict): { code: "photoAi" | "photoAiMaybe"; label: string } | null {
  if (v.verdict !== "same") return null;
  if (v.confidence >= AI_SAME_MIN_CONFIDENCE) return { code: "photoAi", label: `ИИ сверил фото: та же квартира (${v.confidence}%)` };
  if (v.confidence >= AI_MAYBE_MIN_CONFIDENCE) return { code: "photoAiMaybe", label: `ИИ: возможно та же квартира (${v.confidence}%), проверьте` };
  return null;
}

/**
 * Прогон по парам «возможно»: не сверенные за неделю, у объекта есть фото, объявление живое. В пределах суточного
 * бюджета. Возвращает, сколько пар сверено и сколько стали «точно».
 */
export async function runPhotoAiChecks(
  isMaybe: (reasons: unknown) => boolean,
  now = new Date(),
  compare: typeof comparePairPhotos = comparePairPhotos,
): Promise<{ checked: number; upgraded: number }> {
  if (!(await automationSwitchOn("shabnamPhotoAiEnabled"))) return { checked: 0, upgraded: 0 };
  const usedToday = await prisma.propertyMarketMatch.count({ where: { aiCheckedAt: { gte: dushanbeStartOfToday(now) } } });
  let left = AI_PAIRS_PER_DAY - usedToday;
  if (left <= 0) return { checked: 0, upgraded: 0 };
  const rows = await prisma.propertyMarketMatch.findMany({
    where: {
      status: { in: ["CANDIDATE", "CONFIRMED"] },
      listing: { isActive: true, photoCount: { gt: 0 } },
      property: { status: "AVAILABLE", deletedAt: null, photos: { some: {} } },
      OR: [
        { aiCheckedAt: null },
        { aiVerdict: { in: ["same", "unsure"] }, aiCheckedAt: { lt: new Date(now.getTime() - AI_RECHECK_DAYS * 86_400_000) } },
        {
          aiVerdict: "different",
          OR: [{ aiConfidence: null }, { aiConfidence: { lt: AI_MAYBE_MIN_CONFIDENCE } }],
          aiCheckedAt: { lt: new Date(now.getTime() - AI_RECHECK_DAYS * 86_400_000) },
        },
        // Уверенное «разные» — не раз в неделю, а раз в месяц (см. AI_FINAL_RECHECK_DAYS).
        {
          aiVerdict: "different",
          aiConfidence: { gte: AI_MAYBE_MIN_CONFIDENCE },
          aiCheckedAt: { lt: new Date(now.getTime() - AI_FINAL_RECHECK_DAYS * 86_400_000) },
        },
        { aiVerdict: AI_ERROR, aiCheckedAt: { lt: new Date(now.getTime() - AI_ERROR_RETRY_HOURS * 3_600_000) } },
      ],
    },
    select: {
      id: true, reasons: true,
      property: { select: { photos: { select: { url: true }, orderBy: { order: "asc" }, take: MAX_PHOTOS } } },
      listing: { select: { source: true, raw: true } },
    },
    orderBy: { foundAt: "desc" },
    take: 200,
  });
  let checked = 0;
  let upgraded = 0;
  for (const r of rows) {
    if (left <= 0) break;
    if (!isMaybe(r.reasons)) continue;
    left--;
    checked++;
    let verdict: AiVerdict | null = null;
    try {
      verdict = await compare(r.property.photos.map((p) => p.url), r.listing.source, r.listing.raw);
    } catch (err) {
      void logSystemError("ai", `Сверка фото пары с площадкой не удалась: ${describeError(err)}`, { dedupKey: "market-photo-ai" });
    }
    if (!verdict) {
      // Пустой или испорченный ответ, нет фото с одной из сторон — «сбой», повтор через сутки: иначе пара каждые
      // 6 часов съедала бы место в суточном бюджете.
      await prisma.propertyMarketMatch.update({ where: { id: r.id }, data: { aiCheckedAt: now, aiVerdict: AI_ERROR, aiConfidence: null } });
      continue;
    }
    const reasons = (Array.isArray(r.reasons) ? r.reasons : []) as Array<{ code: string; label: string }>;
    const extra = aiReason(verdict);
    const keep = reasons.filter((x) => x.code !== "photoAi" && x.code !== "photoAiMaybe");
    const next = extra && (extra.code === "photoAiMaybe" || hasIndependentSign(keep)) ? [...keep, extra] : keep;
    if (extra?.code === "photoAi" && hasIndependentSign(keep)) upgraded++;
    await prisma.propertyMarketMatch.update({
      where: { id: r.id },
      data: { aiCheckedAt: now, aiVerdict: verdict.verdict, aiConfidence: verdict.confidence, reasons: next as never },
    });
  }
  return { checked, upgraded };
}
