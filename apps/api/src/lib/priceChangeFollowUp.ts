/**
 * ПОСЛЕ СМЕНЫ ЦЕНЫ: ОПИСАНИЕ, ОБЛОЖКА, ОЗВУЧКА — ВСЕГДА (28.12.2026). Владелец: «когда цену меняешь, чтобы и в описании
 * менялось, и в обложке, и в озвучке. Все 3 момента должны быть всегда соблюдены».
 *
 * Дверь смены цены одна на все пути (правка карточки, заявка «Цена изменилась» и её одобрение, Шабнам и её откат,
 * правка цены с сайта, «Принять правку сайта»), из двух шагов; сторож `npm run audit:price-door` не пускает запись цены
 * мимо неё:
 *   1. в транзакции записи — `stagePropertyPriceDelivery` (lib/propertyPriceDelivery.ts): подпись ролика и описание сайта
 *      переписаны, правка вышедших постов Facebook/Telegram/YouTube в очереди, сайт в очереди;
 *   2. после фиксации — `runPostUpdateEffects` (lib/propertyUpdateEffects.ts): новая озвучка заказана, и отсюда
 *      (`schedulePriceChangeFollowUp`) три задания очереди:
 *        • `clip-frame-price` сразу — есть ли цена на картинке готового ролика (по кадрам, lib/clipFramePrice.ts); есть и
 *          она другая — ролик сам уходит монтажёру на перемонтаж от имени СИСТЕМЫ (lib/propertySendBack.ts::
 *          sendPropertyBackAsSystem), не чаще раза в сутки на объект и не больше суточного предела на всё агентство;
 *        • `price-change-cover` через 30 с — обложка для соцсетей перерисовывается с новой ценой;
 *        • `price-change-check` через 15 мин — ИТОГ (`priceSyncReport`): ОДНО сообщение тому, кто менял цену, и
 *          ответственному, на его языке: что ушло на перемонтаж, что осталось со старой ценой и что сделать руками.
 *          Всё сошлось — тихо. Отдельных сообщений по ходу (перемонтаж, подпись руками) больше нет (ревью #678).
 *
 * Что CRM сама сделать НЕ МОЖЕТ, не молчит: подпись в TikTok, Instagram и Threads программой не правится; обложку,
 * поставленную руками, CRM не трогает; картинку ролика не удалось проверить — «картинка не проверена» с кнопкой.
 * Каждая автоматика — за рубильником в Настройках (умолчание ВКЛ): `priceChangeCoverRefreshEnabled`,
 * `priceChangeCheckEnabled`, `priceChangeAutoRemakeEnabled` и предел `priceChangeAutoRemakeDailyLimit`.
 */
import { dushanbeDayKey, propertyPriceTjs } from "@royal-home/shared";
import { prisma } from "../db.js";
import { enqueueBackgroundJob } from "../jobs/enqueue.js";
import { checkClipFramePriceDetailed, CLIP_FRAME_PRICE_JOB_TYPE, queueClipFrameCheck, type ClipFramePriceDeps } from "./clipFramePrice.js";
import { frameUnverified } from "./clipPriceInFrame.js";
import { enqueueDirectorAlert } from "./directorAlertQueue.js";
import { dushanbeStartOfToday } from "./dushanbeTime.js";
import { picturePriceOf, picturePriceText } from "./narrationClipRoute.js";
import { NARRATION_STUCK_TEXT } from "./narrationGeneration.js";
import { NARRATION_CLOSED_STATUSES } from "./narrationOptOut.js";
import { narrationRenewal } from "./narrationPlan.js";
import { narrationVoicePriceBlock } from "./propertyNarration.js";
import { priceInPictureComment } from "./priceInPictureRemake.js";
import { sendPropertyBackAsSystem, type SendBackAsResult } from "./propertySendBack.js";
import { loadUsdRateInfo } from "./money.js";
import { buildPriceDisplay } from "./reelsCaptionTemplate.js";
import { logSystemAudit } from "./audit.js";
import { logSystemError } from "./systemError.js";

export const PRICE_CHANGE_COVER_JOB_TYPE = "price-change-cover";
export const PRICE_CHANGE_CHECK_JOB_TYPE = "price-change-check";
/** Обложку рисуем не сразу: несколько правок цены подряд сливаются в одну перерисовку. */
export const PRICE_CHANGE_COVER_DELAY_MS = 30_000;
/** Озвучка собирается минуту-две, обложка — до нескольких минут: раньше проверять — пугать людей ложной тревогой. */
export const PRICE_CHANGE_CHECK_DELAY_MS = 15 * 60_000;
export const PRICE_CHANGE_CHECK_MAX_ATTEMPTS = 4;
/** Тот же ролик по той же причине второй раз за сутки сам не отправляем: монтажёр мог ещё не успеть. */
export const AUTO_REMAKE_REPEAT_WINDOW_MS = 24 * 3_600_000;
/** Префикс обложки, поставленной руками (lib/video/coverOpenAi.ts::MANUAL_COVER_HASH_PREFIX; без импорта — без sharp в цепочке). */
const MANUAL_COVER_PREFIX = "manual:";
/** Исполнитель автоперемонтажа в журнале и истории объекта. */
export const AUTO_REMAKE_CAUSE = "автоматически: цена изменилась, на картинке ролика старая цена";

export type PriceSyncPart = "DESCRIPTION" | "COVER" | "VOICE";
export type PriceSyncAction = "REMAKE" | "REDRAW_COVER" | "OPEN_VOICE" | null;
export type PriceSyncCode =
  | "CAPTION_STALE" | "CAPTION_MANUAL" | "COVER_STALE" | "COVER_MANUAL" | "PICTURE_OLD_PRICE" | "PICTURE_UNCHECKED"
  | "PICTURE_REMAKE_SENT" | "VOICE_STALE" | "VOICE_WAITS_APPROVAL";
export interface PriceSyncIssue {
  /** Какой из трёх пунктов правила не соблюдён. Картинка ролика — обложка ролика. */
  part: PriceSyncPart;
  code: PriceSyncCode;
  /** По-русски (карточка CRM и итог русскоязычным). */
  text: string;
  /** По-таджикски, на «шумо» (итог тем, кто пишет Шабнам по-таджикски). */
  tg: string;
  /** Кнопка на карточке: перемонтаж (тот же путь, что «Вернуть монтажёру»), перерисовать обложку, открыть озвучку. */
  action: PriceSyncAction;
}
export interface PriceSyncReport {
  priceTjs: number | null;
  /** Новая озвучка ещё собирается: проверке стоит подождать, а не звать человека. */
  voicePreparing: boolean;
  issues: PriceSyncIssue[];
}

const sum = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/gu, " ");
const MANUAL_CHANNELS: Record<string, string> = { INSTAGRAM: "Instagram", TIKTOK: "TikTok", THREADS: "Threads" };
const WAITS_APPROVAL = { text: "Озвучка с новой ценой готова и ждёт одобрения: прослушайте и одобрите в карточке.",
  tg: "Овоз бо нархи нав тайёр аст ва тасдиқи шуморо интизор аст: дар корти объект гӯш карда тасдиқ кунед." };

/** Цена карточки в её валюте — по ней сверяется обложка («95000 USD»): курс дня рисования сверку не ломает. */
export function priceSourceOf(p: { price: { toString(): string } | number; currency: string }): string {
  return `${Number(p.price.toString())} ${p.currency}`;
}

/** Новый ролик после перемонтажа сначала проверяют (модератор или хозяин объекта) или он выходит сам. */
async function clipReviewOn(): Promise<boolean> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { clipReviewEnabled: true, clipOwnerApproveEnabled: true } });
  return !!(s?.clipReviewEnabled || s?.clipOwnerApproveEnabled);
}

/**
 * ЧТО СЕЙЧАС НЕ СОВПАДАЕТ С ЦЕНОЙ КАРТОЧКИ — живая проверка, без записи (это и есть сторож «озвучка / ролик / обложка
 * / подпись не совпадают с ценой карточки»). Её показывает карточка объекта (GET /properties/:id/price-sync) и её же
 * читает итог через 15 минут. `afterChange` — сразу после смены цены: добавляет то, что CRM не может узнать сама
 * (подпись в TikTok / Instagram / Threads, обложка руками).
 */
export async function priceSyncReport(propertyId: string, opts: { afterChange?: boolean } = {}): Promise<PriceSyncReport> {
  const p = await prisma.property.findUnique({
    where: { id: propertyId },
    include: { narrationVersions: { orderBy: { revision: "desc" }, take: 1 } },
  });
  const empty: PriceSyncReport = { priceTjs: null, voicePreparing: false, issues: [] };
  if (!p || p.deletedAt || (NARRATION_CLOSED_STATUSES as readonly string[]).includes(p.status)) return empty;
  const rate = p.currency === "USD" ? (await loadUsdRateInfo()).rate : null;
  const card = propertyPriceTjs(p.price.toString(), p.currency, rate);
  const issues: PriceSyncIssue[] = [];
  const channels = p.publishedChannels ?? [];

  // 1. ОПИСАНИЕ: подпись ролика в базе несёт цену карточки (её же уводит в посты очередь правки). У долларового
  // объекта сверяем доллары: сомони в скобках посчитаны по курсу дня записи и от курса расходятся сами (ревью #678).
  if (p.reelsCaption && channels.length && !p.reelsCaption.includes(buildPriceDisplay(p.price, p.currency))) {
    issues.push({ part: "DESCRIPTION", code: "CAPTION_STALE", action: null,
      text: "В подписи к ролику нет цены карточки: поправьте цену в подписи, иначе посты останутся со старой.",
      tg: "Дар матни зери видео нархи нав нест: нархро дар матн дуруст кунед, вагарна постҳо бо нархи кӯҳна мемонанд." });
  }
  if (opts.afterChange) {
    const manual = channels.filter((c) => c in MANUAL_CHANNELS).map((c) => MANUAL_CHANNELS[c]);
    if (manual.length) {
      issues.push({ part: "DESCRIPTION", code: "CAPTION_MANUAL", action: null,
        text: `${manual.join(", ")}: поправьте цену в подписи поста вручную, программе эти площадки менять подпись не дают.`,
        tg: `${manual.join(", ")}: нархро дар матни пост худатон дуруст кунед, ин шабакаҳо ба барнома иваз карданро намегузоранд.` });
    }
  }

  // 2. ОБЛОЖКА: цена на обложке для соцсетей (в валюте карточки, по которой рисовали) и картинка самого ролика.
  if (p.socialCoverSquareUrl || p.socialCoverStoryUrl) {
    const stale = p.socialCoverPriceSource
      ? p.socialCoverPriceSource !== priceSourceOf(p)
      : p.currency === "TJS" && p.socialCoverPriceTjs != null && card != null && Math.abs(p.socialCoverPriceTjs - card) >= 1;
    if (stale) {
      const was = p.socialCoverPriceTjs != null ? `${sum(p.socialCoverPriceTjs)} сомони` : "прежняя";
      const now = buildPriceDisplay(p.price, p.currency);
      issues.push({ part: "COVER", code: "COVER_STALE", action: "REDRAW_COVER",
        text: `На обложке цена ${was}, в карточке ${now}. Нажмите «Перерисовать обложку».`,
        tg: `Дар муқова нархи ${was.replace("сомони", "сомонӣ").replace("прежняя", "кӯҳна")} аст, дар корти объект ${now}. «Перерисовать обложку»-ро пахш кунед.` });
    } else if (opts.afterChange && p.socialCoverInputHash?.startsWith(MANUAL_COVER_PREFIX)) {
      issues.push({ part: "COVER", code: "COVER_MANUAL", action: "REDRAW_COVER",
        text: "Обложку ставили руками, CRM её не перерисовывает: проверьте цену на ней или нажмите «Перерисовать обложку».",
        tg: "Муқоваро дастӣ гузошта буданд, CRM онро иваз намекунад: нархи онро санҷед ё «Перерисовать обложку»-ро пахш кунед." });
    }
  }
  if (p.videoHandoffStatus === "RECEIVED") {
    const picture = picturePriceOf(p, rate);
    if (picture.status === "OLD") {
      issues.push({ part: "COVER", code: "PICTURE_OLD_PRICE", action: "REMAKE",
        text: `На картинке самого ролика набрана цена ${picturePriceText(picture)}${card != null ? `, в карточке ${sum(card)} сомони` : ""}: CRM не может её заменить. Голос и подпись обновятся, картинку исправит перемонтаж: нажмите «Отправить на перемонтаж».`,
        tg: `Дар расми худи видео нархи ${picturePriceText(picture, "tg")} навишта шудааст, CRM онро иваз карда наметавонад. Овоз ва матн нав мешаванд, расмро монтажи нав дуруст мекунад: «Отправить на перемонтаж»-ро пахш кунед.` });
    } else if (picture.status === "UNKNOWN" && frameUnverified(p) && (opts.afterChange || await priceMovedSince(p.id, p.videoHandoffReceivedAt))) {
      issues.push({ part: "COVER", code: "PICTURE_UNCHECKED", action: "REMAKE",
        text: "Картинку ролика проверить пока не удалось: если на ней набрана старая цена, нажмите «Отправить на перемонтаж». CRM проверит её ещё раз позже.",
        tg: "Расми видеоро ҳоло санҷида натавонистем: агар дар он нархи кӯҳна навишта бошад, «Отправить на перемонтаж»-ро пахш кунед. CRM баъдтар боз месанҷад." });
    }
  } else if ((p.videoHandoffStatus === "QUEUED" || p.videoHandoffStatus === "SENT_TO_EDITOR")
    && (p.videoHandoffRemakeReason === "PRICE_IN_PICTURE" || p.videoHandoffRoundRemakeReason === "PRICE_IN_PICTURE")) {
    const review = await clipReviewOn();
    issues.push({ part: "COVER", code: "PICTURE_REMAKE_SENT", action: null,
      text: `Цена была нарисована на самом ролике, CRM не может её заменить. Ролик ушёл монтажёру: он поправит цену на картинке. ${review ? "Новый ролик сначала придёт на проверку, после одобрения выйдет сам." : "Новый ролик выйдет сам, когда монтажёр его сдаст."} Вышедшие посты пока остаются.`,
      tg: `Нарх дар худи видео навишта шуда буд, CRM онро иваз карда наметавонад. Видео ба монтажёр рафт: ӯ нархро дар расм дуруст мекунад. ${review ? "Видеои нав аввал барои санҷиш меояд, баъди тасдиқ худаш нашр мешавад." : "Видеои нав баъди супоридани монтажёр худаш нашр мешавад."} Постҳои баромада ҳоло мемонанд.` });
  }

  // 3. ОЗВУЧКА: последняя версия называет цену карточки; нет — собирается ли новая сама.
  let voicePreparing = false;
  const latest = p.narrationVersions[0];
  if (latest && !p.narrationOff) {
    const block = narrationVoicePriceBlock(latest, p);
    if (block) {
      const renewal = await narrationRenewal(p.id);
      if (renewal === "PREPARING") voicePreparing = true;
      else if (renewal === "READY") issues.push({ part: "VOICE", code: "VOICE_WAITS_APPROVAL", action: "OPEN_VOICE", ...WAITS_APPROVAL });
      else {
        issues.push({ part: "VOICE", code: "VOICE_STALE", action: "OPEN_VOICE",
          text: renewal === "STUCK" ? `Озвучка называет старую цену. ${NARRATION_STUCK_TEXT}` : "Озвучка называет старую цену, а новая сама не соберётся (автоозвучка выключена). Закажите озвучку в карточке.",
          tg: renewal === "STUCK"
            ? "Овоз нархи кӯҳнаро мегӯяд ва овози пешина овезон мондааст: аз роҳбарият хоҳиш кунед, ки онро дар корти объект санҷад."
            : "Овоз нархи кӯҳнаро мегӯяд ва овози нав худ аз худ сохта намешавад (овоздиҳии худкор хомӯш аст). Онро дар корти объект фармоиш диҳед." });
      }
    } else if (latest.status === "READY" && !latest.approvedAt && latest.storageKey) {
      issues.push({ part: "VOICE", code: "VOICE_WAITS_APPROVAL", action: "OPEN_VOICE", ...WAITS_APPROVAL });
    }
  }
  return { priceTjs: card, voicePreparing, issues };
}

/** Цену меняли после приёма этого ролика (история цен). Без даты приёма — была ли смена вообще. */
async function priceMovedSince(propertyId: string, since: Date | null): Promise<boolean> {
  return (await prisma.priceChange.count({ where: { propertyId, ...(since ? { createdAt: { gt: since } } : {}) } })) > 0;
}

export interface PriceFollowUpScheduled {
  /** frameCheck — картинку ролика ещё не смотрели и проверка поставлена (прогноз «выйдет с новым голосом» под оговоркой).
   *  QUEUED — обложка перерисуется; MANUAL — обложку ставили руками; OFF — рубильник в Настройках; NOT_QUEUED — очередь
   *  заданий не приняла (модуль пульта выключен или сбой базы); NONE — обложки нет. */
  cover: "QUEUED" | "MANUAL" | "OFF" | "NOT_QUEUED" | "NONE";
  frameCheck: boolean;
  check: boolean;
}

type Flags = { priceChangeCoverRefreshEnabled: boolean; priceChangeCheckEnabled: boolean; priceChangeAutoRemakeEnabled: boolean; priceChangeAutoRemakeDailyLimit: number; coverGenerationEnabled: boolean };
async function loadFlags(): Promise<Flags> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" },
    select: { priceChangeCoverRefreshEnabled: true, priceChangeCheckEnabled: true, priceChangeAutoRemakeEnabled: true, priceChangeAutoRemakeDailyLimit: true, coverGenerationEnabled: true } });
  return { priceChangeCoverRefreshEnabled: s?.priceChangeCoverRefreshEnabled ?? true, priceChangeCheckEnabled: s?.priceChangeCheckEnabled ?? true,
    priceChangeAutoRemakeEnabled: s?.priceChangeAutoRemakeEnabled ?? true, priceChangeAutoRemakeDailyLimit: s?.priceChangeAutoRemakeDailyLimit ?? 5,
    coverGenerationEnabled: s?.coverGenerationEnabled ?? true };
}

/** Итог через `delayMs` (одно задание на объект: ждущее с тем же ключом и сработает). Рубильник выключен — false. */
export async function queuePriceSyncCheck(propertyId: string, actorId?: string, delayMs: number = PRICE_CHANGE_CHECK_DELAY_MS): Promise<boolean> {
  if (!(await loadFlags()).priceChangeCheckEnabled) return false;
  return (await enqueueBackgroundJob({ type: PRICE_CHANGE_CHECK_JOB_TYPE, payload: { propertyId, ...(actorId ? { actorId } : {}) }, maxAttempts: PRICE_CHANGE_CHECK_MAX_ATTEMPTS,
    dedupeKey: `${PRICE_CHANGE_CHECK_JOB_TYPE}:${propertyId}`, runAt: new Date(Date.now() + delayMs) })).enqueued;
}

/**
 * ШАГ ДВЕРИ ПОСЛЕ ФИКСАЦИИ ЦЕНЫ: зовёт только `runPostUpdateEffects` (lib/propertyUpdateEffects.ts). Не бросает: сбой —
 * в журнал, смена цены уже записана. Задание с тем же ключом уже ждёт — оно и сработает по свежей цене (постановка
 * второй раз за 30 секунд — тоже «в очереди», jobs/enqueue.ts). Проданный и снятый объект — ничего не ставим.
 */
export async function schedulePriceChangeFollowUp(propertyId: string, actorId?: string): Promise<PriceFollowUpScheduled> {
  const out: PriceFollowUpScheduled = { cover: "NONE", frameCheck: false, check: false };
  try {
    const [flags, p] = await Promise.all([
      loadFlags(),
      prisma.property.findUnique({ where: { id: propertyId }, select: { status: true, deletedAt: true, socialCoverSquareUrl: true, socialCoverStoryUrl: true, socialCoverInputHash: true,
        videoHandoffStatus: true, videoHandoffFinalPath: true, clipFramePriceFor: true, clipFramePriceStatus: true } }),
    ]);
    if (!p || p.deletedAt || (NARRATION_CLOSED_STATUSES as readonly string[]).includes(p.status)) return out;
    if (p.videoHandoffStatus === "RECEIVED") {
      // Ставим всегда (сверить проверенную цену с новой ценой карточки), а «проверка идёт» — только если этот ролик ещё не смотрели.
      const queued = await queueClipFrameCheck(propertyId, actorId ? { actorId } : {});
      out.frameCheck = queued && !(p.videoHandoffFinalPath && p.clipFramePriceFor === p.videoHandoffFinalPath && p.clipFramePriceStatus);
    }
    if (p.socialCoverSquareUrl || p.socialCoverStoryUrl) {
      if (p.socialCoverInputHash?.startsWith(MANUAL_COVER_PREFIX)) out.cover = "MANUAL";
      else if (flags.priceChangeCoverRefreshEnabled && flags.coverGenerationEnabled) {
        out.cover = (await enqueueBackgroundJob({ type: PRICE_CHANGE_COVER_JOB_TYPE, payload: { propertyId }, maxAttempts: 3,
          dedupeKey: `${PRICE_CHANGE_COVER_JOB_TYPE}:${propertyId}`, runAt: new Date(Date.now() + PRICE_CHANGE_COVER_DELAY_MS) })).enqueued ? "QUEUED" : "NOT_QUEUED";
      } else out.cover = "OFF";
    }
    out.check = await queuePriceSyncCheck(propertyId, actorId);
  } catch (err) {
    await logSystemError("api", `Объект ${propertyId}: обложка и проверка после смены цены не поставлены — ${err instanceof Error ? err.message : String(err)}`, { dedupKey: "price-change-follow-up" });
  }
  return out;
}

/** Слова для ответа человеку сразу после смены цены: что будет с обложкой. null — сказать нечего. */
export function coverFollowUpText(cover: PriceFollowUpScheduled["cover"]): string | null {
  if (cover === "QUEUED") return "Обложка перерисуется с новой ценой за пару минут.";
  if (cover === "MANUAL") return "Обложку ставили руками: проверьте цену на ней или нажмите «Перерисовать обложку».";
  if (cover === "OFF") return "Обложка осталась со старой ценой: перерисовка после смены цены выключена в Настройках. Нажмите «Перерисовать обложку» в карточке.";
  if (cover === "NOT_QUEUED") return "Обложку с новой ценой CRM сейчас поставить не смогла: нажмите «Перерисовать обложку» в карточке.";
  return null;
}

/** Задание `price-change-cover`: обложка с ценой карточки. Кэш обложки по входам сам пропустит, если цена та же. */
export async function refreshCoverAfterPriceChange(propertyId: string): Promise<"REDRAWN" | "SKIPPED" | "FAILED"> {
  const flags = await loadFlags();
  if (!flags.priceChangeCoverRefreshEnabled || !flags.coverGenerationEnabled) return "SKIPPED";
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { deletedAt: true, status: true, socialCoverInputHash: true, socialCoverSquareUrl: true, socialCoverStoryUrl: true } });
  if (!p || p.deletedAt || (NARRATION_CLOSED_STATUSES as readonly string[]).includes(p.status)
    || !(p.socialCoverSquareUrl || p.socialCoverStoryUrl) || p.socialCoverInputHash?.startsWith(MANUAL_COVER_PREFIX)) return "SKIPPED";
  // Импорт по месту: обложки тянут sharp и шаблоны, остальной двери они не нужны.
  const { makePropertyCover } = await import("./video/coverOpenAi.js");
  return (await makePropertyCover(propertyId)) ? "REDRAWN" : "FAILED";
}

export type AutoRemakeOutcome = "SENT" | "REFUSED" | "OFF" | "RECENT" | "LIMIT";
export interface FrameCheckOutcome {
  picture: "NONE" | "SAME" | "OLD" | "UNKNOWN";
  remake: AutoRemakeOutcome | null;
  /** Картинку не удалось посмотреть, а стоит повторить позже (потолок дня, модель, кадры). */
  retry: boolean;
  error?: string;
}
export interface FrameCheckDeps extends ClipFramePriceDeps {
  sendBack?: (input: Parameters<typeof sendPropertyBackAsSystem>[0]) => Promise<SendBackAsResult>;
}

/** Сводное сообщение руководству «предел автоперемонтажей исчерпан» — одно в сутки. */
async function alertAutoRemakeLimit(limit: number, shortId: number): Promise<void> {
  const tag = `price-auto-remake-limit:${dushanbeDayKey(new Date())}`;
  if (await prisma.pendingDirectorAlert.findFirst({ where: { tag }, select: { id: true } })) return;
  await enqueueDirectorAlert({
    title: "Перемонтажи из-за старой цены на картинке: предел на сегодня",
    body: `Сегодня CRM уже сама отправила ${limit} роликов на перемонтаж из-за старой цены на картинке. Остальные (первый — объект №${shortId}) не отправлены: они видны в карточках с кнопкой «Отправить на перемонтаж». Предел меняется в Настройках, «Каналы».`,
    url: `/properties/${shortId}#rh-price-sync`, kind: "task", tag, recipientRoles: ["DIRECTOR", "ADMIN"],
  });
}

/**
 * Задание `clip-frame-price`: посмотреть кадры ролика; цена на картинке есть и она не та — ролик сам уходит монтажёру
 * (рубильник `priceChangeAutoRemakeEnabled`) от имени СИСТЕМЫ (sendPropertyBackAsSystem: тот же sendBackToMontajer, что у
 * кнопки, старые посты не снимаются). Не отправляет: объект уже у монтажёра; тот же ролик по этой причине уже уходил за
 * сутки; суточный предел на агентство исчерпан (руководству одно сообщение). Причина — в историю объекта, человек
 * увидит её в итоге и в карточке с кнопкой.
 */
export async function frameCheckAndAutoRemake(propertyId: string, deps: FrameCheckDeps = {}): Promise<FrameCheckOutcome> {
  const checked = await checkClipFramePriceDetailed(propertyId, deps);
  const p = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!p || p.deletedAt || p.videoHandoffStatus !== "RECEIVED" || (NARRATION_CLOSED_STATUSES as readonly string[]).includes(p.status)) return { picture: "UNKNOWN", remake: null, retry: false };
  const rate = p.currency === "USD" ? (await loadUsdRateInfo()).rate : null;
  const picture = picturePriceOf(p, rate);
  if (picture.status !== "OLD") return { picture: picture.status, remake: null, retry: picture.status === "UNKNOWN" && checked.verdict === null && checked.retry };
  const flags = await loadFlags();
  const refuse = (remake: AutoRemakeOutcome, why: string): FrameCheckOutcome => {
    logSystemAudit("PROPERTY_FIELDS_CHANGED", "Property", propertyId, { shortId: p.shortId,
      changes: [{ field: "videoHandoffStatus", label: "Ролик", was: `на картинке цена ${picturePriceText(picture)}`, becomes: `сам на перемонтаж не ушёл: ${why}` }] });
    return { picture: "OLD", remake, retry: false, error: why };
  };
  if (!flags.priceChangeAutoRemakeEnabled) return { picture: "OLD", remake: "OFF", retry: false };
  const recent = await prisma.videoRemakeRequest.findFirst({ where: { propertyId, reason: "PRICE_IN_PICTURE",
    createdAt: { gte: new Date(Date.now() - AUTO_REMAKE_REPEAT_WINDOW_MS) } }, select: { id: true } });
  if (recent) return refuse("RECENT", "по этой причине его уже отправляли за последние сутки");
  const today = await prisma.videoRemakeRequest.count({ where: { reason: "PRICE_IN_PICTURE", requestedById: null, createdAt: { gte: dushanbeStartOfToday() } } });
  if (today >= flags.priceChangeAutoRemakeDailyLimit) {
    await alertAutoRemakeLimit(flags.priceChangeAutoRemakeDailyLimit, p.shortId).catch(() => undefined);
    return refuse("LIMIT", `предел ${flags.priceChangeAutoRemakeDailyLimit} автоперемонтажей в сутки исчерпан`);
  }
  const sent = await (deps.sendBack ?? sendPropertyBackAsSystem)({ propertyId, reason: "PRICE_IN_PICTURE", comment: await priceInPictureComment(propertyId), cause: AUTO_REMAKE_CAUSE });
  return sent.ok ? { picture: "OLD", remake: "SENT", retry: false } : refuse("REFUSED", sent.error);
}

/** Задание проверки кадров этого объекта ещё ждёт или идёт: итогу стоит подождать его ответа. */
export async function frameCheckPending(propertyId: string): Promise<boolean> {
  return (await prisma.backgroundJob.count({ where: { dedupeKey: `${CLIP_FRAME_PRICE_JOB_TYPE}:${propertyId}`, status: { in: ["PENDING", "RUNNING"] } } })) > 0;
}
