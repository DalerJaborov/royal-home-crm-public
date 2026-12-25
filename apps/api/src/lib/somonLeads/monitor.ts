import { randomUUID } from "node:crypto";
import { cronSkipped } from "../cronTickContext.js";
import { prisma } from "../../db.js";
import { parseSomonListingPage, SomonEmptyListing } from "./strictListing.js";
import { finishShrunkBaseline, recordBaselinePage, recordNewObservations, rekeySellerPage } from "./discoveryStore.js";
import { fetchSomon, SomonSourceUnavailable } from "./sourceClient.js";
import { processSomonPending } from "./processPending.js";
import { cleanupSomonReceipts } from "./deliveryStore.js";
import { logSystemError } from "../systemError.js";
import { somonKeyFingerprint } from "./contactIdentity.js";
import { saveSomonPageHtml } from "../market/somonCrawler.js";
import { isTelegramPortalAlertsPaused } from "../telegramPortalPause.js";

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const MAX_PAGES_PER_TICK = 8;
const MAX_SCAN_PAGES = 25;
let marketIngestRunning = false;
/**
 * Та же страница, что скачал парсер лидов, пишется в рыночный каталог БЕЗ второго
 * запроса к Somon. Изоляция от лидов обязательна: функция не бросает и не ждёт
 * записи (парсер её не awaitит), сама запись — вне транзакций лидов, а пока
 * прошлая запись не закончилась, новая страница пропускается (следующий полный
 * обход всё равно подберёт). Не изменившиеся объявления не перезаписываются (saveListings
 * только отмечает «видели»). MARKET_MONITOR_INGEST=0 выключает запись целиком.
 * Возвращает промис только для тестов.
 */
export function ingestMarketPage(html: string): Promise<void> {
  // Аварийный выключатель записи рынка из парсера лидов: MARKET_MONITOR_INGEST=0.
  if (process.env.MARKET_MONITOR_INGEST === "0") return Promise.resolve();
  if (marketIngestRunning) return Promise.resolve();
  marketIngestRunning = true;
  return (async () => {
    try {
      await new Promise<void>(resolve => setImmediate(resolve)); // разбор страницы — после ближайшего ввода-вывода лидов, не в их ветке
      await saveSomonPageHtml(html);
    } catch {
      // Ошибку рынка не пробрасываем и тело/адрес в журнал не кладём.
      await logSystemError("api", "Somon: страница не записалась в рыночный каталог; лиды не затронуты", { dedupKey: "somon-market-ingest" }).catch(() => undefined);
    } finally {
      marketIngestRunning = false;
    }
  })();
}

/**
 * Пишет ли минутный парсер лидов страницы квартир Somon в рыночный каталог (12.11.2026).
 *
 * Отвечает рыночному инкременту (`market/somonIncremental.ts`): когда парсер лидов работает, он сам
 * отдаёт каталогу первые страницы квартир, и второй запрос тех же страниц — лишний трафик к Somon.
 * Когда лиды выключены, остановлены или стоят на ПАУЗЕ уведомлений площадок, — не пишет, и квартиры
 * обновляет инкремент. Условия те же, что у ранних выходов `runSomonMonitorTick` ниже (кроме
 * секундной паузы бюджета `blockedUntil`: она сама проходит за ~10 с и «не пишет» не означает).
 */
export async function somonMonitorFeedsMarket(): Promise<boolean> {
  if (process.env.MARKET_MONITOR_INGEST === "0") return false;
  const state = await prisma.somonMonitor.findUnique({ where: { id: "singleton" }, select: { enabled: true, sourceStopped: true, contactKeyFingerprint: true } });
  if (!state?.enabled || state.sourceStopped) return false;
  if (await isTelegramPortalAlertsPaused()) return false;
  try {
    return !!state.contactKeyFingerprint && state.contactKeyFingerprint === somonKeyFingerprint();
  } catch {
    return false;
  }
}

async function page(n: number) {
  const response = await fetchSomon(`/nedvizhimost/prodazha-kvartir/dushanbe/${n === 1 ? "" : `?page=${n}`}`);
  const html = await response.text();
  // An empty page is treated as a possible shrinking baseline only after a
  // fresh first-page pagination check; malformed nonempty pages fail closed.
  if (!html.includes('self.__next_f.push')) throw new Error("Somon listing payload unavailable");
  const parsed = parseSomonListingPage(html, n);
  void ingestMarketPage(html);
  return parsed;
}

/** Only an explicit sufficiently old time permits an early stop. */
export function clearlyOlderThanTenMinutes(text: string | undefined): boolean {
  const value = (text ?? "").toLocaleLowerCase("ru");
  const minutes = /^(\d+)\s*(?:минут|дақиқа)/.exec(value);
  return minutes ? Number(minutes[1]) >= 10 : /^(?:\d+\s*)?(?:час|вчера|день|дня|дней|недел|месяц|год|соат|дирӯз)/.test(value);
}

async function claimRegularScan(now: Date): Promise<string | null> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('somon-owner-delivery'))`;
    const state = await tx.somonMonitor.findUnique({ where: { id: "singleton" } });
    if (!state?.enabled || !state.baselineAt || state.sourceStopped || (state.scanLeaseUntil && state.scanLeaseUntil > now) || (state.scanPage === 1 && state.nextScanAt && state.nextScanAt > now)) return null;
    const token = randomUUID();
    await tx.somonMonitor.update({ where: { id: "singleton" }, data: { scanLeaseToken: token, scanLeaseUntil: new Date(now.getTime() + 100000) } });
    return token;
  }, { timeout: 35000 });
}
async function advanceScan(token: string, currentPage: number, regularPage: number | null, done: boolean): Promise<boolean> {
  const result = await prisma.somonMonitor.updateMany({ where: { id: "singleton", enabled: true, scanLeaseToken: token, scanPage: currentPage }, data: done ? { scanPage: 1, scanRegularPage: null, nextScanAt: new Date(Date.now() + 180000) } : { scanPage: currentPage + 1, scanRegularPage: regularPage } });
  return result.count === 1;
}
async function releaseScan(token: string): Promise<void> {
  await prisma.somonMonitor.updateMany({ where: { id: "singleton", scanLeaseToken: token }, data: { scanLeaseToken: null, scanLeaseUntil: null } });
}

/**
 * Тревога «очередь задерживается» (17.11.2026, разбор после снятия паузы площадок).
 * Голова очереди — объявление с самым ранним `lastCheckedAt`. Если и оно отложено вперёд
 * (добор `backfillFromMarket` ставит +2 суток, чтобы свежие шли первыми), то свежих в
 * очереди нет и ждать некому — тревоги нет. Окно дедупа — 3 ч: после паузы или остановки
 * первый проход разгребает сотню объявлений час-полтора, и запись каждые 10 минут была шумом
 * (7 строк за 07:49–08:53 17.11). Пуш директору не шёл и так: ключ известен с 28.10.
 */
export const SOMON_PENDING_DELAY_MS = 15 * 60_000;
export const SOMON_PENDING_DELAY_DEDUP_MS = 3 * 60 * 60_000;
export function pendingDelayed(head: { seenAt: Date; lastCheckedAt: Date | null } | undefined, now: Date): boolean {
  if (!head) return false;
  if (head.lastCheckedAt && head.lastCheckedAt.getTime() > now.getTime()) return false;
  return now.getTime() - head.seenAt.getTime() > SOMON_PENDING_DELAY_MS;
}

/** Bounded work per tick; no seller photos, texts or phone numbers are stored. */
export async function runSomonMonitorTick(pause: (ms: number) => Promise<void> = wait): Promise<void> {
  const deadline = Date.now() + 45000;
  const stuck = await prisma.somonDelivery.count({ where: { status: "SENDING", updatedAt: { lt: new Date(Date.now() - 120000) } } });
  if (stuck) await logSystemError("telegram", "Somon: обнаружены отправки с неизвестным результатом; автоматического повтора нет", { dedupKey: "somon-delivery-stuck" });
  let state = await prisma.somonMonitor.findUnique({ where: { id: "singleton" } });
  // Об остановке источника говорит своя тревога (sourceStop.ts).
  if (!state?.enabled || state.sourceStopped) return cronSkipped("off", state?.enabled ? "источник остановлен" : "заявки Somon выключены", undefined);
  if (state.blockedUntil && state.blockedUntil > new Date()) return cronSkipped("hours", "сайт просил паузу", undefined);
  // Пауза уведомлений площадок: объявления не разбираем и очередь не трогаем — после снятия паузы всё продолжится.
  // Рыночный каталог при этом не стоит: квартиры обновляет инкремент рынка (somonMonitorFeedsMarket выше).
  if (await isTelegramPortalAlertsPaused()) return cronSkipped("off", "уведомления площадок на паузе", undefined);
  try {
    if (!state.contactKeyFingerprint || state.contactKeyFingerprint !== somonKeyFingerprint()) throw new Error("contact identity key changed");
  } catch {
    await logSystemError("cron", "Somon: проверка повторных контактов недоступна; мониторинг остановлен", { dedupKey: "somon-contact-key" });
    return;
  }
  try {
    if (!state.baselineAt) {
      for (let count = 0; count < MAX_PAGES_PER_TICK && Date.now() < deadline; count++) {
        state = await prisma.somonMonitor.findUnique({ where: { id: "singleton" } });
        if (!state?.enabled || state.baselineAt || state.sourceStopped) return;
        const n = state.baselineNextPage;
        let data: Awaited<ReturnType<typeof page>>;
        try { data = await page(n); }
        catch (error) {
          if (n > 1 && ((error instanceof SomonSourceUnavailable && error.status === 404) || error instanceof SomonEmptyListing)) {
            await pause(10200); const first = await page(1);
            if (await finishShrunkBaseline(n, first.last)) return;
          }
          throw error;
        }
        if (data.last < n) {
          await pause(10200); const first = await page(1);
          if (await finishShrunkBaseline(n, first.last)) return;
          throw new Error("Somon baseline pagination changed unexpectedly");
        }
        if (data.ads.some(a => a.sellerId === null)) await logSystemError("cron", "Somon: в выдаче нет ID автора у части объявлений; счёт объявлений продавца неизвестен — такие продавцы уходят на проверку", { dedupKey: "somon-seller-id-missing" });
        const result = await recordBaselinePage(n, data.last, data.ads.map(a => ({ id: String(a.id), sellerId: a.sellerId })));
        if (result === "complete" || result === "disabled") return;
        if (Date.now() < deadline) await pause(10200);
      }
      return;
    }
    const token = await claimRegularScan(new Date());
    if (token) {
      try {
        for (let count = 0; count < MAX_PAGES_PER_TICK && Date.now() < deadline; count++) {
          state = await prisma.somonMonitor.findUnique({ where: { id: "singleton" } });
          if (!state?.enabled || state.sourceStopped || state.scanLeaseToken !== token) return;
          const n = state.scanPage;
          const data = await page(n);
          let rejectedSlug = false;
          const listings = data.ads.flatMap(a => {
            const m = /^\/adv\/(\d+_[\w%-]+)\/$/.exec(a.url ?? "");
            if (!m || !m[1].startsWith(`${a.id}_`) || m[1].length > String(a.id).length + 181) { rejectedSlug = true; return []; }
            return [{ id: String(a.id), slug: m[1], sellerId: a.sellerId }];
          });
          if (rejectedSlug) await logSystemError("cron", "Somon: часть ссылок объявлений не удалось обработать", { dedupKey: "somon-invalid-slug" });
          if (data.ads.some(a => a.sellerId === null)) await logSystemError("cron", "Somon: в выдаче нет ID автора у части объявлений; счёт объявлений продавца неизвестен — такие продавцы уходят на проверку", { dedupKey: "somon-seller-id-missing" });
          await recordNewObservations(listings);
          const regular = data.ads.filter(a => a.ad_type?.type === "regular");
          const firstRegular = state.scanRegularPage ?? (regular.length ? n : null);
          const safeTail = firstRegular !== null && n > firstRegular && regular.length > 0 && clearlyOlderThanTenMinutes(regular[regular.length - 1].published ?? undefined);
          const capped = n >= MAX_SCAN_PAGES;
          const done = safeTail || n >= data.last || capped;
          if (!(await advanceScan(token, n, firstRegular, done))) return;
          if (capped && !safeTail && n < data.last) await logSystemError("cron", "Somon: достигнут предел страниц; часть новых объявлений могла быть пропущена", { dedupKey: "somon-coverage-limit" });
          if (done) break;
          if (Date.now() < deadline) await pause(10200);
        }
      } finally { await releaseScan(token); }
      if (Date.now() < deadline) await pause(10200);
    }
    if (Date.now() < deadline) {
      const pending = await prisma.somonSeenAdvert.findMany({
        where: { status: "PENDING", baseline: false, OR: [{ phoneRetryAt: null }, { phoneRetryAt: { lte: new Date() } }] },
        orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { seenAt: "asc" }, { advertId: "asc" }],
        take: 2, select: { advertId: true, seenAt: true, lastCheckedAt: true },
      });
      if (pendingDelayed(pending[0], new Date())) await logSystemError("cron", "Somon: очередь объявлений задерживается более 15 минут", { dedupKey: "somon-pending-delay", dedupWindowMs: SOMON_PENDING_DELAY_DEDUP_MS });
      for (const item of pending) {
        if (Date.now() >= deadline) break;
        const result = await processSomonPending(item.advertId, pause);
        if (result === "waiting" || result === "unknown") break;
        if (Date.now() < deadline) await pause(10200);
      }
    }
    await cleanupSomonReceipts();
    // Мягкая дозапись ключа автора старым записям: одна страница за тик, после доставки,
    // чтобы не отнимать у неё бюджет источника (сброса baseline нет — рассылка идёт).
    // Источник ещё не готов (интервал запросов) — not_ready ниже, повтор в следующий тик.
    state = await prisma.somonMonitor.findUnique({ where: { id: "singleton" } });
    if (state?.enabled && !state.sourceStopped && state.sellerKeyRekeyPage !== null && deadline - Date.now() > 12000) {
      const n = state.sellerKeyRekeyPage;
      let data: Awaited<ReturnType<typeof page>> | null;
      try { data = await page(n); }
      catch (error) {
        // Выдача стала короче курсора — дописывать больше нечего, проход завершён.
        if (n > 1 && ((error instanceof SomonSourceUnavailable && error.status === 404) || error instanceof SomonEmptyListing)) data = null;
        else throw error;
      }
      await rekeySellerPage(n, data ? data.last : n, data ? data.ads.map(a => ({ id: String(a.id), sellerId: a.sellerId })) : []);
    }
  } catch (error) {
    if (error instanceof SomonSourceUnavailable && error.reason === "not_ready") return;
    throw error;
  }
}
