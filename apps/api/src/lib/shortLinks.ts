import crypto from "node:crypto";
import { prisma } from "../db.js";
import { crmPublicBase } from "./crmPublicUrl.js";
import { getBotUsername } from "../telegram/api.js";
import { automationSwitchOn } from "./automationSwitches.js";

/**
 * УКОРОТИТЕЛЬ ССЫЛОК НА НАШЕМ ДОМЕНЕ (director-control, этап 2, 29.11.2026; владелец: «для коротких СМС —
 * укоротитель ссылок через наш сайт/сервер»).
 *
 * `https://<CRM_PUBLIC_URL>/s/<7 знаков>` → 302 на цель (маршрут — app.ts, проброс `/s/` — apps/web/nginx.conf).
 * Таблица `ShortLink`: цель, назначение, срок, счётчик переходов.
 *
 * ТОЛЬКО НАШИ ЦЕЛИ — открытого перенаправления нет. Цель проверяется дважды: при создании и при каждом
 * переходе (белый список мог сузиться, а строка в базе — быть подменённой):
 *  - сама CRM (хост CRM_PUBLIC_URL) и сайт компании (royalhome.tj, www.royalhome.tj, SITE_PUBLIC_URL);
 *  - `t.me/<наш бот>` (диплинк Шабнам) — имя бота из getMe, не из текста ссылки;
 *  - `t.me/+…` / `t.me/joinchat/…` — только если такая ссылка-приглашение выдана нами (TelegramGroupInvite).
 * Только https. Всё остальное — отказ при создании и 404 при переходе.
 */

export const SHORT_CODE_LENGTH = 7;
const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // без 0/O, 1/l/I — диктуют по телефону
const CODE_SHAPE = new RegExp(`^[${ALPHABET}]{${SHORT_CODE_LENGTH}}$`);
export const SHORT_LINK_DEFAULT_TTL_MS = 90 * 24 * 60 * 60_000;

export type ShortLinkPurpose = "newcomer" | "sms" | "manual";

/**
 * АДРЕС КОРОТКИХ ССЫЛОК — ОФИЦИАЛЬНЫЙ САЙТ (владелец 29.11.2026: «клиентам и всем не хочу показывать ссылку с
 * crm.royalhome; пусть всё будет только с официального сайта»). `SMS_SHORT_LINK_BASE`, по умолчанию адрес сайта
 * (`SITE_PUBLIC_URL`, иначе https://royalhome.tj). Переход `royalhome.tj/s/<код>` обслуживает САЙТ: его маршрут
 * спрашивает CRM `GET /api/v1/public/s/:code` → `{ url }` и делает 302 (задание сайту — в журнале
 * 2026-11-29-director-control-review-fixes.md). Пока маршрута на сайте нет — рубильник `smsShortLinksEnabled` ВЫКЛ.
 */
export function shortLinkBase(): string | null {
  const raw = (process.env.SMS_SHORT_LINK_BASE || process.env.SITE_PUBLIC_URL || "https://royalhome.tj").trim().replace(/\/+$/, "");
  return raw.startsWith("https://") ? raw : null;
}

function randomCode(): string {
  const bytes = crypto.randomBytes(SHORT_CODE_LENGTH);
  let out = "";
  for (let i = 0; i < SHORT_CODE_LENGTH; i++) out += ALPHABET[bytes[i]! % ALPHABET.length];
  return out;
}

export function isShortCode(code: string): boolean {
  return CODE_SHAPE.test(code);
}

function hostOf(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Свои хосты: CRM и сайт. Пусто в окружении — только royalhome.tj. */
export function ownHosts(): Set<string> {
  const hosts = new Set<string>(["royalhome.tj", "www.royalhome.tj"]);
  for (const raw of [crmPublicBase(), process.env.SITE_PUBLIC_URL, shortLinkBase()]) {
    const h = hostOf(raw);
    if (h) hosts.add(h);
  }
  return hosts;
}

/** Цель — наша? Асинхронно: имя бота и выданные приглашения — из Telegram/базы. */
export async function isAllowedShortTarget(target: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.host.toLowerCase();
  if (ownHosts().has(host)) return true;
  if (host !== "t.me") return false;
  const path = url.pathname.replace(/\/+$/, "");
  if (/^\/(\+|joinchat\/)[A-Za-z0-9_-]+$/.test(path)) {
    // Ссылка-приглашение в группу: только выданная нами (сверка по полной строке).
    const own = await prisma.telegramGroupInvite.findFirst({ where: { inviteLink: `https://t.me${path}` }, select: { id: true } });
    return !!own;
  }
  const bot = await getBotUsername();
  if (!bot) return false;
  return path.toLowerCase() === `/${bot.toLowerCase()}`;
}

export class ShortLinkError extends Error {}

/** Короткий адрес; null — укоротитель недоступен (нет публичного адреса CRM). Чужая цель — ошибка. */
export async function createShortLink(input: {
  target: string;
  purpose: ShortLinkPurpose;
  agentId?: string | null;
  ttlMs?: number;
  now?: Date;
  /** Адрес, под которым живёт /s/<код>: по умолчанию сайт; ссылки на саму CRM укорачиваются на её же адресе. */
  base?: string;
}): Promise<{ code: string; url: string; expiresAt: Date } | null> {
  const base = input.base ?? shortLinkBase();
  if (!base) return null;
  if (!(await isAllowedShortTarget(input.target))) throw new ShortLinkError("Укорачивать можно только наши ссылки");
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? SHORT_LINK_DEFAULT_TTL_MS));
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    try {
      await prisma.shortLink.create({ data: { code, target: input.target, purpose: input.purpose, agentId: input.agentId ?? null, expiresAt } });
      return { code, url: `${base}/s/${code}`, expiresAt };
    } catch (err) {
      // Совпал код (P2002) — пробуем другой; иное — наверх.
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  throw new ShortLinkError("Не удалось подобрать свободный короткий код");
}

/** Переход по короткой ссылке: цель или причина отказа. Счётчик — атомарно. */
export async function resolveShortLink(code: string, now: Date = new Date()): Promise<{ kind: "ok"; target: string } | { kind: "expired" } | { kind: "not_found" }> {
  if (!isShortCode(code)) return { kind: "not_found" };
  const row = await prisma.shortLink.findUnique({ where: { code }, select: { target: true, expiresAt: true } });
  if (!row) return { kind: "not_found" };
  if (row.expiresAt.getTime() <= now.getTime()) return { kind: "expired" };
  if (!(await isAllowedShortTarget(row.target))) return { kind: "not_found" };
  await prisma.shortLink.update({ where: { code }, data: { clicks: { increment: 1 }, lastClickAt: now } }).catch(() => undefined);
  return { kind: "ok", target: row.target };
}

const URL_IN_TEXT = /https:\/\/[^\s<>"']+/g;

/**
 * ОДНА ДВЕРЬ ДЛЯ СМС: заменить в тексте НАШИ ссылки короткими (зовёт lib/sms/index.ts::sendSms).
 * Чужие ссылки и любой сбой — текст как был: СМС важнее красоты. Выключатель — `smsShortLinksEnabled`.
 * Короче не стало (ссылка и так короткая) — оставляем исходную.
 */
export async function shortenLinksInSmsText(text: string, opts: { agentId?: string | null; ttlMs?: number; purpose?: ShortLinkPurpose } = {}): Promise<string> {
  const found = [...new Set(text.match(URL_IN_TEXT) ?? [])];
  if (found.length === 0) return text;
  // Ссылки на саму CRM (/api/v1/l/<токен>/go, 58 знаков = целая часть СМС) укорачиваем ВСЕГДА и на её же адресе:
  // /s/ обслуживает CRM (nginx.conf), сайт не нужен. Остальные наши (сайт) — по рубильнику, как раньше.
  const crmBase = crmPublicBase();
  const crmHost = hostOf(crmBase);
  let siteOn = false;
  try {
    siteOn = await automationSwitchOn("smsShortLinksEnabled");
  } catch {
    siteOn = false;
  }
  let out = text;
  for (const raw of found) {
    // Хвостовая пунктуация предложения — не часть адреса.
    const url = raw.replace(/[.,;:!?)»]+$/u, "");
    if (url.includes("/s/") && ownHosts().has(hostOf(url) ?? "")) continue;
    // Ссылка с секретом (отчёт владельцу /o/<токен>) — не укорачиваем: семь знаков слабее токена.
    if (/\/o\//.test(url)) continue;
    // Ссылка с кодом привязки Telegram (?start=…) — тоже секрет: не укорачиваем (ревью М8).
    if (/[?&]start=/.test(url)) continue;
    // Адрес короткой ссылки: у сайта есть свой /s/ — только когда рубильник включён; иначе (и для ссылок на саму CRM)
    // /s/ обслуживает CRM, и это работает без сайта.
    const isCrm = !!crmHost && !!crmBase && hostOf(url) === crmHost;
    // Решение владельца 29.11: ссылку сайта при выключенном рубильнике оставляем ссылкой сайта (не уводим на адрес CRM).
    if (!isCrm && !siteOn) continue;
    const base = isCrm ? crmBase : null;
    try {
      const short = await createShortLink({ target: url, purpose: opts.purpose ?? "sms", agentId: opts.agentId ?? null, ttlMs: opts.ttlMs, ...(base ? { base } : {}) });
      if (short && short.url.length < url.length) out = out.split(url).join(short.url);
    } catch {
      // Не наша цель или база недоступна — ссылка остаётся полной.
    }
  }
  return out;
}

/**
 * Короткий адрес для текста СМС, который собирают ДО отправки (чтобы подогнать текст под одну часть).
 * То же правило, что у sendSms: чужое, секретное и сбой — адрес как был.
 */
export async function shortenUrlForSms(url: string, opts: { agentId?: string | null; ttlMs?: number } = {}): Promise<string> {
  return shortenLinksInSmsText(url, opts).catch(() => url);
}

/** Крон: истёкшие строки старше месяца больше не нужны (счётчик за месяц виден). */
export async function cleanupShortLinks(now: Date = new Date()): Promise<number> {
  const done = await prisma.shortLink.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 30 * 24 * 60 * 60_000) } } });
  return done.count;
}
