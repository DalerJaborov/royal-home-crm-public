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
 *          она другая — ролик сам уходит монтажёру на перемонтаж с понятной причиной (владелец 28.12: «если цена в самом
 *          видео есть — просто отправляй самому монтажёру»);
 *        • `price-change-cover` через 30 с — обложка для соцсетей перерисовывается с новой ценой;
 *        • `price-change-check` через 15 мин — что осталось со старой ценой (`priceSyncReport`); осталось — ОДНО
 *          уведомление ответственному со ссылкой на карточку, где те же строки стоят с кнопками. Всё сошлось — тихо.
 *
 * Что CRM сама сделать НЕ МОЖЕТ, не молчит: подпись в TikTok, Instagram и Threads программой не правится; обложку,
 * поставленную руками, CRM не трогает; исходников ролика на сервере нет — перемонтаж ждёт человека.
 * Каждая автоматика — за рубильником в Настройках (умолчание ВКЛ): `priceChangeCoverRefreshEnabled`,
 * `priceChangeCheckEnabled`, `priceChangeAutoRemakeEnabled`.
 */
import { propertyPriceTjs } from "@royal-home/shared";
import { prisma } from "../db.js";
import { enqueueBackgroundJob } from "../jobs/enqueue.js";
import { checkClipFramePrice, CLIP_FRAME_PRICE_JOB_TYPE } from "./clipFramePrice.js";
import { picturePriceOf } from "./narrationClipRoute.js";
import { NARRATION_STUCK_TEXT } from "./narrationGeneration.js";
import { NARRATION_CLOSED_STATUSES } from "./narrationOptOut.js";
import { narrationRenewal } from "./narrationPlan.js";
import { narrationVoicePriceBlock } from "./propertyNarration.js";
import { priceInPictureComment } from "./priceInPictureRemake.js";
import { propertyOwnerAgentId } from "./propertyOwner.js";
import { loadMoneyContext, loadUsdRateInfo } from "./money.js";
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
/** Префикс обложки, поставленной руками (lib/video/coverOpenAi.ts::MANUAL_COVER_HASH_PREFIX; без импорта — без sharp в цепочке). */
const MANUAL_COVER_PREFIX = "manual:";

export type PriceSyncPart = "DESCRIPTION" | "COVER" | "VOICE";
export type PriceSyncAction = "REMAKE" | "REDRAW_COVER" | "OPEN_VOICE" | null;
export interface PriceSyncIssue {
  /** Какой из трёх пунктов правила не соблюдён. Картинка ролика — обложка ролика. */
  part: PriceSyncPart;
  code: "CAPTION_STALE" | "CAPTION_MANUAL" | "COVER_STALE" | "COVER_MANUAL" | "PICTURE_OLD_PRICE" | "VOICE_STALE" | "VOICE_WAITS_APPROVAL";
  text: string;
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
const WAITS_APPROVAL = "Озвучка с новой ценой готова и ждёт одобрения: прослушайте и одобрите в карточке.";

/**
 * ЧТО СЕЙЧАС НЕ СОВПАДАЕТ С ЦЕНОЙ КАРТОЧКИ — живая проверка, без записи (это и есть сторож «озвучка / ролик / обложка
 * / подпись не совпадают с ценой карточки»). Её показывает карточка объекта (GET /properties/:id/price-sync) и её же
 * читает проверка через 15 минут. `afterChange` — сразу после смены цены: добавляет то, что CRM не может узнать сама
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

  // 1. ОПИСАНИЕ: подпись ролика в базе несёт цену карточки (её же уводит в посты очередь правки).
  if (p.reelsCaption && channels.length) {
    const money = await loadMoneyContext();
    if (!money.fallback && !p.reelsCaption.includes(buildPriceDisplay(p.price, p.currency, money))) {
      issues.push({ part: "DESCRIPTION", code: "CAPTION_STALE", action: null,
        text: "В подписи к ролику нет цены карточки: поправьте цену в подписи, иначе посты останутся со старой." });
    }
  }
  if (opts.afterChange) {
    const manual = channels.filter((c) => c in MANUAL_CHANNELS).map((c) => MANUAL_CHANNELS[c]);
    if (manual.length) {
      issues.push({ part: "DESCRIPTION", code: "CAPTION_MANUAL", action: null,
        text: `${manual.join(", ")}: поправьте цену в подписи поста вручную, программе эти площадки менять подпись не дают.` });
    }
  }

  // 2. ОБЛОЖКА: цена на обложке для соцсетей и цена на картинке самого ролика (по проверенным кадрам).
  if (p.socialCoverSquareUrl || p.socialCoverStoryUrl) {
    if (p.socialCoverPriceTjs != null && card != null && Math.abs(p.socialCoverPriceTjs - card) >= 1) {
      issues.push({ part: "COVER", code: "COVER_STALE", action: "REDRAW_COVER",
        text: `На обложке цена ${sum(p.socialCoverPriceTjs)} сомони, в карточке ${sum(card)}. Нажмите «Перерисовать обложку».` });
    } else if (opts.afterChange && p.socialCoverInputHash?.startsWith(MANUAL_COVER_PREFIX)) {
      issues.push({ part: "COVER", code: "COVER_MANUAL", action: "REDRAW_COVER",
        text: "Обложку ставили руками, CRM её не перерисовывает: проверьте цену на ней или нажмите «Перерисовать обложку»." });
    }
  }
  if (p.videoHandoffStatus === "RECEIVED") {
    const picture = picturePriceOf(p, rate);
    if (picture.status === "OLD") {
      issues.push({ part: "COVER", code: "PICTURE_OLD_PRICE", action: "REMAKE",
        text: `На картинке самого ролика набрана цена ${sum(picture.amount)} сомони${card != null ? `, в карточке ${sum(card)}` : ""}: CRM не может её заменить. Голос и подпись обновятся, картинку исправит перемонтаж.` });
    }
  }

  // 3. ОЗВУЧКА: последняя версия называет цену карточки; нет — собирается ли новая сама.
  let voicePreparing = false;
  const latest = p.narrationVersions[0];
  if (latest && !p.narrationOff) {
    const block = narrationVoicePriceBlock(latest, p);
    if (block) {
      const renewal = await narrationRenewal(p.id);
      if (renewal === "PREPARING") voicePreparing = true;
      else if (renewal === "READY") issues.push({ part: "VOICE", code: "VOICE_WAITS_APPROVAL", action: "OPEN_VOICE", text: WAITS_APPROVAL });
      else {
        issues.push({ part: "VOICE", code: "VOICE_STALE", action: "OPEN_VOICE",
          text: renewal === "STUCK" ? `Озвучка называет старую цену. ${NARRATION_STUCK_TEXT}` : "Озвучка называет старую цену, а новая сама не соберётся (автоозвучка выключена). Закажите озвучку в карточке." });
      }
    } else if (latest.status === "READY" && !latest.approvedAt && latest.storageKey) {
      issues.push({ part: "VOICE", code: "VOICE_WAITS_APPROVAL", action: "OPEN_VOICE", text: WAITS_APPROVAL });
    }
  }
  return { priceTjs: card, voicePreparing, issues };
}

export interface PriceFollowUpScheduled {
  /** QUEUED — обложка перерисуется; MANUAL — обложку ставили руками; OFF — рубильник; NONE — обложки нет. */
  cover: "QUEUED" | "MANUAL" | "OFF" | "NONE";
  frameCheck: boolean;
  check: boolean;
}

type Flags = { priceChangeCoverRefreshEnabled: boolean; priceChangeCheckEnabled: boolean; priceChangeAutoRemakeEnabled: boolean; coverGenerationEnabled: boolean };
async function loadFlags(): Promise<Flags> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" },
    select: { priceChangeCoverRefreshEnabled: true, priceChangeCheckEnabled: true, priceChangeAutoRemakeEnabled: true, coverGenerationEnabled: true } });
  return { priceChangeCoverRefreshEnabled: s?.priceChangeCoverRefreshEnabled ?? true, priceChangeCheckEnabled: s?.priceChangeCheckEnabled ?? true,
    priceChangeAutoRemakeEnabled: s?.priceChangeAutoRemakeEnabled ?? true, coverGenerationEnabled: s?.coverGenerationEnabled ?? true };
}

/**
 * ШАГ ДВЕРИ ПОСЛЕ ФИКСАЦИИ ЦЕНЫ: зовёт только `runPostUpdateEffects` (lib/propertyUpdateEffects.ts). Не бросает: сбой —
 * в журнал, смена цены уже записана. Задание с тем же ключом уже ждёт — оно и сработает по свежей цене.
 */
export async function schedulePriceChangeFollowUp(propertyId: string, actorId?: string): Promise<PriceFollowUpScheduled> {
  const out: PriceFollowUpScheduled = { cover: "NONE", frameCheck: false, check: false };
  try {
    const [flags, p] = await Promise.all([
      loadFlags(),
      prisma.property.findUnique({ where: { id: propertyId }, select: { socialCoverSquareUrl: true, socialCoverStoryUrl: true, socialCoverInputHash: true, videoHandoffStatus: true } }),
    ]);
    if (!p) return out;
    const queued = (r: { enqueued: boolean }) => r.enqueued;
    if (p.videoHandoffStatus === "RECEIVED") {
      out.frameCheck = queued(await enqueueBackgroundJob({ type: CLIP_FRAME_PRICE_JOB_TYPE, payload: { propertyId, ...(actorId ? { actorId } : {}) }, maxAttempts: 2,
        dedupeKey: `${CLIP_FRAME_PRICE_JOB_TYPE}:${propertyId}` }));
    }
    if (p.socialCoverSquareUrl || p.socialCoverStoryUrl) {
      if (p.socialCoverInputHash?.startsWith(MANUAL_COVER_PREFIX)) out.cover = "MANUAL";
      else if (flags.priceChangeCoverRefreshEnabled && flags.coverGenerationEnabled) {
        out.cover = queued(await enqueueBackgroundJob({ type: PRICE_CHANGE_COVER_JOB_TYPE, payload: { propertyId }, maxAttempts: 3,
          dedupeKey: `${PRICE_CHANGE_COVER_JOB_TYPE}:${propertyId}`, runAt: new Date(Date.now() + PRICE_CHANGE_COVER_DELAY_MS) })) ? "QUEUED" : "OFF";
      } else out.cover = "OFF";
    }
    if (flags.priceChangeCheckEnabled) {
      out.check = queued(await enqueueBackgroundJob({ type: PRICE_CHANGE_CHECK_JOB_TYPE, payload: { propertyId, ...(actorId ? { actorId } : {}) }, maxAttempts: PRICE_CHANGE_CHECK_MAX_ATTEMPTS,
        dedupeKey: `${PRICE_CHANGE_CHECK_JOB_TYPE}:${propertyId}`, runAt: new Date(Date.now() + PRICE_CHANGE_CHECK_DELAY_MS) }));
    }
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
  return null;
}

/** Задание `price-change-cover`: обложка с ценой карточки. Кэш обложки по входам сам пропустит, если цена та же. */
export async function refreshCoverAfterPriceChange(propertyId: string): Promise<"REDRAWN" | "SKIPPED" | "FAILED"> {
  const flags = await loadFlags();
  if (!flags.priceChangeCoverRefreshEnabled || !flags.coverGenerationEnabled) return "SKIPPED";
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { deletedAt: true, socialCoverInputHash: true, socialCoverSquareUrl: true, socialCoverStoryUrl: true } });
  if (!p || p.deletedAt || !(p.socialCoverSquareUrl || p.socialCoverStoryUrl) || p.socialCoverInputHash?.startsWith(MANUAL_COVER_PREFIX)) return "SKIPPED";
  // Импорт по месту: обложки тянут sharp и шаблоны, остальной двери они не нужны.
  const { makePropertyCover } = await import("./video/coverOpenAi.js");
  return (await makePropertyCover(propertyId)) ? "REDRAWN" : "FAILED";
}

/**
 * Задание `clip-frame-price`: посмотреть кадры ролика; цена на картинке есть и она не та — ролик сам уходит монтажёру
 * (рубильник `priceChangeAutoRemakeEnabled`). Перемонтаж — тем же путём, что «Вернуть монтажёру» (sendBackToMontajer),
 * причина «Цена на картинке» (без новых исходников) с понятным комментарием. Отказ (исходников нет, объект уже у монтажёра,
 * передача выключена) — в историю объекта и в проверку через 15 минут, там человек получит кнопку.
 */
export async function frameCheckAndAutoRemake(propertyId: string, actorId?: string): Promise<{ picture: "NONE" | "SAME" | "OLD" | "UNKNOWN"; remake: "SENT" | "REFUSED" | "OFF" | null; error?: string }> {
  await checkClipFramePrice(propertyId);
  const p = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!p || p.deletedAt || p.videoHandoffStatus !== "RECEIVED" || (NARRATION_CLOSED_STATUSES as readonly string[]).includes(p.status)) return { picture: "UNKNOWN", remake: null };
  const rate = p.currency === "USD" ? (await loadUsdRateInfo()).rate : null;
  const picture = picturePriceOf(p, rate);
  if (picture.status !== "OLD") return { picture: picture.status, remake: null };
  if (!(await loadFlags()).priceChangeAutoRemakeEnabled) return { picture: "OLD", remake: "OFF" };
  // Заявка на перемонтаж пишется от сотрудника (связь с Agent): кто менял цену → ответственный за объект → директор.
  const requester = actorId ?? propertyOwnerAgentId(p)
    ?? (await prisma.agent.findFirst({ where: { role: "DIRECTOR", isActive: true }, select: { id: true }, orderBy: { createdAt: "asc" } }))?.id;
  if (!requester) return { picture: "OLD", remake: "REFUSED", error: "Некому поручить перемонтаж: нет ответственного и директора." };
  const { sendBackToMontajer } = await import("./publishedVideoFix.js");
  const sent = await sendBackToMontajer(propertyId, requester, "PRICE_IN_PICTURE", await priceInPictureComment(propertyId));
  logSystemAudit("PROPERTY_FIELDS_CHANGED", "Property", propertyId, {
    shortId: p.shortId,
    changes: [{ field: "videoHandoffStatus", label: "Ролик", was: `на картинке цена ${sum(picture.amount)} сомони`,
      becomes: sent.ok ? "сам ушёл монтажёру на перемонтаж" : `перемонтаж не ушёл: ${sent.error}` }],
  });
  return sent.ok ? { picture: "OLD", remake: "SENT" } : { picture: "OLD", remake: "REFUSED", error: sent.error };
}
