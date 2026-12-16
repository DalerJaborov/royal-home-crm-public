import {
  SOCIAL_VIDEO_STAGGERED_CHANNELS,
  SOCIAL_VIDEO_CHANNELS,
  SOCIAL_VIDEO_DAILY_CAP_DEFAULT,
  SOCIAL_VIDEO_DAILY_CAP_MAX,
  destinationKeyOf,
  parseDestinationKey,
  socialVideoDestinationSetsSchema,
  type SocialVideoChannelInfo,
  type SocialVideoDestination,
  type SocialVideoDestinationSet,
} from "@royal-home/shared";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { dushanbeDayRange, dushanbeTimeString } from "./dushanbeTime.js";
import { logSystemError } from "./systemError.js";
import type { PublishResult } from "./socialPublish.js";

/**
 * БЕЗОПАСНАЯ ПУБЛИКАЦИЯ СВОБОДНЫХ РОЛИКОВ НА НЕСКОЛЬКО АККАУНТОВ (15.12.2026, владелец: «не заблокируют ли Arvan»).
 *
 * Три вещи, все только про СВОБОДНЫЕ ролики (ролики объектов этого модуля не касаются):
 *  1. ПОТОЛОК: не больше N свободных роликов в сутки (по Душанбе) в ОДИН аккаунт; рубильник и N — в Настройках
 *     (Settings.socialVideoDailyCap*). Считаем вышедшие сегодня по `channelResults[ключ адреса].finishedAt`.
 *  2. АВТОПАУЗА ОДНОГО АККАУНТА: Meta ответила кодом 368 (действие признано спамом/ограничено), 190 (ключ умер)
 *     или словом «spam» — этот аккаунт получает паузу на сутки (Settings.socialVideoAccountPauses); остальные аккаунты
 *     и сети работают как ни в чём не бывало. Пауза показывается как `problem` аккаунта (экран не даёт его выбрать,
 *     publishProblems и исполнитель отказывают человеческим текстом) — поэтому повторов «раз в минуту» нет.
 *  3. НАБОРЫ АДРЕСОВ: «Royal Home — все каналы», «Arvan — все каналы». По умолчанию собираются из подключённого;
 *     владелец правит их в Настройках → Каналы связи (Settings.socialVideoDestinationSets).
 */

export const ACCOUNT_PAUSE_MS = 24 * 60 * 60_000;
/** Коды Meta, после которых аккаунту нужна пауза: 368 — временное ограничение действий, 190 — ключ недействителен. */
export const META_PAUSE_CODES: readonly number[] = [368, 190];
const META_SPAM_TEXT = /spam|abusive|temporarily blocked|restricted from|deemed abusive/i;

export interface AccountPause {
  /** До какого момента аккаунт на паузе (ISO). */
  until: string;
  code: number | null;
  reason: string;
}

export interface SafetySettings {
  capEnabled: boolean;
  capPerAccount: number;
  /** null — наборы по умолчанию. */
  storedSets: SocialVideoDestinationSet[] | null;
  pauses: Record<string, AccountPause>;
}

const clampCap = (n: number): number => Math.min(SOCIAL_VIDEO_DAILY_CAP_MAX, Math.max(1, Math.round(n)));

function parsePauses(raw: Prisma.JsonValue | null | undefined, now = Date.now()): Record<string, AccountPause> {
  const out: Record<string, AccountPause> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    if (!parseDestinationKey(key) || !item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const until = typeof r.until === "string" ? r.until : null;
    if (!until || !(new Date(until).getTime() > now)) continue; // пауза кончилась — её нет
    out[key] = { until, code: typeof r.code === "number" ? r.code : null, reason: typeof r.reason === "string" ? r.reason : "Meta ограничила аккаунт" };
  }
  return out;
}

export async function loadSafetySettings(): Promise<SafetySettings> {
  const row = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { socialVideoDailyCapEnabled: true, socialVideoDailyCapPerAccount: true, socialVideoDestinationSets: true, socialVideoAccountPauses: true },
  });
  let storedSets: SocialVideoDestinationSet[] | null = null;
  if (row?.socialVideoDestinationSets != null) {
    const parsed = socialVideoDestinationSetsSchema.safeParse(row.socialVideoDestinationSets);
    if (parsed.success) storedSets = parsed.data;
  }
  return {
    capEnabled: row?.socialVideoDailyCapEnabled ?? false,
    capPerAccount: clampCap(row?.socialVideoDailyCapPerAccount ?? SOCIAL_VIDEO_DAILY_CAP_DEFAULT),
    storedSets,
    pauses: parsePauses(row?.socialVideoAccountPauses),
  };
}

export async function saveSafetySettings(patch: { capEnabled?: boolean; capPerAccount?: number; sets?: SocialVideoDestinationSet[] | null }): Promise<void> {
  const data: Prisma.SettingsUpdateInput = {};
  if (patch.capEnabled !== undefined) data.socialVideoDailyCapEnabled = patch.capEnabled;
  if (patch.capPerAccount !== undefined) data.socialVideoDailyCapPerAccount = clampCap(patch.capPerAccount);
  if (patch.sets !== undefined) data.socialVideoDestinationSets = patch.sets === null ? Prisma.DbNull : (patch.sets as unknown as Prisma.InputJsonValue);
  await prisma.settings.upsert({ where: { id: "singleton" }, update: data, create: { id: "singleton", ...(data as Prisma.SettingsCreateInput) } });
}

// ───────────────────────────── автопауза аккаунта ─────────────────────────────

/** Почему Meta отказала так, что аккаунту нужна пауза; null — обычная ошибка (повтор решает человек). */
export function metaPauseReasonOf(result: Pick<PublishResult, "error" | "graphError">): { code: number | null; reason: string } | null {
  const code = result.graphError?.code;
  if (code !== undefined && META_PAUSE_CODES.includes(code)) {
    return code === 190
      ? { code, reason: "Meta отозвала ключ аккаунта (код 190) — переподключите его в Настройках → Каналы связи" }
      : { code, reason: "Meta ограничила действия аккаунта (код 368) — похоже на спам-защиту, аккаунт отдыхает" };
  }
  if (result.error && META_SPAM_TEXT.test(result.error)) return { code: code ?? null, reason: "Meta сочла публикации спамом — аккаунт отдыхает" };
  return null;
}

/** Ставит на паузу ОДИН аккаунт (ключ адреса). Возвращает true, если пауза новая (чтобы не уведомлять второй раз). */
/** Замок на чтение-изменение-запись JSON с паузами: две одновременные паузы разных аккаунтов не затирают друг друга. */
const PAUSES_LOCK_ID = 2209_2027;

async function mutatePauses<T>(change: (all: Record<string, unknown>, raw: Prisma.JsonValue | null | undefined) => T): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PAUSES_LOCK_ID}::bigint)`;
    const row = await tx.settings.findUnique({ where: { id: "singleton" }, select: { socialVideoAccountPauses: true } });
    const raw = row?.socialVideoAccountPauses;
    const all = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
    const result = change(all, raw);
    await tx.settings.upsert({
      where: { id: "singleton" },
      update: { socialVideoAccountPauses: all as Prisma.InputJsonValue },
      create: { id: "singleton", socialVideoAccountPauses: all as Prisma.InputJsonValue },
    });
    return result;
  });
}

export async function pauseAccount(key: string, info: { code: number | null; reason: string }, label: string, now = new Date()): Promise<boolean> {
  const until = new Date(now.getTime() + ACCOUNT_PAUSE_MS).toISOString();
  const already = await mutatePauses((all, raw) => {
    const was = parsePauses(raw, now.getTime())[key];
    all[key] = { until, code: info.code, reason: info.reason };
    return was;
  });
  // Журнал и уведомления — одна дверь logSystemError; dedupKey по аккаунту: одна запись, а не по строке на каждую попытку.
  if (!already) {
    void logSystemError("meta", `Свободные ролики: аккаунт ${label} на паузе до ${dushanbeTimeString(new Date(until))} (Душанбе) — ${info.reason}`, {
      dedupKey: `social-video-account-pause:${key}`,
    });
  }
  return !already;
}

export async function resumeAccount(key: string): Promise<boolean> {
  return mutatePauses((all) => {
    if (!(key in all)) return false;
    delete all[key];
    return true;
  });
}

export function pauseText(pause: AccountPause): string {
  return `На паузе до ${dushanbeTimeString(new Date(pause.until))} (Душанбе): ${pause.reason}`;
}

// ───────────────────────────── потолок в сутки ─────────────────────────────

/** Сколько свободных роликов вышло СЕГОДНЯ (по Душанбе) в каждый адрес. Ролик `exceptId` не считаем (он сам проверяется). */
export async function countPublishedToday(now = new Date(), exceptId?: string): Promise<Map<string, number>> {
  const { start, end } = dushanbeDayRange(now);
  const rows = await prisma.socialVideoPost.findMany({
    where: { deletedAt: null, mediaKind: "VIDEO", ...(exceptId ? { id: { not: exceptId } } : {}), updatedAt: { gte: start } },
    select: { channelResults: true },
  });
  const counts = new Map<string, number>();
  for (const row of rows) {
    const raw = row.channelResults;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
      const r = item as { state?: unknown; finishedAt?: unknown };
      if (r?.state !== "PUBLISHED" || typeof r.finishedAt !== "string") continue;
      const at = new Date(r.finishedAt).getTime();
      if (at >= start.getTime() && at < end.getTime()) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Какие адреса уже упёрлись в потолок. Только сети из `SOCIAL_VIDEO_STAGGERED_CHANNELS` (Instagram, Threads, Facebook): у Telegram,
 * YouTube такой борьбы с блокировкой нет, а лишний отказ там раздражал бы.
 */
export async function addressesOverCap(dests: readonly SocialVideoDestination[], settings: SafetySettings, exceptId: string, now = new Date()): Promise<string[]> {
  if (!settings.capEnabled) return [];
  const capped = dests.filter((d) => SOCIAL_VIDEO_STAGGERED_CHANNELS.includes(d.channel));
  if (capped.length === 0) return [];
  const counts = await countPublishedToday(now, exceptId);
  return capped.map(destinationKeyOf).filter((k) => (counts.get(k) ?? 0) >= settings.capPerAccount);
}

// ───────────────────────────── наборы адресов ─────────────────────────────

const ARVAN = /arvan/i;
export const SET_ROYAL_HOME = "royal-home";
export const SET_ARVAN = "arvan";

/**
 * Наборы по умолчанию — ничего не выдумываем из воздуха:
 *  - «Royal Home» — основной аккаунт каждой подключённой сети (кроме тех, что называются Arvan);
 *  - «Arvan» — аккаунты Instagram/Threads/Telegram и Страницы Facebook, у которых название или ник содержит Arvan; нет таких — пустой набор с подсказкой.
 */
export function defaultDestinationSets(infos: readonly SocialVideoChannelInfo[]): SocialVideoDestinationSet[] {
  const royal: SocialVideoDestination[] = [];
  const arvan: SocialVideoDestination[] = [];
  for (const info of infos) {
    if (!info.ready && info.accounts.length === 0) continue;
    for (const account of info.accounts) {
      if (!account.ready && !account.pausedUntil) continue; // аккаунт на паузе остаётся в наборе: пауза временная
      const isArvan = ARVAN.test(account.label) || ARVAN.test(account.username ?? "");
      if (isArvan && (info.channel === "INSTAGRAM" || info.channel === "TELEGRAM" || info.channel === "THREADS" || info.channel === "FACEBOOK")) arvan.push({ channel: info.channel, accountId: account.id });
      else if (account.isDefault) royal.push({ channel: info.channel, accountId: account.id });
    }
  }
  const order = (d: SocialVideoDestination) => SOCIAL_VIDEO_CHANNELS.indexOf(d.channel);
  royal.sort((a, b) => order(a) - order(b));
  return [
    { id: SET_ROYAL_HOME, name: "Royal Home — все каналы", destinations: royal, hint: royal.length === 0 ? "Подключите каналы в Настройках → Каналы связи" : null },
    {
      id: SET_ARVAN,
      name: "Arvan — все каналы",
      destinations: arvan,
      hint: arvan.length === 0 ? "Добавьте аккаунт Arvan в Настройках → Каналы связи (в названии или нике должно быть «Arvan»)" : null,
    },
  ];
}

/** Что отдаём экрану: сохранённые наборы (если есть) или наборы по умолчанию. Адреса, которых уже нет среди аккаунтов, отбрасываем. */
export function resolveDestinationSets(infos: readonly SocialVideoChannelInfo[], stored: SocialVideoDestinationSet[] | null): SocialVideoDestinationSet[] {
  if (!stored) return defaultDestinationSets(infos);
  const known = new Set(
    infos.flatMap((i) => i.accounts.filter((a) => a.ready || a.pausedUntil).map((a) => destinationKeyOf({ channel: i.channel, accountId: a.id })))
  );
  return stored.map((set) => {
    const destinations = set.destinations.filter((d) => known.has(destinationKeyOf(d)));
    return { ...set, destinations, hint: destinations.length === 0 ? "В наборе нет подключённых адресов — выберите их в Настройках → Каналы связи" : null };
  });
}
