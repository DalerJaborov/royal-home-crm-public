import { prisma } from "../db.js";
import { sendChatAction, setMessageReaction } from "../telegram/api.js";

/**
 * ЧЕЛОВЕЧЕСКИЙ ТЕМП ОТПРАВКИ ШАБНАМ (владелец 30.11.2026): «реакции ставит слишком быстро, мгновенно, человек даже не
 * видит: сделай от 2 до 10 секунд; отправка сообщений между собой от 2 до 7 секунд или до 9; длинные тексты и голосовые
 * не отправляются одним куском: несколько коротких, как человек пишет; и фото, и дальше вперемешку».
 *
 * ОДИН модуль на всю её отправку в группах и личке (assistantDelivery.ts, groupDoor.ts, реакции assistantBot.ts):
 *  - реакция: случайная задержка 2–10 с таймером (не `sleep` в потоке ответа Telegram), строго не быстрее 2 с;
 *  - пауза между сообщениями серии: 2–7 с, длиннее предыдущее сообщение — дольше (≈1 с на 27 знаков + 2–4 с), потолок 9 с;
 *    на время паузы «печатает…» (для голоса `record_voice`, для фото `upload_photo`) каждые 4 секунды;
 *  - длинная ЖИВАЯ речь режется на 2–5 коротких сообщений по смыслу; карточки, списки, таблицы, код, ссылки,
 *    сообщения с кнопками, подписи к фото и структурные ответы не режутся никогда;
 *  - длинный голосовой текст режется на 2–3 коротких голосовых с паузой 3–7 с.
 * Рубильник `shabnamHumanPacingEnabled` (по умолчанию ВКЛ), границы — Settings.shabnamPacing*Sec. Срочное («стоп»,
 * «хватит», подтверждения) идёт с `urgent: true` без задержек. Служебные уведомления сотрудникам (staffNotice) и
 * пуши сюда не относятся.
 *
 * Дедуп: отложенная реакция живёт ТОЛЬКО в памяти процесса — «не больше одного раза»: упал процесс, реакция теряется
 * и второй раз не уходит. Две реакции на одно сообщение, пока первая ждёт, дают одну (последний эмодзи).
 */

export interface PacingConfig {
  enabled: boolean;
  reactionMinMs: number;
  reactionMaxMs: number;
  pauseMinMs: number;
  pauseMaxMs: number;
  /** Потолок паузы после длинного сообщения (≈ «до 9 с»). */
  pauseCapMs: number;
}

export const DEFAULT_PACING: PacingConfig = {
  enabled: true, reactionMinMs: 2_000, reactionMaxMs: 10_000, pauseMinMs: 2_000, pauseMaxMs: 7_000, pauseCapMs: 9_000,
};
export const PACING_OFF: PacingConfig = { ...DEFAULT_PACING, enabled: false };
/** Реакция не быстрее двух секунд ни при каких настройках (владелец 30.11.2026). */
export const REACTION_FLOOR_MS = 2_000;
/** Пауза между голосовыми одной серии: 3–7 с. */
export const VOICE_GAP_MIN_MS = 3_000;
export const VOICE_GAP_MAX_MS = 7_000;
/** «Печатает…» живёт в Telegram около пяти секунд: обновляем раньше. */
const ACTION_REFRESH_MS = 4_000;

interface PacingRow {
  shabnamHumanPacingEnabled?: boolean | null;
  shabnamPacingReactionMinSec?: number | null;
  shabnamPacingReactionMaxSec?: number | null;
  shabnamPacingPauseMinSec?: number | null;
  shabnamPacingPauseMaxSec?: number | null;
  shabnamPacingPauseCapSec?: number | null;
}

const sec = (value: number | null | undefined, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? value * 1000 : fallback);

/** Настройки → границы с защитой от нелепых значений (минимум реакции 2 с, максимум не меньше минимума). */
export function normalizePacing(row: PacingRow | null | undefined): PacingConfig {
  const d = DEFAULT_PACING;
  const reactionMin = Math.max(REACTION_FLOOR_MS, sec(row?.shabnamPacingReactionMinSec, d.reactionMinMs));
  const pauseMin = Math.max(1_000, sec(row?.shabnamPacingPauseMinSec, d.pauseMinMs));
  const pauseMax = Math.max(pauseMin, sec(row?.shabnamPacingPauseMaxSec, d.pauseMaxMs));
  return {
    enabled: row?.shabnamHumanPacingEnabled ?? true,
    reactionMinMs: reactionMin,
    reactionMaxMs: Math.max(reactionMin, sec(row?.shabnamPacingReactionMaxSec, d.reactionMaxMs)),
    pauseMinMs: pauseMin,
    pauseMaxMs: pauseMax,
    pauseCapMs: Math.max(pauseMax, sec(row?.shabnamPacingPauseCapSec, d.pauseCapMs)),
  };
}

/** Один запрос в Settings на серию. Сбой чтения — темп включён по умолчанию (лучше пауза, чем потеря ответа). */
export async function loadPacing(): Promise<PacingConfig> {
  // Тесты (tests/setup.ts задаёт __rhPacingSleep): темп выключен, поведение прежнее; нужный темп тест передаёт параметром.
  if (globalThis.__rhPacingSleep !== undefined) return PACING_OFF;
  try {
    const row = await prisma.settings.findUnique({
      where: { id: "singleton" },
      select: {
        shabnamHumanPacingEnabled: true, shabnamPacingReactionMinSec: true, shabnamPacingReactionMaxSec: true,
        shabnamPacingPauseMinSec: true, shabnamPacingPauseMaxSec: true, shabnamPacingPauseCapSec: true,
      },
    });
    return normalizePacing(row);
  } catch {
    return DEFAULT_PACING;
  }
}

type Rand = () => number;
const between = (min: number, max: number, rand: Rand): number => Math.round(min + rand() * Math.max(0, max - min));

/** Задержка реакции: 2–10 с (границы из настроек), не меньше пола. */
export function reactionDelayMs(cfg: PacingConfig, rand: Rand = Math.random): number {
  return Math.max(REACTION_FLOOR_MS, between(cfg.reactionMinMs, cfg.reactionMaxMs, rand));
}

/** ≈1 с на 27 знаков печати. */
const MS_PER_CHAR = 1_000 / 27;

/**
 * Пауза перед следующим сообщением серии: обычно 2–7 с; после длинного предыдущего (больше ~120 знаков) — около
 * секунды на 27 знаков плюс 2–4 с, но не выше потолка (по умолчанию 9 с).
 */
export function pauseBeforeMs(cfg: PacingConfig, prevChars: number, rand: Rand = Math.random): number {
  const base = between(cfg.pauseMinMs, cfg.pauseMaxMs, rand);
  const byLength = prevChars > 120 ? Math.round(prevChars * MS_PER_CHAR + between(2_000, 4_000, rand)) : 0;
  return Math.min(cfg.pauseCapMs, Math.max(cfg.pauseMinMs, base, byLength));
}

export type SeriesKind = "text" | "voice" | "photo" | "video" | "sticker" | "gif";

/** Пауза между двумя сообщениями серии: голос после голоса — 3–7 с, остальное — по длине предыдущего. */
export function gapBetweenMs(cfg: PacingConfig, prev: SeriesKind, next: SeriesKind, prevChars: number, rand: Rand = Math.random): number {
  if (prev === "voice" && next === "voice") return between(VOICE_GAP_MIN_MS, VOICE_GAP_MAX_MS, rand);
  // Фото, видео, стикер и гифка «не читаются» по длине подписи: обычная пауза 2–7 с.
  return pauseBeforeMs(cfg, prev === "text" || prev === "voice" ? prevChars : 0, rand);
}

type ChatAction = "typing" | "record_voice" | "upload_photo" | "upload_video" | "choose_sticker";
const ACTION_FOR: Record<SeriesKind, ChatAction> = {
  text: "typing", voice: "record_voice", photo: "upload_photo", video: "upload_video", sticker: "choose_sticker", gif: "typing",
};
export const chatActionFor = (kind: SeriesKind): ChatAction => ACTION_FOR[kind];

// ── сон: один способ подменить в тестах (задержка 0), без новой переменной окружения ────────────────────────────
declare global {
  // eslint-disable-next-line no-var
  var __rhPacingSleep: ((ms: number) => Promise<void>) | undefined;
}
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Сон паузы. Тестам: `globalThis.__rhPacingSleep = async () => {}` в tests/setup.ts — задержка нулевая. */
export const pacingSleep = (ms: number): Promise<void> => (globalThis.__rhPacingSleep ?? realSleep)(ms);

/** «Печатает…» на время паузы: действие обновляется каждые 4 секунды, пока ждём. */
export async function showActionFor(chatId: string, kind: SeriesKind, waitMs: number, messageThreadId?: number, sleep: (ms: number) => Promise<void> = pacingSleep): Promise<void> {
  let left = waitMs;
  while (left > 0) {
    await (messageThreadId !== undefined
      ? sendChatAction(chatId, undefined, chatActionFor(kind), messageThreadId)
      : sendChatAction(chatId, undefined, chatActionFor(kind))).catch(() => undefined);
    const slice = Math.min(left, ACTION_REFRESH_MS);
    await sleep(slice);
    left -= slice;
  }
}

export interface SeriesStep<T> {
  kind: SeriesKind;
  /** Длина текста для расчёта паузы после этого шага. */
  chars?: number;
  send: () => Promise<T>;
}
export interface SeriesOptions {
  chatId: string;
  cfg?: PacingConfig;
  rand?: Rand;
  messageThreadId?: number;
  /** Задержка перед ПЕРВЫМ сообщением (самостоятельный пост «печатает…» 2–4 с). Ответ человеку: без задержки. */
  firstDelayMs?: readonly [number, number];
  /** Срочное («стоп», «хватит», подтверждения): без пауз. */
  urgent?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Серия сообщений в одном чате (текст, голос, фото, видео, стикер, гифка вперемешку): между ними пауза с «печатает…».
 * Шаги идут строго по порядку; ошибка шага уходит вызывающему, как и раньше (дальше серия не продолжается).
 */
export async function runPacedSeries<T>(steps: ReadonlyArray<SeriesStep<T>>, opts: SeriesOptions): Promise<T[]> {
  const cfg = opts.cfg ?? await loadPacing();
  const paced = cfg.enabled && !opts.urgent;
  const rand = opts.rand ?? Math.random;
  const sleep = opts.sleep ?? pacingSleep;
  const results: T[] = [];
  for (const [i, step] of steps.entries()) {
    if (paced) {
      const prev = steps[i - 1];
      const wait = i === 0
        ? (opts.firstDelayMs ? between(opts.firstDelayMs[0], opts.firstDelayMs[1], rand) : 0)
        : gapBetweenMs(cfg, prev!.kind, step.kind, prev!.chars ?? 0, rand);
      if (wait > 0) await showActionFor(opts.chatId, step.kind, wait, opts.messageThreadId, sleep);
    }
    results.push(await step.send());
  }
  return results;
}

// ── реакции ──────────────────────────────────────────────────────────────────────────────────────────────────
type ReactionDelivery = Awaited<ReturnType<typeof setMessageReaction>>;
interface PendingReaction { emoji: string; timer: ReturnType<typeof setTimeout> }
const pendingReactions = new Map<string, PendingReaction>();
const lastReactionDue = new Map<string, number>();

export interface ReactionOptions {
  cfg?: PacingConfig;
  rand?: Rand;
  /** Срочное: сразу. */
  urgent?: boolean;
  now?: () => number;
  send?: (chatId: string, messageId: number, emoji: string) => Promise<unknown>;
}

/**
 * Поставить реакцию через 2–10 с — таймером, поток ответа не ждёт. Порядок реакций в одном чате сохраняется
 * (следующая не раньше предыдущей). Возвращает: scheduled / duplicate (на это сообщение уже ждёт реакция,
 * заменён эмодзи) / immediate (темп выключен или срочно, ушла сразу).
 */
export async function reactPaced(chatId: string, messageId: number, emoji: string, opts: ReactionOptions = {}): Promise<"scheduled" | "duplicate" | "immediate"> {
  const cfg = opts.cfg ?? await loadPacing();
  const send = opts.send ?? ((c: string, m: number, e: string) => setMessageReaction(c, m, e));
  if (!cfg.enabled || opts.urgent) {
    await send(chatId, messageId, emoji).catch(() => undefined);
    return "immediate";
  }
  const key = `${chatId}:${messageId}`;
  const waiting = pendingReactions.get(key);
  if (waiting) { waiting.emoji = emoji; return "duplicate"; }
  const now = (opts.now ?? Date.now)();
  const own = now + reactionDelayMs(cfg, opts.rand);
  // Порядок: не раньше предыдущей реакции этого чата (но не позже потолка).
  const due = Math.min(now + cfg.reactionMaxMs, Math.max(own, (lastReactionDue.get(chatId) ?? 0) + 300));
  lastReactionDue.set(chatId, due);
  const entry: PendingReaction = {
    emoji,
    timer: setTimeout(() => {
      pendingReactions.delete(key);
      void send(chatId, messageId, entry.emoji).catch(() => undefined);
    }, Math.max(REACTION_FLOOR_MS, due - now)),
  };
  // Тихое завершение процесса не держим таймером реакции.
  (entry.timer as { unref?: () => void }).unref?.();
  pendingReactions.set(key, entry);
  if (lastReactionDue.size > 512) lastReactionDue.delete(lastReactionDue.keys().next().value as string);
  return "scheduled";
}

/** Реакция с ожиданием 2–10 с внутри хода (там, где результат доставки нужен вызывающему). */
export async function reactAfterDelay(chatId: string, messageId: number, emoji: string, opts: ReactionOptions & { sleep?: (ms: number) => Promise<void> } = {}): Promise<ReactionDelivery> {
  const cfg = opts.cfg ?? await loadPacing();
  if (cfg.enabled && !opts.urgent) await (opts.sleep ?? pacingSleep)(reactionDelayMs(cfg, opts.rand));
  return setMessageReaction(chatId, messageId, emoji);
}

/** Для тестов: сколько реакций ждёт и сброс. */
export function pendingReactionCount(): number { return pendingReactions.size; }
export function resetPacingForTests(): void {
  for (const entry of pendingReactions.values()) clearTimeout(entry.timer);
  pendingReactions.clear();
  lastReactionDue.clear();
}

// ── разрезание ───────────────────────────────────────────────────────────────────────────────────────────────
/** Длиннее — режем (владелец: «длинные тексты не одним куском»). */
export const SPLIT_OVER_CHARS = 220;
export const SPLIT_MAX_PARTS = 5;
const PART_TARGET_CHARS = 190;
/** Голос: 8–25 секунд ≈ 110–350 знаков (≈14 знаков в секунду). */
export const VOICE_SPLIT_OVER_CHARS = 260;
export const VOICE_PART_TARGET_CHARS = 240;
export const VOICE_MAX_PARTS = 3;

const segmenter = new Intl.Segmenter("ru", { granularity: "sentence" });

/**
 * Структура, которую резать нельзя: списки (пункты, нумерация), таблицы, код, ссылки, разметка-ссылки, строки
 * «Метка: значение» тремя и больше подряд (карточка объекта, сводка).
 */
const STRUCTURE = /(?:^|\n)\s*(?:[-•▪*]\s|\d+[.)]\s)|\|[^\n]*\||```|https?:\/\/|www\.|t\.me\/|\]\(|<a\s|<pre|<code|(?:^[^\n:]{1,40}:\s+\S[^\n]*(?:\n|$)){3,}/mu;

/** Живая речь: текст, который можно резать на реплики. */
export function isLiveSpeech(text: string): boolean {
  return !STRUCTURE.test(text);
}

function sentences(text: string): string[] {
  return [...segmenter.segment(text)].map((s) => s.segment.trim()).filter(Boolean);
}

/** Эмодзи в конце части переносим в начало (правило владельца: смайлик не в конце), длинное тире — запятая. */
export function tidyPart(part: string): string {
  let out = part.trim().replace(/\s*[—–]\s*/gu, ", ");
  const tail = /^(.*?[\p{L}\p{N}.,!?…)])\s*((?:[\p{Extended_Pictographic}‍️]\s*)+)$/su.exec(out);
  if (tail) out = `${tail[2]!.replace(/\s+/gu, "")} ${tail[1]!}`.trim();
  return out;
}

/** Предложение длиннее цели режем по пробелу, не посреди слова. */
function breakLong(sentence: string, target: number): string[] {
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > target * 1.25) {
    const cut = rest.lastIndexOf(" ", target);
    if (cut < target * 0.4) break;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut + 1).trim();
  }
  return [...out, rest];
}

function pack(units: string[], target: number, maxParts: number): string[] {
  const parts: string[] = [];
  for (const unit of units) {
    const last = parts[parts.length - 1];
    if (last !== undefined && (last.length < 45 || last.length + unit.length + 1 <= target * 0.8)) parts[parts.length - 1] = `${last} ${unit}`;
    else parts.push(unit);
  }
  // Короткий хвост приклеиваем к предыдущему.
  if (parts.length > 1 && parts[parts.length - 1]!.length < 30) parts.splice(parts.length - 2, 2, `${parts[parts.length - 2]} ${parts[parts.length - 1]}`);
  while (parts.length > maxParts) parts.splice(parts.length - 2, 2, `${parts[parts.length - 2]} ${parts[parts.length - 1]}`);
  return parts;
}

/**
 * Разрезать живую речь на 2–5 коротких сообщений по смыслу: сначала абзацы, потом предложения, слова не рвём.
 * Структура, ссылки, код, списки и короткий текст возвращаются как есть одним куском.
 */
export function splitLiveSpeech(text: string, over = SPLIT_OVER_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed || !isLiveSpeech(trimmed)) return [text];
  const paragraphs = trimmed.split(/\n\s*\n+/u).map((p) => p.trim()).filter(Boolean);
  if (trimmed.length <= over && paragraphs.length <= 2) return [text];
  const units: string[] = [];
  for (const paragraph of paragraphs) {
    const flat = paragraph.replace(/\s*\n\s*/gu, " ");
    if (flat.length <= PART_TARGET_CHARS) { units.push(flat); continue; }
    for (const sentence of sentences(flat)) units.push(...breakLong(sentence, PART_TARGET_CHARS));
  }
  // Абзацы — естественные границы: склеиваем только короткое.
  const parts = pack(units, PART_TARGET_CHARS, SPLIT_MAX_PARTS).map(tidyPart).filter(Boolean);
  return parts.length ? parts : [text];
}

/** Разрезать длинный голосовой текст на 2–3 коротких голосовых (по предложениям, ≈8–25 секунд каждое). */
export function splitVoiceSpeech(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= VOICE_SPLIT_OVER_CHARS) return [text];
  const units = sentences(trimmed.replace(/\s*\n\s*/gu, " ")).flatMap((s) => breakLong(s, VOICE_PART_TARGET_CHARS));
  const parts: string[] = [];
  for (const unit of units) {
    const last = parts[parts.length - 1];
    if (last !== undefined && last.length + unit.length + 1 <= VOICE_PART_TARGET_CHARS) parts[parts.length - 1] = `${last} ${unit}`;
    else parts.push(unit);
  }
  while (parts.length > VOICE_MAX_PARTS) parts.splice(parts.length - 2, 2, `${parts[parts.length - 2]} ${parts[parts.length - 1]}`);
  if (parts.length > 1 && parts[parts.length - 1]!.length < 40) parts.splice(parts.length - 2, 2, `${parts[parts.length - 2]} ${parts[parts.length - 1]}`);
  return parts.length ? parts : [text];
}
