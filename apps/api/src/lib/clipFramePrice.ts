/**
 * ЕСТЬ ЛИ ЦЕНА НА КАРТИНКЕ ГОТОВОГО РОЛИКА — ПО КАДРАМ (28.12.2026).
 *
 * Прежний признак (строка «Цена:» в задании монтажёру) врал: у №184 строка в задании была, а на картинке цены нет, и
 * CRM требовала ненужный перемонтаж. Здесь шесть кадров ролика ровно по его длине (ffmpeg, один процесс, предел
 * 30 с) смотрит модель Gemini и отвечает JSON: видна ли цена и какая сумма. Ответ ложится на объект вместе с путём
 * ролика (`clipFramePriceFor`) — второй раз тот же ролик не смотрим; новый ролик — новая проверка.
 *
 * Расход: шесть кадров 540 px ≈ 2 тыс. входных токенов, ответ ≈ 50 токенов — доли цента за проверку (ОЦЕНКА по
 * прайсу Gemini Flash). Потолок — CLIP_FRAME_CHECKS_PER_DAY проверок в сутки по Душанбе; дневной предел расходов на
 * ИИ (ai/dailySpendCap.ts) этот вызов тоже останавливает. Не ответила модель, нет файла, потолок — `null`: ответа нет,
 * признак остаётся «неизвестно» и ничего не блокирует (lib/clipPriceInFrame.ts).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { prisma } from "../db.js";
import { callAiText, type ImageInput } from "../ai/client.js";
import { videoHandoffDir } from "../upload.js";
import { checkedFrameVerdict, type FrameVerdict } from "./clipPriceInFrame.js";
import { dushanbeStartOfToday } from "./dushanbeTime.js";
import { probeDurationSec, runFfmpeg } from "./ffmpeg.js";
import { logSystemError } from "./systemError.js";

export const CLIP_FRAME_PRICE_JOB_TYPE = "clip-frame-price";
export const CLIP_FRAME_CHECKS_PER_DAY = 40;
const FRAME_COUNT = 6;
const FFMPEG_TIMEOUT_MS = 30_000;
const AI_TIMEOUT_MS = 60_000;

const PROMPT =
  "Ты смотришь кадры рекламного ролика квартиры. Нужно одно: набрана ли НА КАРТИНКЕ (текстом поверх видео, плашкой, " +
  "титром) цена объекта. Цена — сумма денег: «1 290 000 с.», «890 000 сомони», «$95 000», «нарх». Комнаты, площадь " +
  "(«105 кв»), этаж, адрес, телефон и номер объекта ценой НЕ считаются. Ответь только JSON: " +
  '{"price_shown": true|false, "amount": "цифры суммы как написаны"|null, "currency": "TJS"|"USD"|null}.';

type Answer = { price_shown?: unknown; amount?: unknown; currency?: unknown };

/** Ответ модели → вердикт; null — ответ непонятный. Доллары на картинке суммой в сомони не считаем: сумма null. */
export function parseFramePriceAnswer(raw: unknown): FrameVerdict | null {
  const a = (Array.isArray(raw) ? raw[0] : raw) as Answer | null;
  if (!a || typeof a !== "object" || typeof a.price_shown !== "boolean") return null;
  if (!a.price_shown) return { status: "NONE" };
  const digits = typeof a.amount === "string" || typeof a.amount === "number" ? String(a.amount).replace(/\D/g, "") : "";
  const amount = digits && a.currency !== "USD" ? Number(digits) : null;
  return { status: "PRICE", amount: amount && amount > 0 ? amount : null };
}

/** Кадры ролика ровно по длине: JPEG 540 px по ширине. Пусто — файла нет или ffmpeg не справился. */
async function extractFrames(file: string): Promise<ImageInput[]> {
  const duration = (await probeDurationSec(file)) ?? 30;
  const dir = path.join(os.tmpdir(), `clip-frames-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const fps = Math.max(FRAME_COUNT / Math.max(duration, 1), 0.01).toFixed(4);
    await runFfmpeg({ label: "кадры ролика для проверки цены", timeoutMs: FFMPEG_TIMEOUT_MS,
      args: ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", `fps=${fps},scale=540:-2`, "-frames:v", String(FRAME_COUNT), "-q:v", "5", path.join(dir, "f%02d.jpg")] });
    const names = (await fs.readdir(dir)).filter((n) => n.endsWith(".jpg")).sort();
    return Promise.all(names.map(async (n) => ({ mediaType: "image/jpeg", data: (await fs.readFile(path.join(dir, n))).toString("base64") })));
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface ClipFramePriceDeps {
  frames?: (file: string) => Promise<ImageInput[]>;
  ask?: (images: ImageInput[]) => Promise<unknown>;
}

/**
 * Проверить ролик объекта (если ещё не проверен) и записать ответ. Возвращает вердикт для ТЕКУЩЕГО ролика или null.
 * Идемпотентно: проверенный ролик второй раз не смотрим. Не бросает.
 */
export async function checkClipFramePrice(propertyId: string, deps: ClipFramePriceDeps = {}): Promise<FrameVerdict | null> {
  try {
    const p = await prisma.property.findUnique({ where: { id: propertyId },
      select: { deletedAt: true, shortId: true, videoHandoffFinalPath: true, videoHandoffLastFactsText: true, clipFramePriceFor: true, clipFramePriceStatus: true, clipFramePriceTjs: true } });
    if (!p || p.deletedAt || !p.videoHandoffFinalPath?.startsWith("/uploads/")) return null;
    const done = checkedFrameVerdict(p);
    if (done) return done;
    const today = await prisma.property.count({ where: { clipFramePriceCheckedAt: { gte: dushanbeStartOfToday() } } });
    if (today >= CLIP_FRAME_CHECKS_PER_DAY) {
      void logSystemError("ai", `Проверка цены на картинке роликов: дневной потолок ${CLIP_FRAME_CHECKS_PER_DAY} исчерпан, остальные завтра`, { dedupKey: "clip-frame-price-cap" });
      return null;
    }
    const file = path.join(videoHandoffDir, path.basename(p.videoHandoffFinalPath));
    const images = await (deps.frames ?? extractFrames)(file).catch(() => [] as ImageInput[]);
    if (!images.length) {
      void logSystemError("video-handoff", `Объект №${p.shortId}: кадры ролика для проверки цены не достались (файла нет или ffmpeg)`, { dedupKey: `clip-frame-price-frames:${propertyId}` });
      return null;
    }
    const raw = await (deps.ask ?? ((imgs: ImageInput[]) => callAiText<unknown>({ endpoint: "clip_frame_price", system: PROMPT,
      user: `Кадров: ${imgs.length}, по порядку от начала ролика к концу.`, images: imgs, maxTokens: 300, simple: true, signal: AbortSignal.timeout(AI_TIMEOUT_MS) })))(images);
    const verdict = parseFramePriceAnswer(raw);
    if (!verdict) {
      void logSystemError("ai", `Объект №${p.shortId}: модель не ответила, есть ли цена на картинке ролика`, { dedupKey: "clip-frame-price-answer" });
      return null;
    }
    // Ролик могли заменить, пока смотрели: ответ пишем только к тому пути, который смотрели.
    await prisma.property.updateMany({ where: { id: propertyId, videoHandoffFinalPath: p.videoHandoffFinalPath },
      data: { clipFramePriceFor: p.videoHandoffFinalPath, clipFramePriceStatus: verdict.status, clipFramePriceTjs: verdict.status === "PRICE" ? verdict.amount : null, clipFramePriceCheckedAt: new Date() } });
    return verdict;
  } catch (err) {
    void logSystemError("video-handoff", `Объект ${propertyId}: проверка цены на картинке ролика упала — ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "clip-frame-price-fail" });
    return null;
  }
}
