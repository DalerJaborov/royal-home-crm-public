/**
 * ПОЛНЫЕ ОБХОДЫ РЫНКА: Somon и Paydo каждую ночь (Somon — HTML через общую дверь `fetchSomon`, Paydo — JSON API,
 * только чтение). Somon с 17.11.2026 тоже ночной, а не недельный: подбор под клиентов берёт только то, что сбор
 * видел за последние 3 суток (Настройки, marketBuyerFreshDays), а недельный обход оставлял дома и глубокие
 * страницы квартир «не виденными» по шесть дней.
 * Новое на Paydo между ночными обходами добирает `paydoIncremental.ts` (раз в 10 минут).
 *
 * Только квартиры и дома в Душанбе (владелец 02.11.2026). Между обходами каталог
 * подпитывает минутный парсер лидов (он отдаёт уже скачанные страницы квартир),
 * поэтому полный обход Somon нужен редко.
 *
 * Правила, которые нельзя ослаблять:
 *  - один прогон за раз во ВСЕХ процессах: замок `pg_try_advisory_xact_lock` держится
 *    транзакцией на всё время прогона (снимается сам при падении процесса);
 *  - «исчезло» помечаем ТОЛЬКО после ПОЛНОГО обхода источника: оборванный даёт
 *    ложные «продано». И только тех, кого не видели дольше 1,5 интервала обхода
 *    (`DISAPPEAR_AFTER_HOURS`, ≈ 11 суток), то есть мимо двух полных обходов подряд:
 *    у Somon выдача по смещению, и за 1–2 часа обхода объявление может проскочить
 *    между страницами. Полным считается обход, дошедший до последней страницы, и
 *    не подозрительно маленький (меньше 60 % от того, что источник отдавал раньше —
 *    так ловим молча оборванный обход, например сбой Paydo после ретраев).
 *    У Paydo порог короче — `PAYDO_DISAPPEAR_AFTER_HOURS` (72 ч, мимо трёх ночных обходов);
 *  - прогон ограничен по времени (3 часа) и сам останавливается при потере замка;
 *  - Somon не получает ни одного запроса мимо общего бюджета: 403/429 — стоп без ретраев.
 *
 * Расписание — в cron.ts (Somon раз в неделю, Paydo ночью, MARKET_CRAWL_ENABLED=1; по умолчанию выключено).
 * Замок общий для всех: Somon-обход, ночной Paydo, инкремент и ручные скрипты не идут вместе.
 */

import { prisma } from "../../db.js";
import { isWithinDushanbeWindow } from "../dushanbeTime.js";
import { logSystemError } from "../systemError.js";
import { DISAPPEAR_AFTER_HOURS, markDisappeared, PAYDO_DISAPPEAR_AFTER_HOURS, saveListings } from "./marketStore.js";
import { crawlPaydoSection, PAYDO_SECTIONS } from "./paydoCrawler.js";
import { PaydoBlockedError, PaydoClient, paydoFailureText } from "./paydoClient.js";
import { PAYDO_SOURCE } from "./paydoParser.js";
import { crawlSection, SECTIONS, type CrawlStop } from "./somonCrawler.js";
import { marketCatalogWhere } from "./somonRubrics.js";

const SOMON_SOURCE = "somon.tj";
/** Потолок времени одного прогона. */
export const MAX_RUNTIME_MS = 3 * 60 * 60_000;
/** Обход считаем подозрительно маленьким, если собрал меньше этой доли прежнего. */
const TRUNCATION_RATIO = 0.6;
/** Малые базы (первый прогон, новый источник) под защиту не попадают: сравнивать не с чем. */
const TRUNCATION_MIN_PREVIOUS = 100;
const HEARTBEAT_MS = 60_000;

/**
 * Окно ночных полных обходов по Душанбе (Somon — воскресенье 02:30, Paydo — каждую ночь 03:00): в нём
 * инкременты Somon и Paydo не стартуют (cron.ts), чтобы не занять общий замок обходов перед полным
 * прогоном и не делить с ним бюджет Somon. Полные обходы окна не проверяют.
 */
export const NIGHT_FULL_CRAWL_WINDOW = { from: "02:15", to: "03:15" } as const;

export function inNightFullCrawlWindow(at: Date = new Date()): boolean {
  return isWithinDushanbeWindow(NIGHT_FULL_CRAWL_WINDOW.from, NIGHT_FULL_CRAWL_WINDOW.to, at);
}

let somonRunning = false;
let paydoRunning = false;

export type FullCrawlStop = "save_failed" | CrawlStop | "paydo_blocked" | "paydo_failed" | "too_small" | "lock_lost";

export interface SourceStats {
  saved: number;
  pages: number;
  complete: boolean;
  stopReason?: FullCrawlStop;
  /** Сколько помечено исчезнувшими (0, если обход неполный). */
  disappeared: number;
}

export interface FullCrawlStats {
  somon: SourceStats;
}

export interface FullCrawlOptions {
  /** Для тестов: подмена ожидания и предела времени. */
  pause?: (ms: number) => Promise<void>;
  maxRuntimeMs?: number;
}

export interface CrawlLock {
  isLost(): boolean;
}

/**
 * Выполняет `fn` под межпроцессным замком обхода. Замок уже занят — null (без ошибки).
 *
 * Транзакционный advisory-замок (как в syncMetaAds): сессионный pg_advisory_lock при
 * пуле соединений Prisma рискует снимать замок на другом соединении. Транзакция живёт
 * весь прогон; чтобы сервер не прибил «простаивающую» транзакцию, раз в минуту шлём
 * SELECT 1, а если он упал — замок считается потерянным и обход останавливается.
 */
export async function withMarketCrawlLock<T>(
  fn: (lock: CrawlLock) => Promise<T>,
  maxRuntimeMs = MAX_RUNTIME_MS
): Promise<{ value: T } | null> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext('market-full-crawl')) AS locked`;
      if (!rows[0]?.locked) return null;
      let lost = false;
      const beat = setInterval(() => {
        tx.$queryRaw`SELECT 1`.then(undefined, () => {
          lost = true;
        });
      }, HEARTBEAT_MS);
      try {
        return { value: await fn({ isLost: () => lost }) };
      } finally {
        clearInterval(beat);
      }
    },
    { timeout: maxRuntimeMs + 10 * 60_000, maxWait: 15_000 }
  );
}

/** Сколько объявлений источник отдавал в обходимой области недавно (для защиты от обрыва). */
async function previousScopeCount(source: string): Promise<number> {
  return prisma.marketListing.count({
    where: {
      source,
      isActive: true,
      dealType: "SALE",
      propertyType: { in: ["APARTMENT", "HOUSE"] },
      lastSeenAt: { gte: new Date(Date.now() - 14 * 24 * 3600_000) },
      // Мусор чужих рубрик (общая лента 11.11.2026) — не «прежний размер» источника: с ним
      // честный обход квартир и домов выглядел бы оборванным, и «исчезло» не ставилось бы никогда.
      AND: [marketCatalogWhere()],
    },
  });
}

export function looksTruncated(seen: number, previous: number): boolean {
  return previous >= TRUNCATION_MIN_PREVIOUS && seen < previous * TRUNCATION_RATIO;
}

class CrawlInterrupted extends Error {
  constructor(public readonly reason: "deadline" | "lock_lost") {
    super(reason);
  }
}

async function recordPage(stats: SourceStats, source: string, listings: Parameters<typeof saveListings>[1]) {
  const saved = await saveListings(source, listings);
  stats.saved += saved.created + saved.updated;
  if (saved.failed && stats.complete) {
    stats.complete = false;
    stats.stopReason = "save_failed";
    await logSystemError("api", `Полный обход ${source}: ошибка записи, исчезнувшие не помечены`, { dedupKey: `market-save-${source}` });
  }
}

async function crawlSomon(shouldStop: () => boolean, options: FullCrawlOptions): Promise<SourceStats> {
  const stats: SourceStats = { saved: 0, pages: 0, complete: true, disappeared: 0 };
  const previous = await previousScopeCount(SOMON_SOURCE);
  const seen = new Set<string>();
  for (const section of SECTIONS) {
    const result = await crawlSection(section, {
      shouldStop,
      pause: options.pause,
      onPage: async (listings) => {
        await recordPage(stats, SOMON_SOURCE, listings);
        for (const l of listings) seen.add(l.sourceId);
      },
    });
    stats.pages += result.pagesFetched;
    if (!result.complete) {
      stats.complete = false;
      stats.stopReason = result.stopReason;
      break; // причина уже записана в журнал самим обходчиком
    }
  }
  if (stats.complete && looksTruncated(seen.size, previous)) {
    stats.complete = false;
    stats.stopReason = "too_small";
    await logSystemError("api", `Полный обход Somon дал подозрительно мало объявлений (${seen.size} при ${previous} раньше): исчезнувшие не помечены`, { dedupKey: "market-somon-too-small" });
  }
  if (stats.complete) stats.disappeared = await markDisappeared(SOMON_SOURCE, DISAPPEAR_AFTER_HOURS);
  return stats;
}

async function crawlPaydoFull(shouldStop: () => boolean, lock: CrawlLock, options: Pick<FullCrawlOptions, "pause"> = {}): Promise<SourceStats> {
  const stats: SourceStats = { saved: 0, pages: 0, complete: true, disappeared: 0 };
  if (shouldStop()) return { ...stats, complete: false, stopReason: lock.isLost() ? "lock_lost" : "deadline" };
  const previous = await previousScopeCount(PAYDO_SOURCE);
  const seen = new Set<string>();
  try {
    const client = new PaydoClient(options.pause);
    for (const section of PAYDO_SECTIONS) {
      const result = await crawlPaydoSection(client, section, {
        onPage: async (listings) => {
          if (lock.isLost()) throw new CrawlInterrupted("lock_lost");
          if (shouldStop()) throw new CrawlInterrupted("deadline");
          await recordPage(stats, PAYDO_SOURCE, listings);
          for (const l of listings) seen.add(l.sourceId);
        },
      });
      stats.pages += result.pagesFetched;
      // Раздел не дочитан до конца выдачи (страница не отдалась после ретраев, пустой ответ,
      // предел страниц) или страниц нет совсем: обход неполный, «исчезнувшие» не помечаем.
      // Иначе сбой посреди раздела погасил бы ~половину каталога ложным «сняли».
      if (!result.complete || result.pagesFetched === 0) {
        stats.complete = false;
        stats.stopReason = "paydo_failed";
        const cause = result.stopReason === "page_failed" ? `, ${paydoFailureText(client.lastFailure)}` : "";
        const why = result.pagesFetched === 0 ? `не отдал ни одной страницы${cause ? ` (${cause.slice(2)})` : ""}` : `оборван на стр. ${result.pagesFetched + 1} (${result.stopReason ?? "неизвестно"}${cause})`;
        await logSystemError("api", `Полный обход Paydo: «${section.label}» ${why}; исчезнувшие не помечены`, { dedupKey: "market-paydo-failed" });
        break;
      }
    }
  } catch (err) {
    stats.complete = false;
    if (err instanceof CrawlInterrupted) {
      stats.stopReason = err.reason;
    } else if (err instanceof PaydoBlockedError) {
      stats.stopReason = "paydo_blocked";
      await logSystemError("api", `Полный обход Paydo остановлен: сайт ответил ${err.status}`, { dedupKey: "market-paydo-blocked" });
    } else {
      stats.stopReason = "paydo_failed";
      await logSystemError("api", "Полный обход Paydo оборван ошибкой", { dedupKey: "market-paydo-failed" });
    }
  }
  if (stats.complete && looksTruncated(seen.size, previous)) {
    stats.complete = false;
    stats.stopReason = "too_small";
    await logSystemError("api", `Полный обход Paydo дал подозрительно мало объявлений (${seen.size} при ${previous} раньше): исчезнувшие не помечены`, { dedupKey: "market-paydo-too-small" });
  }
  if (stats.complete) stats.disappeared = await markDisappeared(PAYDO_SOURCE, PAYDO_DISAPPEAR_AFTER_HOURS);
  return stats;
}

/** null — прогон уже идёт (в этом или другом процессе) и новый не начат. Только Somon: Paydo — `runPaydoFullCrawl`. */
export async function runMarketFullCrawl(options: FullCrawlOptions = {}): Promise<FullCrawlStats | null> {
  if (somonRunning) return null;
  somonRunning = true;
  try {
    const maxRuntime = options.maxRuntimeMs ?? MAX_RUNTIME_MS;
    const locked = await withMarketCrawlLock(async (lock) => {
      const deadline = Date.now() + maxRuntime;
      const shouldStop = () => lock.isLost() || Date.now() >= deadline;
      const somon = await crawlSomon(shouldStop, options);
      return { somon } satisfies FullCrawlStats;
    }, maxRuntime);
    return locked ? locked.value : null;
  } finally {
    somonRunning = false;
  }
}

/**
 * Полный обход Paydo (каждую ночь, 03:00): оба раздела до конца выдачи, затем «исчезло» с порогом
 * 72 ч и страховкой «подозрительно мало» (60 %). null — замок занят (идёт Somon-обход, инкремент или
 * ручной скрипт) или такой же обход уже идёт здесь: тик тихо пропускается.
 */
export async function runPaydoFullCrawl(options: Pick<FullCrawlOptions, "maxRuntimeMs" | "pause"> = {}): Promise<SourceStats | null> {
  if (paydoRunning) return null;
  paydoRunning = true;
  try {
    const maxRuntime = options.maxRuntimeMs ?? MAX_RUNTIME_MS;
    const locked = await withMarketCrawlLock(async (lock) => {
      const deadline = Date.now() + maxRuntime;
      return crawlPaydoFull(() => lock.isLost() || Date.now() >= deadline, lock, options);
    }, maxRuntime);
    return locked ? locked.value : null;
  } finally {
    paydoRunning = false;
  }
}

/** @deprecated прежнее имя; cron.ts использует `runMarketFullCrawl` (Somon) и `runPaydoFullCrawl`. */
export const runNightlyMarketCrawl = runMarketFullCrawl;
