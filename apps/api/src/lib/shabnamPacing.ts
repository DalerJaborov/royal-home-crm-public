import { AsyncLocalStorage } from "node:async_hooks";
import { prisma } from "../db.js";
import { placeEmoji } from "./emojiPlacement.js";
import { sendChatAction, setMessageReaction } from "../telegram/api.js";
import { isShuttingDown } from "./shutdownState.js";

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
/**
 * Остановка процесса (выкат) посреди паузы: сон обрывается. Ответ помощницы отмечается обработанным только после
 * доставки, остановка ждёт фон 2,5 с, а серия идёт до ~45 с — недосланный ход Telegram пришлёт снова, и первые
 * куски пришли бы второй раз (ревью 30.11.2026). Поэтому при остановке паузы не спим, остаток уходит сразу.
 */
const SHUTDOWN_POLL_MS = 250;
const realSleep = async (ms: number): Promise<void> => {
  let left = ms;
  while (left > 0 && !isShuttingDown()) {
    const slice = Math.min(left, SHUTDOWN_POLL_MS);
    await new Promise((resolve) => setTimeout(resolve, slice));
    left -= slice;
  }
};
/** Сон паузы. Тестам: `globalThis.__rhPacingSleep = async () => {}` в tests/setup.ts — задержка нулевая. */
export const pacingSleep = (ms: number): Promise<void> => (globalThis.__rhPacingSleep ?? realSleep)(ms);

/** «Печатает…» на время паузы: действие обновляется каждые 4 секунды, пока ждём. */
export async function showActionFor(chatId: string, kind: SeriesKind, waitMs: number, messageThreadId?: number, sleep: (ms: number) => Promise<void> = pacingSleep): Promise<void> {
  let left = waitMs;
  while (left > 0 && !isShuttingDown()) {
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

// ── общий слот помощницы: сон его не держит (ревью 30.11.2026) ──────────────────────────────────────────────
/**
 * Ход помощницы идёт в одном из восьми общих слотов (telegram/assistantBot.ts, withAssistantSlot). Пауза «печатает…»
 * не работа: на время паузы слот отдаётся следующему ходу и забирается обратно вне очереди (начатая серия не стоит за
 * новыми вопросами). Слот передаёт сам withAssistantSlot через runWithPacingYield; вне хода (крон, «жизнь») — как было.
 */
export interface PacingSlotYield { release(): void; reacquire(): Promise<void> }
interface YieldState { slot: PacingSlotYield; depth: number }
const slotYield = new AsyncLocalStorage<YieldState>();
export function runWithPacingYield<T>(slot: PacingSlotYield, work: () => Promise<T>): Promise<T> {
  return slotYield.run({ slot, depth: 0 }, work);
}
/** Ожидание (пауза, очередь серии чата) без общего слота помощницы. */
export async function withoutAssistantSlot<T>(wait: () => Promise<T>): Promise<T> {
  const state = slotYield.getStore();
  if (!state) return wait();
  if (state.depth++ === 0) state.slot.release();
  try {
    return await wait();
  } finally {
    if (--state.depth === 0) await state.slot.reacquire();
  }
}

// ── серия одного чата: не перемешивается с чужой и останавливается по «стоп» (ревью 30.11.2026) ─────────────
const chatSeriesTail = new Map<string, Promise<void>>();
/** Дольше этого чужая серия не держит следующую (зависший Telegram не запирает чат). */
export const CHAT_SERIES_WAIT_CEILING_MS = 120_000;

/**
 * Серии двух людей в одной группе идут по очереди, а не вперемешку: у них разные очереди ходов, и без этого куски
 * ответов чередовались (ответ-цитата есть только у первого куска — не видно, чей ответ). Срочное очередь не ждёт.
 * Возвращает функцию «серия закончилась».
 */
export async function enterChatSeries(chatId: string): Promise<() => void> {
  const prior = chatSeriesTail.get(chatId);
  const before = prior ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((resolve) => { done = resolve; });
  const tail = before.then(() => mine);
  chatSeriesTail.set(chatId, tail);
  const leave = () => {
    done();
    if (chatSeriesTail.get(chatId) === tail) chatSeriesTail.delete(chatId);
  };
  // Чат свободен — ждать нечего, слот не отдаём.
  if (!prior) return leave;
  let ceiling: ReturnType<typeof setTimeout> | undefined;
  await withoutAssistantSlot(() => Promise.race([
    before,
    new Promise<void>((resolve) => {
      ceiling = setTimeout(resolve, CHAT_SERIES_WAIT_CEILING_MS);
      (ceiling as { unref?: () => void }).unref?.();
    }),
  ])).finally(() => clearTimeout(ceiling));
  return leave;
}

const chatStopGen = new Map<string, number>();
/**
 * «Стоп», «помолчи», «хватит» (в этом процессе): начатая серия в этом чате дальше не идёт, ждущие реакции снимаются.
 * Другой процесс узнаёт о тишине по базе (groupMuteWatch) — перед каждым следующим куском.
 */
export function stopPacedSeries(chatId: string): void {
  chatStopGen.set(chatId, (chatStopGen.get(chatId) ?? 0) + 1);
  if (chatStopGen.size > 1024) chatStopGen.delete(chatStopGen.keys().next().value as string);
  for (const [key, entry] of pendingReactions) {
    if (!key.startsWith(`${chatId}:`)) continue;
    clearTimeout(entry.timer);
    pendingReactions.delete(key);
  }
}

/** Тишина группы, наступившая ПОСЛЕ начала серии (другой процесс или инструмент тишины). Личку не касается. */
async function groupMuteWatch(chatId: string): Promise<() => Promise<boolean>> {
  if (!chatId.startsWith("-")) return async () => true;
  const read = async (): Promise<number | null | undefined> => {
    try {
      const row = await prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { proactiveMutedUntil: true } });
      return row?.proactiveMutedUntil?.getTime() ?? null;
    } catch {
      return undefined; // база недоступна — серию не рвём
    }
  };
  const start = await read();
  return async () => {
    const current = await read();
    return !(typeof current === "number" && current > Date.now() && current !== start);
  };
}

/**
 * Можно ли слать следующий кусок серии: не было «стоп» в этом процессе и группа не замолчала после начала серии.
 * Срочное и серия без пауз не проверяются (всё уходит сразу, как раньше).
 */
export async function seriesGuard(chatId: string): Promise<() => Promise<boolean>> {
  const gen = chatStopGen.get(chatId) ?? 0;
  const muted = await groupMuteWatch(chatId);
  return async () => (chatStopGen.get(chatId) ?? 0) === gen && await muted();
}

/**
 * Серия сообщений в одном чате (текст, голос, фото, видео, стикер, гифка вперемешку): между ними пауза с «печатает…».
 * Шаги идут строго по порядку; ошибка шага уходит вызывающему, как и раньше (дальше серия не продолжается).
 * «Стоп» посреди серии: следующие шаги не уходят (результатов меньше, чем шагов). Серия чата не перемешивается с другой.
 */
export async function runPacedSeries<T>(steps: ReadonlyArray<SeriesStep<T>>, opts: SeriesOptions): Promise<T[]> {
  const cfg = opts.cfg ?? await loadPacing();
  const paced = cfg.enabled && !opts.urgent;
  const rand = opts.rand ?? Math.random;
  const sleep = opts.sleep ?? pacingSleep;
  const results: T[] = [];
  const stillWanted = paced ? await seriesGuard(opts.chatId) : null;
  const leave = paced ? await enterChatSeries(opts.chatId) : () => undefined;
  try {
    for (const [i, step] of steps.entries()) {
      if (paced) {
        const prev = steps[i - 1];
        const wait = i === 0
          ? (opts.firstDelayMs ? between(opts.firstDelayMs[0], opts.firstDelayMs[1], rand) : 0)
          : gapBetweenMs(cfg, prev!.kind, step.kind, prev!.chars ?? 0, rand);
        if (wait > 0) await withoutAssistantSlot(() => showActionFor(opts.chatId, step.kind, wait, opts.messageThreadId, sleep));
        if (stillWanted && !(await stillWanted())) break;
      }
      results.push(await step.send());
    }
  } finally {
    leave();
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
  /** Перед отправкой по таймеру: false — не ставить (группа замолчала, пока реакция ждала). */
  beforeSend?: () => Promise<boolean>;
  /** Итог доставки (например, «unavailable» — реакции в группе запрещены, ответить словами). Ошибки здесь глотаются. */
  onDelivered?: (delivery: ReactionDelivery | "skipped" | undefined) => unknown;
}

/**
 * Поставить реакцию через 2–10 с — таймером, поток ответа не ждёт (ревью 30.11.2026: ожидание внутри хода держало
 * очередь всей группы, а в поллере — всех чатов). Порядок реакций в одном чате сохраняется (следующая не раньше
 * предыдущей). Возвращает: scheduled / duplicate (на это сообщение уже ждёт реакция, заменён эмодзи) / immediate
 * (темп выключен или срочно, ушла сразу). Итог доставки — в `onDelivered`, когда реакция ушла.
 */
export async function reactPaced(chatId: string, messageId: number, emoji: string, opts: ReactionOptions = {}): Promise<"scheduled" | "duplicate" | "immediate"> {
  const cfg = opts.cfg ?? await loadPacing();
  const send = opts.send ?? ((c: string, m: number, e: string) => setMessageReaction(c, m, e));
  const deliver = async (finalEmoji: string): Promise<void> => {
    let delivery: ReactionDelivery | "skipped" | undefined;
    try {
      if (opts.beforeSend && !(await opts.beforeSend())) delivery = "skipped";
      else delivery = await send(chatId, messageId, finalEmoji) as ReactionDelivery | undefined;
    } catch {
      delivery = undefined;
    }
    try { await opts.onDelivered?.(delivery); } catch { /* вызывающий сам пишет в журнал */ }
  };
  if (!cfg.enabled || opts.urgent) {
    await deliver(emoji);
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
      if (pendingReactions.get(key) !== entry) return;
      pendingReactions.delete(key);
      void deliver(entry.emoji);
    }, Math.max(REACTION_FLOOR_MS, due - now)),
  };
  // Тихое завершение процесса не держим таймером реакции.
  (entry.timer as { unref?: () => void }).unref?.();
  pendingReactions.set(key, entry);
  if (lastReactionDue.size > 512) lastReactionDue.delete(lastReactionDue.keys().next().value as string);
  return "scheduled";
}

/** Для тестов: сколько реакций ждёт и сброс. */
export function pendingReactionCount(): number { return pendingReactions.size; }
export function resetPacingForTests(): void {
  for (const entry of pendingReactions.values()) clearTimeout(entry.timer);
  pendingReactions.clear();
  lastReactionDue.clear();
  chatSeriesTail.clear();
  chatStopGen.clear();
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

/**
 * Часть живой речи: смайлик в конец без точки (владелец 30.11.2026, lib/emojiPlacement.ts), длинное тире — запятая.
 * Тире между цифрами — диапазон («85 000–90 000 $», «2–3 дня», «этаж 5–6»): остаётся коротким тире, как в
 * assistantHumanText.ts replaceDashes (ревью 30.11.2026: «85 000, 90 000» — уже другая цена).
 */
export function tidyPart(part: string): string {
  const out = part.trim().replace(/\s*[—–]\s*/gu, (dash: string, at: number, whole: string) =>
    /\p{N}/u.test(whole[at - 1] ?? "") && /\p{N}/u.test(whole[at + dash.length] ?? "") ? "–" : ", ");
  return placeEmoji(out);
}

/**
 * Последний пробел не дальше `from`, который не разделяет разряды числа: «в 1 | 250 000 сомони» — уже другая цена
 * (ревью 30.11.2026).
 */
function lastWordSpace(text: string, from: number): number {
  for (let at = text.lastIndexOf(" ", from); at >= 0; at = text.lastIndexOf(" ", at - 1)) {
    if (!(/\p{N}/u.test(text[at - 1] ?? "") && /\p{N}/u.test(text[at + 1] ?? ""))) return at;
    if (at === 0) break;
  }
  return -1;
}

/** Предложение длиннее цели режем по пробелу, не посреди слова и не посреди числа. */
function breakLong(sentence: string, target: number): string[] {
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > target * 1.25) {
    // Сначала по запятой или точке с запятой (по смыслу), лишь потом по пробелу (ревью 30.11.2026: «…а если не»).
    const comma = Math.max(rest.lastIndexOf(", ", target), rest.lastIndexOf("; ", target));
    const cut = comma >= target * 0.4 ? comma + 1 : lastWordSpace(rest, target);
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
export function splitLiveSpeech(text: string, over = SPLIT_OVER_CHARS, maxParts = SPLIT_MAX_PARTS): string[] {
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
  const parts = pack(units, PART_TARGET_CHARS, Math.max(1, maxParts)).map(tidyPart).filter(Boolean);
  // Разметка через границу куска («**…**», «<b>…</b>»): после нарезки остались бы голые звёздочки или разорванный
  // тег — такой текст не режем (ревью 30.11.2026).
  if (parts.length > 1 && !parts.every(balancedMarkup)) return [text];
  return parts.length ? parts : [text];
}

const MARK_PAIRS = ["**", "__", "~~"] as const;
function balancedMarkup(part: string): boolean {
  if (MARK_PAIRS.some((mark) => part.split(mark).length % 2 === 0)) return false;
  const opened = (part.match(/<(?:b|i|u|s|em|strong|tg-spoiler)(?:\s[^>]*)?>/giu) ?? []).length;
  const closed = (part.match(/<\/(?:b|i|u|s|em|strong|tg-spoiler)>/giu) ?? []).length;
  return opened === closed;
}

/** Столько сообщений самое большее уходит на один ответ мозга. */
export const REPLY_MAX_PIECES = 6;

/**
 * Нарезать все части ответа не больше чем на `max` кусков и НИЧЕГО не потерять (ревью 30.11.2026: `.slice(0, 6)`
 * молча выбрасывал хвост — три абзаца давали 15 кусков, уходило 6). Каждой части своя доля кусков; если частей больше,
 * чем мест, хвост склеивается в последний кусок через пустую строку. Структуру (карточки, ссылки, списки) не режет.
 */
export function splitLiveSpeechAll(parts: readonly string[], max = REPLY_MAX_PIECES): string[] {
  const share = Math.max(1, Math.floor(max / Math.max(1, parts.length)));
  const pieces = parts.flatMap((part) => splitLiveSpeech(part, SPLIT_OVER_CHARS, Math.min(SPLIT_MAX_PARTS, share)));
  if (pieces.length <= max) return pieces;
  return [...pieces.slice(0, max - 1), pieces.slice(max - 1).join("\n\n")];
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
