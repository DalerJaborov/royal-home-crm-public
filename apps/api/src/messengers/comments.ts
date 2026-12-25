import { z } from "zod";
import { cronSkipped } from "../lib/cronTickContext.js";
import { outsideAreaAcceptedText, SERVICE_AREA_WORK_RU } from "../lib/serviceArea.js";
import { prepareCustomerPublicAgentDraft, publicAgentCommentLane, finishPublicAgentDecision } from "../lib/customerPublicAgentTurn.js";
import { expireUnsentPublicAgentPlans } from "../lib/customerPublicAgentFailure.js";
import { inspectPublicCommentPrincipal } from "../lib/publicCommentSourceIssuer.js";
import { withCustomerPublicDeliveryTrace } from "../lib/customerAgentDeliveryTrace.js";
import { readPublicCommentMetaToken } from "../lib/customerPublicCommentStore.js";
import { createCustomerPublicReplyStore, publicCommentWireTarget } from "../lib/customerPublicDelivery.js";
import { PublicReplyHeldError, sendRecordedPublicReply } from "./publicCommentReply.js";
import { prisma } from "../db.js";
import { detectSpam } from "../lib/incomingSpam.js";
import { looksTajik } from "../lib/listingAd.js";
import { executeCustomerPublicModeration, requeueCustomerPublicModeration } from "../lib/customerPublicModeration.js";
import { customerPublicDeleteAfterRefusedHide, decidePublicComment, loadCustomerPublicModerationSwitches,
  type CustomerPublicModerationPlan } from "../lib/customerPublicModerationPolicy.js";
import { finishExhaustedComments, finishStuckPublicReplies, finishUnconfirmedPublicReply } from "../lib/publicCommentStuck.js";
import { detectHate } from "../lib/commentHate.js";
import { describeBuyerMatch, matchBuyersForListing, OWNER_NOTE_PREFIX } from "../lib/ownerBuyerMatch.js";
import { logSystemError } from "../lib/systemError.js";
import { logTimeline } from "../lib/timeline.js";
import { recordInterest } from "../lib/propertyInterest.js";
import { cleanOutgoingReply, isReactionOnly, stripMachineTypography } from "../ai/replyGuards.js";
import { stripPublicBargainPromise } from "../ai/publicBargainGuard.js";
import { safeCauseCode } from "../ai/customerAgentCore.js";
import { findAgentsWithPermission } from "../lib/recipients.js";
import { sendPushToAgents } from "../push.js";
import { callAiText } from "../ai/client.js";
import { screenIncomingText } from "../ai/inboundScreen.js";
import { siteListingUrl } from "../lib/siteListingUrl.js";
import { loadMoneyContext } from "../lib/money.js";
import { guardCommentPrice } from "./commentPriceGuard.js";
import { captionShortId, describeProperty, healInstagramUrl, instagramShortcode, recordClientInterest } from "./sharedMedia.js";
import {
  callGraph,
  describeError,
  fetchWithRetry,
  GRAPH_VERSION,
  instagramApiUrl,
  instagramRequest,
  loadCredentials,
  sendPrivateReply,
} from "./meta.js";
import { isInstagramApiUrl } from "./metaGraph.js";
import { stillLostAfterProbe } from "../lib/instagramAccessProbe.js";
import type { MessengerChannel } from "./turnTypes.js";
import { loadBotCapabilities } from "./botCapabilities.js";
import {
  funnelMayClaimComment,
  hasPendingLeadMagnetDelivery,
  isFunnelKeyword,
  leadMagnetActive,
  tryLeadMagnetComment,
  facebookCommentGuideKeywords,
  funnelReplyLanguage,
  funnelWriteToDmReply,
} from "../lib/leadMagnet.js";
import { loadPeerAiBudget, spendAiTurns } from "../lib/aiDailyBudget.js";
import { resolveIncomingAccount } from "./accounts.js";
import { brandForAccount, brandize, guardBrandLeak } from "../ai/brandName.js";
import { ensureConversationId } from "./conversationStore.js";
import { ensureCustomerEndpoint, type CustomerTransportReference } from "../lib/customerConversationScope.js";
import { propertyIdForStoredComment } from "../lib/propertyVoice/commentProperty.js";
import { appendConversationMessages } from "./appendMessages.js";
import { SALES_FACTS } from "../ai/salesPlaybook.js";
import { MANDATORY_BOT_RULES, propertyGeographyBlock } from "../ai/dushanbeGeography.js";
import { folkGeographyBlock } from "../ai/folkPlaces.js";
import { AGENCY_COMPANY_INFO } from "../ai/agencyVoice.js";
import { extractAllPhones } from "../lib/shared/phoneText.js";
import { commentNeedsPerson, loadBotAnswersItself, loadCommentPhoneConversation, loadCommentPhoneLead } from "../lib/botAnswersItself.js";
import { isCustomerAgentCommentOff } from "../lib/customerAgentChannelOff.js";
import { COMMENT_PHONE_DM, commentPhonePublicReply, commentSelfReply, selfLanguageOf } from "../ai/botSelfAnswerText.js";
import { mentionsDirect, withoutDirectMention } from "../ai/commentDirectMention.js";
import { commentWantsAnswer, publicReplyRepeatsForAuthor } from "../lib/commentReplyRepeat.js";
import { captureCommentPhoneIntoConversation, clientPhonesOf, COMMENT_HISTORY_PREFIX, COMMENT_PHONE_HOLD_MS, commentLeadBlocked,
  createLeadFromCommentPhone } from "./commentPhoneLead.js";
import { releaseCommentPhoneHold } from "../lib/commentPhoneHold.js";
import { onBotOffCommentsStored } from "../lib/commentBotOffHook.js";
import { notifyAgentOfClientMessage } from "../lib/clientMessageAlert.js";
import { isAccountSendBlocked, isMetaSendBlockError, MetaGraphCallError } from "../lib/metaSendBlock.js";
import { isInstagramAccessLostError, lostInstagramAccount, noteInstagramKeyRefused, noteInstagramWorkHeld } from "../lib/instagramAccountAccess.js";
import { instagramReadRequest, sendErrorKind } from "../lib/metaEternalTokens.js";
import { createLeadFromChannel } from "../services/leads/intake.js";
import { findPhoneOwners } from "../lib/clientPhones.js";
import { commentDecisionProviderSchema, type ClientSource, type CommentDecision } from "@royal-home/shared";
import { commentDecisionCapabilities, validateCommentDecision } from "../ai/commentDecision.js";
import { commentReplyPaceMs } from "./humanPacing.js";
import {
  graphModerationOutcome, requireModerationAccepted, moderationErrorOutcome,
  moderationFailureNote, moderationAcceptedNote, type ModerationOutcome, type ModerationProvider,
} from "./commentModerationOutcome.js";
import { mapWithConcurrency } from "../lib/concurrency.js";
import { customerAgentChannelMode } from "../lib/customerAgentChannelSwitch.js";
import { decideYoutubeCommentWithCore, shadowYoutubeComment } from "./youtubeCoreComment.js";
import { commentApi, instagramCommentWrite, isCommentGone, postCommentReply, postCommentReplyResponse, setCommentHidden } from "./commentGraphActions.js";
export { isCommentGone, postCommentReply, postCommentReplyResponse, setCommentHidden };
import { ingestInstagramComments, ingestManagedMetaPublicComments, isCommentsBotEnabled, parseIncomingComments } from "./commentIngest.js";
export { ingestInstagramComments, ingestManagedMetaPublicComments, parseIncomingComments };
import {
  deleteYouTubeComment,
  isYouTubeTransientError,
  fetchYouTubeVideoInfo,
  holdYouTubeCommentForReview,
} from "./youtubeComments.js";

/**
 * Комментарии под публикациями Instagram: ответ, личное сообщение, модерация.
 *
 * Комментарии приходят тем же вебхуком, что и переписка (entry[].changes[] с
 * field "comments"), но живут по другим правилам, и поэтому вынесены сюда, а не
 * дописаны в общий разбор:
 *
 *  - их читают посторонние, поэтому промах виден всему городу, а спам и
 *    оскорбления надо убирать с глаз, а не отвечать на них;
 *  - мгновенный ответ под постом — главный признак робота, поэтому отвечаем
 *    через 1-2 минуты; значит нужна очередь, а не обработка прямо в вебхуке;
 *  - Meta доставляет одно и то же событие повторно, а второй ответ на тот же
 *    комментарий виден всем, поэтому идемпотентность здесь обязана держаться на
 *    ограничении базы (уникальный commentId), а не на аккуратности кода.
 *
 * Весь путь комментария: вебхук кладёт запись в очередь (`ingestInstagramComments`),
 * крон раз в минуту разбирает подошедшие (`processDueComments`).
 */

/**
 * ЧЕЛОВЕЧЕСКАЯ ПАУЗА ПЕРЕД ПУБЛИЧНЫМ ОТВЕТОМ — СРОКОМ В СТРОКЕ, А НЕ СНОМ В ТИКЕ (16.12.2026).
 *
 * Бот говорит под постом не мгновенно, а через 1-2 минуты (commentReplyPaceMs, messengers/humanPacing.ts) — обычный ответ,
 * реакция-смайлик, ответ собственнику и ответ на номер в комментарии. hide/delete/ignore ничего не публикуют и не ждут.
 * Воронка лид-магнита (tryLeadMagnetComment, lm_author_nudged) — намеренное исключение (владелец 16.08.2026).
 *
 * До 16.12 пауза была `await sleep(60-120 с)` ВНУТРИ тика крона, а тик держит общий замок (cron.ts, isCommentsRunning):
 * пока один ответ «ждал», новые комментарии стояли за замком до двенадцати минут, и у комментариев ядра истекал срок
 * хода (120 с от получения) — их закрывал `expired` ещё до первой попытки (прод: 21 из 42 FAILED за 30 дней).
 * Теперь готовый текст и итог ложатся в строку (status PENDING, replyText, note `paced_reply:{…}`, replyDueAt = срок),
 * тик идёт дальше, а через 1-2 минуты следующий тик только публикует (publishPacedReply). Захват строки тот же (CAS),
 * попытка на ожидание не тратится. Следующий комментарий того же автора ждёт, пока этот ответ не опубликован
 * (pacedReplyDueForAuthor / holdBehindPacedReply): ограничитель круга и проверка повтора видят его, как раньше видели после сна.
 */
const PACED_NOTE_PREFIX = "paced_reply:";
const pacedPlanSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reply"), status: z.enum(["REPLIED", "ESCALATED"]), note: z.string().max(400).nullable() }).strict(),
  z.object({ kind: z.literal("phone"), dmSent: z.boolean(), dmNote: z.string().max(120).nullable(), clientId: z.string().max(64).nullable(),
    commentBlocked: z.boolean() }).strict(),
]);
type PacedPlan = z.infer<typeof pacedPlanSchema>;

function readPacedPlan(row: { note?: string | null; replyText?: string | null }): PacedPlan | null {
  if (!row.note?.startsWith(PACED_NOTE_PREFIX) || !row.replyText) return null;
  try {
    const parsed = pacedPlanSchema.safeParse(JSON.parse(row.note.slice(PACED_NOTE_PREFIX.length)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Отложить публикацию: true — текст и итог записаны в строку, ответ уйдёт сроком; false — пауза нулевая (тесты), публикуй
 * сразу. `facts` — то, что уже случилось (личное ушло, объект найден, комментарий скрыт): пишется сейчас, а не после ответа.
 */
async function schedulePacedReply(row: QueuedComment, text: string, plan: PacedPlan, facts: Record<string, unknown> = {}): Promise<boolean> {
  const paceMs = commentReplyPaceMs();
  if (paceMs <= 0) return false;
  await finish(row.id, { ...facts, status: "PENDING", replyText: text, replyCommentId: null, repliedAt: null,
    note: `${PACED_NOTE_PREFIX}${JSON.stringify(plan)}`, replyDueAt: new Date(Date.now() + paceMs),
    // Ожидание — не попытка: захват уже прибавил одну, возвращаем, чтобы на сбой публикации остались все повторы.
    attempts: row.attempts });
  return true;
}

/** Дольше этого отложенный ответ (сбой публикации ждёт повтора с растущей паузой) соседей того же автора не держит. */
const PACED_AUTHOR_HOLD_MS = 30 * 60 * 1000;

/**
 * У автора уже ждёт опубликования ответ бота — его следующий комментарий подождёт (как при прежнем сне по очереди).
 * Возвращает самый поздний срок такого ответа или null.
 */
async function pacedReplyDueForAuthor(row: QueuedComment): Promise<Date | null> {
  const waiting = await prisma.instagramComment.aggregate({
    where: { id: { not: row.id }, channel: row.channel, authorId: row.authorId, status: { in: ["PENDING", "WORKING"] },
      note: { startsWith: PACED_NOTE_PREFIX }, updatedAt: { gte: new Date(Date.now() - PACED_AUTHOR_HOLD_MS) } },
    _max: { replyDueAt: true },
  });
  return waiting._max.replyDueAt;
}

/**
 * Отложить комментарий автора, чей ответ ещё ждёт публикации: срок — сразу после того ответа (ревью #614). Просто
 * пропустить строку нельзя: она оставалась PENDING со старым сроком, выборка (orderBy replyDueAt, take BATCH_LIMIT)
 * снова брала её первой, и шестнадцать таких строк одного болтливого автора занимали ВЕСЬ проход — ни сам отложенный
 * ответ (его срок позже), ни чужие комментарии, ни комментарии ядра (срок хода 120 с) в выборку не попадали.
 * Без захвата и без траты попытки; условие то же, что у захвата (строку мог взять соседний тик).
 */
async function holdBehindPacedReply(row: QueuedComment, pacedDue: Date): Promise<void> {
  await prisma.instagramComment.updateMany({
    where: { id: row.id, status: row.status, updatedAt: row.updatedAt },
    data: { replyDueAt: new Date(Math.max(pacedDue.getTime(), Date.now()) + PACED_HOLD_STEP_MS) },
  });
}
const PACED_HOLD_STEP_MS = 5_000;

/** Конечный итог без публикации: отложенный, но не ушедший текст не должен остаться в строке как «ответ бота». */
function unpublishedPacedReply(row: QueuedComment): { replyText?: null } {
  return row.note?.startsWith(PACED_NOTE_PREFIX) ? { replyText: null } : {};
}

/** Срок паузы настал: только публикация уже решённого текста и запись итога, без нового хода модели. */
async function publishPacedReply(row: QueuedComment, plan: PacedPlan): Promise<keyof CommentRunStats> {
  const text = row.replyText!;
  // Ветку перевели на ядро, пока ответ ждал: старый движок под постом уже не говорит (решение владельца 31.10).
  if ((await publicAgentCommentLane(row.id).catch(() => "legacy" as const)) === "moved") {
    await finish(row.id, { status: "SKIPPED", note: "legacy_lane_moved", replyText: null });
    return "skipped";
  }
  const account = row.channel === "YOUTUBE"
    ? { id: null as string | null, token: undefined as string | undefined }
    : await resolveIncomingAccount(row.channel, row.accountExternalId ?? undefined);
  if (plan.kind === "phone") {
    return commentPhonePublicTail(row, { replyText: text, dmSent: plan.dmSent, dmNote: plan.dmNote, clientId: plan.clientId,
      commentBlocked: plan.commentBlocked, token: account.token });
  }
  const replyCommentId = await postCommentReply(row, text, account.token);
  await finish(row.id, { status: plan.status, note: plan.note, replyText: text, replyCommentId, repliedAt: new Date() });
  return plan.status === "ESCALATED" ? "escalated" : "replied";
}

/**
 * Сколько комментариев разбираем одновременно за один тик крона (заведено
 * 05.09.2026 вместе с переносом паузы на публикацию). Публичный ответ теперь ждёт
 * humanReplyDelay ПЕРЕД отправкой, и при последовательном разборе спам-комментарий,
 * вставший в очередь следом за обычным ответом, ждал бы эту чужую паузу впустую —
 * ровно то, чего просил избежать владелец. Предел, а не Promise.all без границы:
 * тик может разбирать вирусный всплеск (см. BATCH_LIMIT), и залп сразу по всем в
 * Graph API и к ИИ — источник собственных отказов по лимитам поставщиков.
 */
const COMMENT_CONCURRENCY = 8;

/** Личное сообщение по комментарию Meta разрешает только 7 суток — дальше запрос
 *  отвергается, и пытаться незачем. */
const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Одному человеку под одной публикацией отвечаем не больше пяти раз в сутки.
 *  Комментатор, которому бот отвечает бесконечно, — это и есть зацикливание,
 *  видимое всей ленте. Дальше разговор переносит живой человек.
 *  Было 2 — поднято до 5 по решению владельца 17.09.2026: человек с тремя-четырьмя
 *  вопросами подряд оставался без ответа, а в YouTube переписки в личке нет вовсе,
 *  разговор идёт только под роликом. */
const MAX_REPLIES_PER_AUTHOR_PER_MEDIA = 5;

/** С какого числа комментариев за 2 часа под НЕПРИВЯЗАННЫМ постом бьём тревогу
 *  (см. комментарий у места использования). Ниже — шум от органичных постов,
 *  под рекламой всплеск заметно больше и быстрее. */
const UNBOUND_AD_ALERT_THRESHOLD = 4;

/**
 * Ответ на комментарий из одних смайликов: благодарность и одно сердечко.
 *
 * Ровно два знака, а не гирлянда: стена эмодзи под собственным постом читается как
 * накрутка. Цвет сердечка разный у разных комментариев — владелец просил, чтобы
 * ответы не выглядели под постом одинаковой копией.
 *
 * Цвет выбирается ИЗ ИДЕНТИФИКАТОРА комментария, а не случайно: то же решение, что
 * у разброса напоминаний (lib/botFollowUps.ts). Случайность здесь означала бы, что
 * поведение не воспроизводится в тестах и меняется при повторной обработке той же
 * записи после сбоя.
 */
const HEARTS = ["❤️", "🧡", "💛", "💚", "💙", "💜", "🤍", "🩷"];

/** Смайлики, которые значат не восторг, а грубость: на них отвечает не автомат,
 *  а модель — она умеет скрыть такой комментарий от подписчиков. */
/**
 * ПЕРЕЧИСЛЕНИЕМ, А НЕ КВАДРАТНЫМИ СКОБКАМИ (найдено тестом 22.08.2026).
 *
 * `☠️` состоит из ДВУХ символов: знака и модификатора начертания U+FE0F. В
 * квадратных скобках модификатор становился отдельным членом списка — а он стоит
 * в конце почти каждого цветного смайлика. Значит «грубым» считался, например,
 * комментарий «Раҳмат ❤️», и такого человека воронка молча пропускала как
 * враждебного. Перечисление через `|` сравнивает последовательности целиком.
 */
export const RUDE_EMOJI = /🖕|💩|🤮|🤢|🤡|👿|😡|🤬|💀|☠️|🙄/u;

/**
 * Приглашение приехать на показ — вычёркивается из ПУБЛИЧНОГО ответа.
 *
 * Правило стоит и в промте, но промт здесь просьба: ровно это правило («ответь
 * смайликом на смайлик») модель проигнорировала 37 раз подряд, и полагаться на неё
 * второй раз нельзя. Под постом ответ обязан отвечать на вопрос и заканчиваться:
 * зазывание читают посторонние, и выглядит оно рекламой, а не ответом.
 *
 * Режем ПРЕДЛОЖЕНИЕ ЦЕЛИКОМ, а не слово: обрубок «Нархаш 123 000$. Кай бароятон» был
 * бы хуже самого приглашения. Границы предложения — точка, вопросительный и
 * восклицательный знак; если приглашение оказалось единственной фразой, остаётся
 * пустая строка, и вызывающий обязан такой ответ не публиковать.
 *
 * Личных сообщений НЕ касается: там приглашение уместно, когда человек сам заговорил
 * о просмотре, и решает это модель по смыслу разговора.
 */
// ВНИМАНИЕ: `\w` в JavaScript — это [A-Za-z0-9_], кириллицу он НЕ включает, и
// /приход\w*/ не находит «приходите» вовсе. В этом репозитории так молча умирали
// уже три правила (стоп-слова напоминаний, определение непонимания, и это).
// Поэтому хвост слова — `\S*`, а не `\w*`.
const INVITE_PATTERNS = [
  /омада\s+бин/i,
  /биёед\s+бин/i,
  /тамошо\s+кар/i,
  /приход\S*\s+(по)?смотр/i,
  /приезж\S*\s+(по)?смотр/i,
  /приглаша\S*\s+(на\s+)?(показ|просмотр)/i,
  /(когда|кай)\s+\S*\s*(удобно|қулай)\S*\s+(приехать|омад)/i,
];

export function stripShowingInvite(text: string): string {
  // Границей считается и перевод строки, а не только точка. Модель регулярно
  // разделяет фразы переносом («Нархаш 320 000\nОмада бинед»), и при разбиении
  // только по точке весь ответ оказывался ОДНИМ предложением — совпадение с
  // приглашением выбрасывало его целиком, комментарий оставался без ответа. Ровно
  // то, против чего эта правка и вводилась.
  const sentences = text.split(/(?<=[.!?])[ \t]+|\n+/);
  const kept = sentences.filter((s) => s.trim() && !INVITE_PATTERNS.some((p) => p.test(s)));
  return kept.join(" ").replace(/[ \t]{2,}/g, " ").trim();
}

export function emojiThanksReply(commentId: string): string {
  let hash = 0;
  for (const ch of commentId) hash = (hash * 31 + ch.charCodeAt(0)) % 100_000;
  return `🙏${HEARTS[hash % HEARTS.length]}`;
}

/**
 * ОДИН смайлик того же семейства — для настоящей реакции (WhatsApp/Telegram),
 * а не текстового сообщения. Реакция принимает ровно один эмодзи, «🙏❤️» из
 * emojiThanksReply туда не годится.
 */
export function reactionHeart(id: string): string {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) % 100_000;
  return HEARTS[hash % HEARTS.length];
}

/** Предел выборки крона: очередь может распухнуть после вирусного поста, но один
 *  проход обязан заканчиваться за разумное время.
 *  Снижено 30 → 16 (22.09.2026): каждый комментарий с публичным ответом ждёт
 *  humanReplyDelay (60-120с) ПЕРЕД публикацией внутри самого тика (мгновенный
 *  ответ выдаёт робота), а обрабатываются они волнами по COMMENT_CONCURRENCY=8 —
 *  при 30 в очереди тик почти гарантированно не укладывался даже в увеличенный
 *  таймаут крона (см. cron.ts, timeoutMs у "instagram-comments"). 16 держит
 *  волн не больше двух; остаток очереди не теряется — следующий тик (через
 *  минуту) подхватит его по replyDueAt. */
const BATCH_LIMIT = 16;

/** Сколько раз пробуем обработать комментарий, прежде чем позвать человека. */
const MAX_ATTEMPTS = 3;
/** Потолок попыток при НЕДОСТУПНОМ ИИ — терпеливее обычного: с растущей паузой
 *  (5м → 4ч) двенадцать попыток покрывают больше суток. Владелец 16.08.2026:
 *  «вопросы не должны исчезать — бот пусть позже, но ответит». */
const AI_DOWN_MAX_ATTEMPTS = 12;
const RETRY_DELAY_MS = 5 * 60 * 1000;

/** Запись, застрявшая в WORKING (процесс упал посреди обработки), должна вернуться
 *  в очередь, а не пропасть навсегда. */
const STUCK_AFTER_MS = 10 * 60 * 1000;
/** Ответ под пост застрял в выдаче: столько ждём, пока ядро само не разберётся, потом закрываем для человека. */
const STUCK_REPLY_FINAL_MS = 30 * 60 * 1000;

// MAX_TEXT (обрезка текста при записи) переехал в commentsQueue.ts вместе с
// enqueueComments — второго места, где строится строка очереди, больше нет.

// ─── Разбор вебхука ─────────────────────────────────────────────────────────

// IncomingComment живёт в commentsQueue.ts (импортирован выше) — общая форма строки
// очереди, читаемая и YouTube-поллером, и этим файлом.


// ─── Что мы знаем о публикации ──────────────────────────────────────────────

export interface MediaContext {
  permalink?: string;
  caption?: string;
  property?: {
    id: string;
    shortId: number;
    /** Хозяин объекта; в тестовых и YouTube-контекстах может не прийти. */
    intakeAgentId?: string | null;
    assignedAgentId?: string | null;
    createdById?: string | null;
    rooms: number | null;
    type: string;
    areaSqm: unknown;
    price: unknown;
    currency: string;
    status: string;
    /** Новостройка/вторичка/котлован — владелец 17.09.2026: «как это мы не знаем,
     *  новостройка или нет?». Единственное поле в базе, отвечающее на этот вопрос
     *  (condition — про состояние ремонта, а не возраст дома). Может быть не
     *  заполнено на старых карточках — тогда просто не упоминаем его в ответе. */
    marketType: string | null;
    // Закрытый объект (offSite) может остаться без района вовсе — маловероятно
    // для объекта со ссылкой на Reels (видео он не проходит), но тип честный.
    district: { name: string } | null;
    /** Нужны, чтобы собрать ссылку на объект тем же способом, что и в переписке
     *  (lib/siteListingUrl.ts). Свой формат адреса здесь заводить нельзя: две
     *  разные ссылки на один объект — это две разные страницы для клиента. */
    publishedOnSite: boolean;
    siteListingId: number | null;
  };
  /**
   * ПОДБОРКА ОБЪЕКТОВ (28.09.2026, agent-brief.md reposts-digests) — публикация
   * найдена в SocialDigestPost, а не привязана к ОДНОМУ объекту (`property`
   * выше). Решение по умолчанию (задание §6, «если трудоёмко — минимум»):
   * список номеров без полных карточек — знакомить бота с ценой/районом
   * каждого из пяти объектов ради одного комментария под подборкой избыточно;
   * бот называет номера и зовёт в директ, а не отвечает по существу за пятерых
   * сразу. `property` и `digest` взаимоисключающие: пост либо про один объект,
   * либо про подборку.
   */
  digest?: { propertyShortIds: number[] };
}

// Тот же select для обоих способов найти объект — карточка нужна промту
// одинаковая, различается только то, ЧЕМ публикацию узнают.
const propertySelect = {
  id: true,
  shortId: true,
  rooms: true,
  type: true,
  areaSqm: true,
  price: true,
  currency: true,
  status: true,
  marketType: true,
  district: { select: { name: true } },
  publishedOnSite: true,
  siteListingId: true,
  // Хозяин объекта — чтобы интерес из комментария вёл заявку к нему (recordClientInterest).
  intakeAgentId: true,
  assignedAgentId: true,
  createdById: true,
} as const;

/** Публикации меняются редко, а комментарии под одной идут пачками — без кэша
 *  каждый комментарий стоил бы отдельного запроса в Graph API. */
const mediaCache = new Map<string, { value: MediaContext; at: number }>();
const MEDIA_CACHE_MS = 30 * 60 * 1000;
const MEDIA_CACHE_MAX = 200;

/**
 * @param tokenOverride маркер аккаунта, под чьей публикацией комментарий
 *   (resolveIncomingAccount в handleComment). БЕЗ НЕГО — живая прод-ошибка
 *   22.08.2026: «Публикация Instagram 18102088739523645 не получена: Graph API
 *   HTTP 400: Object with ID … does not exist». Ровно тот же баг, что 17.08.2026
 *   был у эндпоинта сообщений («The requested user cannot be found», см.
 *   MessengerAccount.messagingId): при нескольких подключённых аккаунтах чужой
 *   маркер не видит чужую публикацию. Побочный эффект дороже самой ошибки —
 *   context.property не находится, и бот отвечает под постом общими словами
 *   вместо цены и района из карточки.
 *
 *   Кэш по-прежнему по одному mediaId: публикация принадлежит ОДНОМУ аккаунту, и
 *   загруженное значение верно независимо от того, чьим маркером её достали.
 *   Неудача не кэшируется вовсе (см. ниже), так что промах чужим маркером не
 *   отравляет полчаса ленты.
 */
/** Номера объектов подборки для промта — отсортированы, чтобы «№12, №4, №7»
 *  не звучало как случайный порядок SocialDigestPost.propertyIds. */
async function digestPropertyShortIds(propertyIds: string[]): Promise<{ propertyShortIds: number[] }> {
  const rows = await prisma.property.findMany({
    where: { id: { in: propertyIds }, deletedAt: null },
    select: { shortId: true },
  });
  return { propertyShortIds: rows.map((r) => r.shortId).sort((a, b) => a - b) };
}

async function loadMediaContext(
  mediaId: string,
  channel: MessengerChannel,
  tokenOverride?: string
): Promise<MediaContext> {
  if (!mediaId) return {};
  // Ключ кэша с каналом: идентификатор публикации Facebook (`{page-id}_{post-id}`)
  // и идентификатор публикации Instagram живут в разных пространствах имён, и
  // общий ключ однажды свёл бы их вместе.
  const cacheKey = `${channel}:${mediaId}`;
  const cached = mediaCache.get(cacheKey);
  if (cached && Date.now() - cached.at < MEDIA_CACHE_MS) {
    if (!cached.value.property) return cached.value;
    // Кэш нужен ради запроса в Graph API (permalink, подпись), а не ради карточки:
    // цена и статус объекта меняются, и бот обязан назвать их ПУБЛИЧНО свежими, а не
    // получасовой давности (CHANNEL-NEW-35). Один запрос по id; объект ушёл в Корзину —
    // карточку из контекста убираем, как будто публикация объекту не принадлежит.
    const property = await prisma.property.findFirst({
      where: { id: cached.value.property.id, deletedAt: null },
      select: propertySelect,
    });
    const { property: _stale, ...rest } = cached.value;
    return property ? { ...rest, property } : rest;
  }

  const media = await fetchMedia(mediaId, channel, tokenOverride);
  const context: MediaContext = { permalink: media?.permalink, caption: media?.caption };

  if (channel === "YOUTUBE") {
    // YouTube не даёт короткого кода в адресе видео — объект ищем по прямой
    // привязке videoId → Property.publishedPostIds.YOUTUBE (см.
    // lib/publishedListingSync.ts), а не по разбору ссылки.
    const property = await prisma.property.findFirst({
      where: { publishedPostIds: { path: ["YOUTUBE"], equals: mediaId }, deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: propertySelect,
    });
    if (property) context.property = property;
  } else if (channel === "FACEBOOK") {
    /**
     * FACEBOOK ИСКАЛ ОБЪЕКТ КОРОТКИМ КОДОМ INSTAGRAM — ТО ЕСТЬ НЕ ИСКАЛ ВОВСЕ
     * (найдено 18.09.2026 по жалобе владельца «комментарий под видео на Facebook
     * без ответа»).
     *
     * Ветка ниже разбирает `permalink` регуляркой instagramShortcode, а она
     * совпадает ТОЛЬКО с instagram.com/(reel|reels|p|tv)/… . У страницы Facebook
     * адрес другой (`permalink_url`, facebook.com/…/videos/…), код не находился
     * никогда, и каждый комментарий на странице уходил в промт с
     * UNKNOWN_PROPERTY_RULES: «цену, площадь и адрес НЕ называй, позови в директ».
     * Под роликом, опубликованным из CRM, бот отвечал общей фразой вместо цены и
     * района — а на вопрос «Нарх?» такой ответ модель законно закрывает как
     * `ignore`, то есть молчанием.
     *
     * Ищем прямой привязкой, как у YouTube: publishAlbum пишет id видео страницы
     * в Property.publishedPostIds.FACEBOOK (см. lib/videoHandoff.ts и
     * lib/socialPublish.ts::publishFacebookVideo). Сверяем ТРИ вида одного и того
     * же идентификатора, потому что webhook и Graph называют его по-разному:
     *  - сам mediaId (`post_id` из вебхука, обычно `{page-id}_{post-id}`);
     *  - его вторую половину: POST /{page-id}/videos отдаёт БЕЗ префикса страницы;
     *  - число из адреса публикации (`/videos/123`, `/posts/123`) — им же id
     *    оказывается у роликов, где `post_id` и id видео не совпадают.
     * Все три — сравнение на равенство по одному JSON-пути, то есть один запрос.
     */
    const candidates = new Set<string>([mediaId]);
    const suffix = mediaId.includes("_") ? mediaId.slice(mediaId.lastIndexOf("_") + 1) : null;
    if (suffix) candidates.add(suffix);
    const fromPermalink = media?.permalink?.match(/\/(?:videos|posts|reel|photos)\/(?:[^/]*\/)?(\d{5,})/);
    if (fromPermalink) candidates.add(fromPermalink[1]);

    const property = await prisma.property.findFirst({
      where: {
        deletedAt: null,
        OR: [...candidates].map((id) => ({ publishedPostIds: { path: ["FACEBOOK"], equals: id } })),
      },
      // Тот же порядок и та же причина, что у Instagram ниже: один и тот же ролик
      // мог быть привязан к двум карточкам, и публично звучала бы цена случайной.
      orderBy: { createdAt: "desc" },
      select: propertySelect,
    });
    if (property) context.property = property;
    // Фото-пост Facebook (28.09.2026, agent-brief.md) — тот же приём, что у
    // Instagram ниже: mediaId/secondaryId фото-поста, а не publishedPostIds
    // видео-конвейера. Своей подписи в карточку не пишет, ничего не чинит.
    if (!context.property) {
      const byPhotoPost = await prisma.propertyPhotoPost.findFirst({
        where: {
          channel: "FACEBOOK",
          status: "PUBLISHED",
          OR: [...candidates].flatMap((id) => [{ mediaId: id }, { secondaryId: id }]),
        },
        orderBy: { createdAt: "desc" },
        select: { propertyId: true },
      });
      if (byPhotoPost) {
        const found = await prisma.property.findFirst({
          where: { id: byPhotoPost.propertyId, deletedAt: null },
          select: propertySelect,
        });
        if (found) context.property = found;
      }
    }
    // Подборка Facebook (28.09.2026, agent-brief.md reposts-digests) — тем же
    // приёмом, что фото-пост чуть выше: mediaId публикации ищем среди трёх
    // строк-каналов SocialDigestPost (одна публикация — три строки, по одной
    // на канал, см. её докстринг в prisma/schema.prisma).
    if (!context.property) {
      const digestPost = await prisma.socialDigestPost.findFirst({
        where: {
          channel: "FACEBOOK",
          status: "PUBLISHED",
          OR: [...candidates].flatMap((id) => [{ mediaId: id }, { secondaryId: id }]),
        },
        orderBy: { createdAt: "desc" },
        select: { propertyIds: true },
      });
      if (digestPost) context.digest = await digestPropertyShortIds(digestPost.propertyIds);
    }
  } else {
    // Объект ищем ровно тем же способом, что и для пересланного поста в личке
    // (см. sharedMedia.ts): по короткому коду публикации, а не по строке адреса —
    // у одной публикации адреса отличаются доменом и хвостом ?igsh=…
    const code = instagramShortcode(media?.permalink);
    if (code) {
      const property = await prisma.property.findFirst({
        where: { instagramUrl: { contains: code }, deletedAt: null },
        // Порядок задан явно: одну и ту же ссылку на рилс агенты вставляют в две
        // карточки (обычная ошибка ввода), и без orderBy база вольна вернуть любую.
        // Промт обязывает назвать цену и район ПУБЛИЧНО — то есть под постом звучала
        // бы цена другой квартиры, каждый раз своя. Свежая карточка вернее старой.
        orderBy: { createdAt: "desc" },
        select: propertySelect,
      });
      if (property) context.property = property;
    }
    /**
     * ПОЛЕ «ССЫЛКА НА INSTAGRAM» ПУСТОЕ — ИЩЕМ ЕЩЁ ДВУМЯ ПУТЯМИ (25.09.2026).
     *
     * Живой случай владельца: под обычным роликом объекта набралось четыре
     * комментария, и сервер прислал тревогу «похоже на новую рекламу, привяжите к
     * кампании». Ролик был наш, но искался только по полю ссылки — а его у карточки
     * могло не быть. Тот же объект не находился и для ответа бота: вместо цены и
     * района — «напишите в директ».
     *  - прямая привязка: id публикации, который сохраняет автопубликация в
     *    Property.publishedPostIds.INSTAGRAM (как у YouTube и Facebook выше);
     *  - номер «Объект №N» в подписи: публикация прочитана НАШИМ маркером, то есть
     *    подпись наша, а не текст клиента — тот же довод и то же самоисцеление
     *    ссылки, что у пересланного поста в личке (sharedMedia.ts).
     */
    if (!context.property) {
      const byId = await prisma.property.findFirst({
        where: { publishedPostIds: { path: ["INSTAGRAM"], equals: mediaId }, deletedAt: null },
        orderBy: { createdAt: "desc" },
        select: propertySelect,
      });
      if (byId) context.property = byId;
    }
    /**
     * ФОТО-ПОСТ (28.09.2026, agent-brief.md) — объект без ролика, опубликованный
     * каруселью/одиночным фото. ПЕРЕД поиском по «№N» в подписи (ниже): фото-пост
     * своей подписи не пишет обратно в карточку, поиск по номеру в подписи ищет
     * ЕГО ЖЕ текст (photoPostCaption собирает подпись тем же withPostFooter/
     * shortId, что и ролик) — то есть нашёл бы этот же объект вторым, более
     * дорогим путём. БЕЗ healInstagramUrl: фото-пост — не Reels, чинить
     * Property.instagramUrl по нему нельзя (см. докстринг lib/photoPosts.ts —
     * это же самое поле снимает блокер продажи «нет ссылки на Reels»).
     */
    if (!context.property) {
      const byPhotoPostId = await prisma.propertyPhotoPost.findFirst({
        where: { channel: "INSTAGRAM", mediaId, status: "PUBLISHED" },
        orderBy: { createdAt: "desc" },
        select: { propertyId: true },
      });
      const photoPostCode = !byPhotoPostId && media?.permalink ? instagramShortcode(media.permalink) : null;
      const byPhotoPostPermalink = photoPostCode
        ? await prisma.propertyPhotoPost.findFirst({
            where: { channel: "INSTAGRAM", permalink: { contains: photoPostCode }, status: "PUBLISHED" },
            orderBy: { createdAt: "desc" },
            select: { propertyId: true },
          })
        : null;
      const propertyId = byPhotoPostId?.propertyId ?? byPhotoPostPermalink?.propertyId;
      if (propertyId) {
        const property = await prisma.property.findFirst({ where: { id: propertyId, deletedAt: null }, select: propertySelect });
        if (property) context.property = property;
      }
    }
    /**
     * ПОДБОРКА (28.09.2026, agent-brief.md reposts-digests) — тот же
     * двухшаговый приём, что у фото-поста чуть выше (сначала прямой mediaId,
     * затем короткий код по permalink). ПЕРЕД поиском по «№N» в подписи ниже:
     * подпись подборки не содержит формат withPostFooter одного объекта
     * (список из нескольких «№…» строк), поиск по единственному shortId там
     * всё равно не нашёл бы её корректно.
     */
    if (!context.property) {
      const byDigestId = await prisma.socialDigestPost.findFirst({
        where: { channel: "INSTAGRAM", mediaId, status: "PUBLISHED" },
        orderBy: { createdAt: "desc" },
        select: { propertyIds: true },
      });
      const digestCode = !byDigestId && media?.permalink ? instagramShortcode(media.permalink) : null;
      const byDigestPermalink = digestCode
        ? await prisma.socialDigestPost.findFirst({
            where: { channel: "INSTAGRAM", permalink: { contains: digestCode }, status: "PUBLISHED" },
            orderBy: { createdAt: "desc" },
            select: { propertyIds: true },
          })
        : null;
      const propertyIds = byDigestId?.propertyIds ?? byDigestPermalink?.propertyIds;
      if (propertyIds) context.digest = await digestPropertyShortIds(propertyIds);
    }
    if (!context.property && !context.digest && media?.permalink) {
      const shortId = captionShortId(media.caption);
      if (shortId != null) {
        const byCaption = await prisma.property.findFirst({
          where: { shortId, deletedAt: null },
          select: { ...propertySelect, instagramUrl: true },
        });
        if (byCaption) {
          const { instagramUrl, ...property } = byCaption;
          context.property = property;
          // Ссылку чиним, только если поле пустое или не Instagram: второй ролик
          // того же объекта не должен затирать уже верную ссылку на первый.
          if (!instagramShortcode(instagramUrl)) await healInstagramUrl(property.id, instagramUrl, media.permalink);
        }
      }
    }
  }

  // НЕУДАЧУ НЕ КЭШИРУЕМ (16.08.2026). `fetchMedia` возвращает null при любом отказе
  // Graph API, и раньше пустой контекст всё равно ложился в кэш на полчаса. Один
  // таймаут в минуту запуска рекламы — и ВСЯ волна комментариев следующие 30 минут
  // отвечала «напишите в директ» вместо цены, хотя объект в базе есть. Отказ обязан
  // стоить один комментарий, а не полчаса ленты.
  if (!media) return context;

  if (mediaCache.size >= MEDIA_CACHE_MAX) {
    const oldest = mediaCache.keys().next().value;
    if (oldest) mediaCache.delete(oldest);
  }
  mediaCache.set(cacheKey, { value: context, at: Date.now() });
  return context;
}

/**
 * Составной идентификатор публикации Facebook: `{page-id}_{post-id}`.
 *
 * Щиток, а не лечение прод-случая: разбор 22.08.2026 показал, что падавший в проде
 * идентификатор (18102088739523645, error_subcode 33) был обычным инстаграмным, и
 * виноват был ЧУЖОЙ маркер. Но составной идентификатор в канале Instagram означает
 * перепутанный канал, а ошибка Graph на него («Object with ID … does not exist»)
 * читается как пропавшая публикация и уводит разбор в другую сторону. Дешевле
 * назвать это своим именем сразу.
 */
function isFacebookCompositeId(mediaId: string): boolean {
  return /^\d+_\d+$/.test(mediaId);
}

/**
 * Адрес и подпись публикации. Отказ не должен лишать комментатора ответа —
 * без карточки объекта бот ответит общими словами, и это лучше молчания.
 *
 * КАНАЛ РЕШАЕТ И ДОМ, И НАЗВАНИЯ ПОЛЕЙ (22.08.2026). Раньше сюда всегда шёл
 * эндпоинт Instagram — и для комментариев СТРАНИЦЫ Facebook тоже, хотя у неё и дом
 * другой (graph.facebook.com, маркер страницы), и поля называются иначе:
 * `permalink_url` вместо `permalink`, `message` вместо `caption`. Комментарии
 * Facebook в этой таблице живут с 16.08.2026 (см. поле channel), и получить по ним
 * публикацию было нельзя в принципе.
 *
 * @param tokenOverride маркер аккаунта, под чьей публикацией комментарий; маркер из
 *   Настроек остаётся запасным вариантом для установок с одним аккаунтом.
 */
async function fetchMedia(
  mediaId: string,
  channel: MessengerChannel,
  tokenOverride?: string
): Promise<{ permalink?: string; caption?: string } | null> {
  // YouTube ходит своим Bearer-токеном через Data API v3, а не через Graph —
  // весь запрос и разбор ошибок живут в youtubeComments.ts.
  if (channel === "YOUTUBE") return fetchYouTubeVideoInfo(mediaId);

  const credentials = await loadCredentials();
  const facebook = channel === "FACEBOOK";
  const token = tokenOverride || (facebook ? credentials.pageToken : credentials.igToken);
  if (!token) return null;

  /**
   * Составной идентификатор в канале Instagram — это перепутанный канал, а не
   * пропавшая публикация. Ходить с ним в Graph бессмысленно: ответ известен
   * заранее (HTTP 400), а в журнале он читается как «пост удалили».
   */
  if (!facebook && isFacebookCompositeId(mediaId)) {
    void logSystemError(
      "meta",
      `Публикация ${mediaId} выглядит как публикация СТРАНИЦЫ Facebook ({page-id}_{post-id}), ` +
        `а комментарий помечен каналом Instagram. В Graph за ней не идём: адрес и маркер разные. ` +
        `Если комментарий действительно из Facebook — проверьте поле channel у записи (messengers/comments.ts).`
    );
    return null;
  }

  const path = facebook
    ? `/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}?fields=permalink_url,message`
    : `/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}?fields=permalink,caption`;
  // Доступ к аккаунту Instagram потерян (lib/instagramAccountAccess.ts): в Meta не ходим и строку не пишем — отметка уже
  // дала запись и тревогу (прод 24.11: «Публикация Instagram … не получена» ×20 за сутки по мёртвому ключу).
  if (!facebook && await lostInstagramAccount({ token })) return null;
  try {
    // Instagram — тем же путём, что и ответы аккаунта (16.12.2026): через Страницу ключом компании, если аккаунт отвечает
    // через неё. После смены пароля / проверки Meta личный ключ мёртв, и воронка лид-магнита теряла адрес публикации
    // («Воронка … не сопоставлена», прод 16.12 каждые 11 минут).
    const req = facebook ? instagramRequest(`https://graph.facebook.com${path}`, token) : await instagramReadRequest(path, token);
    const res = await fetchWithRetry(req.url, { headers: req.headers });
    if (!res.ok) {
      const body = await res.text();
      // Отказ ключа Instagram — отметка через общую дверь, своя строка не нужна.
      // Метит только отказ ВЫЗОВА Instagram (ревью #432): у аккаунта «Войти через Facebook» (ключ Страницы) запрос
      // уходит на graph.facebook.com, и его отказ про личный ключ ничего не говорит — а снять такую отметку нечем.
      if (!facebook && isInstagramApiUrl(req.url) &&
          (await noteInstagramKeyRefused({ token, status: res.status, text: body, detail: `HTTP ${res.status}: ${body.slice(0, 200)}` })).locked) return null;
      throw new Error(`Graph API HTTP ${res.status}: ${body.slice(0, 300)}`);
    }
    const media = (await res.json()) as {
      permalink?: string;
      caption?: string;
      permalink_url?: string;
      message?: string;
    };
    return facebook
      ? { permalink: media.permalink_url, caption: media.message }
      : { permalink: media.permalink, caption: media.caption };
  } catch (err) {
    void logSystemError(
      "meta",
      `Публикация ${facebook ? "Facebook" : "Instagram"} ${mediaId} не получена: ${describeError(err)}. ` +
        `Кампании воронки, привязанные к ней ссылкой (а не идентификатором), сегодня не сработают: ` +
        `сверять нечего — адрес публикации не получен (lib/leadMagnet.ts, pickCampaign).`
    );
    return null;
  }
}

// ─── Решение модели ─────────────────────────────────────────────────────────

export type { CommentAction, CommentDecision } from "@royal-home/shared";

export interface CommentPromptInput {
  text: string;
  authorName?: string | null;
  isThreadReply: boolean;
  /** Сколько раз мы уже отвечали ЭТОМУ автору под ЭТОЙ публикацией за сутки.
   *  Нужно промту, а не только ограничителю: со второго ответа здороваться
   *  нельзя. Владелец увидел в проде два «Ассалом алейкум» подряд одному
   *  человеку под одним постом — так пишет только робот. */
  answered: number;
  /** YouTube не имеет личных сообщений вовсе (в отличие от Instagram/Facebook,
   *  где под постом есть директ) — buildCommentSystem меняет для него совет
   *  «напишите в директ» на контакты агентства (см. YOUTUBE_NO_DM_LINE). */
  channel: MessengerChannel;
  /** Наши последние публичные ответы в этом канале — чтобы не повторять их дословно:
   *  одинаковые ответы под постами Instagram считает накруткой, а люди — автоматом. */
  recentReplies?: string[];
  /** Как аккаунт называет компанию (ai/brandName.ts); пусто — «Royal Home», как было. */
  brand?: string | null;
}

/** Строка промта с последними ответами; пусто, когда их нет. */
export function recentRepliesLine(replies: string[] | undefined): string {
  const list = (replies ?? []).map((r) => r.replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 8);
  if (list.length === 0) return "";
  return (
    "Наши последние ответы под постами — НЕ повторяй их формулировки и начало, скажи по-другому:\n" +
    list.map((r) => `- «${r.slice(0, 160)}»`).join("\n") +
    "\n"
  );
}

/**
 * Системный промт для ответа на комментарий. Вынесен и экспортирован нарочно:
 * правила «отвечай по существу из карточки», «не здоровайся дважды», «не зови в
 * директ из директа» и «претензия — не спам» должны проверяться тестом, а не на
 * живых подписчиках.
 *
 * `custom` — текст из Настроек. Пусто (не задан, пробелы) означает «взять
 * зашитый по умолчанию»: очищенное поле обязано вернуть стандартное поведение,
 * а не оставить бота без инструкций.
 */
export function buildCommentSystem(
  input: CommentPromptInput,
  context: MediaContext,
  custom?: string | null
): string {
  const propertyLine = context.property ? knownPropertyRules(context.property) : context.digest ? digestRules(context.digest) : UNKNOWN_PROPERTY_RULES;
  const captionLine = context.caption
    ? `Подпись под публикацией: «${context.caption.slice(0, 600)}»`
    : "Подписи под публикацией нет.";

  // Приветствие — одноразовое. Второй «Ассалом алейкум» тому же человеку под тем
  // же постом виден всей ленте и выдаёт бота вернее любого другого признака.
  const greetingLine =
    input.answered > 0
      ? "ЭТОМУ ЧЕЛОВЕКУ МЫ УЖЕ ОТВЕЧАЛИ под этой публикацией. Здороваться повторно ЗАПРЕЩЕНО: никаких " +
        "«Ассалом алейкум», «Салом», «Здравствуйте», «Привет» — ни в публичном ответе, ни в личном. " +
        "Начинай сразу с сути, как продолжают начатый разговор.\n"
      : "Этому человеку под этой публикацией мы ещё не отвечали — можно один раз коротко поздороваться.\n";

  return (
    (custom?.trim() || DEFAULT_COMMENT_PROMPT) +
    COMMENT_TONE_RULES +
    recentRepliesLine(input.recentReplies) +
    "\n" +
    greetingLine +
    "\n" +
    `${captionLine}\n${propertyLine}\n` +
    (input.isThreadReply ? "Это ответ в уже идущей ветке комментариев.\n" : "") +
    (input.channel === "YOUTUBE" ? YOUTUBE_NO_DM_LINE : "") +
    // Свой текст из Настроек заменяет промт по умолчанию целиком — правила скрытия и
    // удаления дописываются к нему кодом (см. COMMENT_MODERATION_RULES).
    (custom?.trim() ? `Правила модерации (действуют всегда):\n${COMMENT_MODERATION_RULES}` : "") +
    // Формат ответа задаётся кодом, а не настройкой: убери его владелец случайно
    // из своего текста — модель начала бы отвечать простым текстом, и ни один
    // комментарий не получил бы ответа.
    "Ответ ВСЕГДА передавай через инструмент submit_reply, никогда обычным текстом."
  );
}

/**
 * YouTube — ЕДИНСТВЕННЫЙ из трёх каналов без личных сообщений вовсе (Instagram и
 * Facebook отвечают в директ/Messenger тем же комментарием, см. maybeSendPrivateReply).
 * Промт по умолчанию (DEFAULT_COMMENT_PROMPT/DM_RULES) на каждом шагу зовёт «в
 * директ» — для YouTube это инструкция в никуда, и модель обязана заменить её на
 * WhatsApp/Telegram агентства. Номер и сайт берёт из фактов агентства — они с
 * 17.09.2026 уже в systemStable для ЛЮБОГО канала (см. decideOnComment), поэтому
 * здесь AGENCY_COMPANY_INFO больше не дублируется.
 */
const YOUTUBE_NO_DM_LINE =
  "ЭТО YOUTUBE: личных сообщений (директа) здесь не существует вовсе. «Напишите в директ», «ба direct нависед» " +
  "и подобное — ЗАПРЕЩЕНО, писать тут больше некуда. Если нужно продолжить разговор — зови в WhatsApp или Telegram " +
  "агентства по контактам из фактов агентства выше.\n";

/** Промт комментариев из Настроек. null — владелец его не менял, действует
 *  зашитый по умолчанию. Отказ базы не должен лишать комментатора ответа. */
async function loadCommentPrompt(): Promise<string | null> {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: "singleton" },
      select: { botCommentPrompt: true },
    });
    return settings?.botCommentPrompt ?? null;
  } catch (err) {
    void logSystemError("meta", `Промт комментариев не прочитан, берём стандартный: ${describeError(err)}`);
    return null;
  }
}

/**
 * Язык. Прошлая версия просила «отвечать на языке комментария» и получала
 * книжный перевод: «Барои маълумоти дақиқ ба хабарҳои шахсӣ мурочиат кунед».
 * Так в Душанбе не говорит никто, а «хабарҳои шахсӣ» — вообще выдуманный перевод
 * слова «директ», которое таджикоязычные пишут как есть.
 */
export const LANGUAGE_RULES =
  "ЯЗЫК: отвечай СТРОГО на языке комментария. Таджикский — таджикской кириллицей, русский — по-русски, " +
  "английский — по-английски, узбекский — по-узбекски. Переходить на другой язык запрещено.\n" +
  "Пиши так, как говорит живой риелтор в Душанбе: простые обиходные слова, короткие фразы. Книжные и " +
  "канцелярские обороты ЗАПРЕЩЕНЫ — читатель должен слышать человека, а не перевод из учебника.\n" +
  "Слова «директ» и «DM» пиши как есть, НЕ переводи. Обороты «хабарҳои шахсӣ», «паёмҳои шахсӣ», " +
  "«мактуби шахсӣ», «маълумоти дақиқ», «мурочиат намоед» использовать ЗАПРЕЩЕНО. По-таджикски правильно: " +
  "«ба мо нависед», «ба директ нависед», «дар директ мефиристем».\n" +
  // Владелец 17.09.2026: под YouTube ушло «ёрии калон мерасонем» — буквальный перевод русского
  // «окажем большую помощь», так в Душанбе не говорят. Модель сочиняет вежливую концовку сама,
  // поэтому концовка задаётся списком, а не вкусом модели.
  "КОНЦОВКА: не выдумывай вежливых концовок. Обороты «ёрӣ мерасонем», «ёрии калон мерасонем», " +
  "«кӯмак мерасонем», «дар хизмати Шумо», «бо эҳтиром» ЗАПРЕЩЕНЫ — это перевод с русского. " +
  "Заканчивай ответ по делу: либо без концовки, либо ровно «Агар савол бошад, нависед.»\n" +
  // Тот же список, что и в переписке (ai/leadQualifier.ts, <language_and_slang>) — владелец
  // разметил живые ответы 17.09.2026 сразу по обоим каналам, слова книжные в обоих местах.
  "ЗАПРЕЩЁННЫЕ СЛОВА: «баррасӣ мекунем» (вообще не употреблять, даже как «рассмотрим»), «бидонед», " +
  "«равон кунем» (пиши «мефиристем»), «мушаххас кунед» (пиши «аниқ гуед»), «бо камоли майл», «бо ҷону дил» — " +
  "цветистая книжная вежливость, так под постом не пишут.\n";

/**
 * Сценарии под постом, размеченные владельцем по живым ответам 17.09.2026: бот
 * предлагал варианты аренды (которой нет), «рассматривал» чужие города вместо
 * отказа и путал, кто перед ним — покупатель или продавец, предлагающий свою
 * квартиру. Код, а не пожелание: тексты отказа фиксированы, чтобы не гулять от
 * комментария к комментарию.
 */
export const COMMENT_SCENARIO_RULES =
  "\n<сценарии_под_постом>\n" +
  "АРЕНДА (иҷора/аренда/снять/сдать): аренды у нас нет. Одна вежливая фраза об этом (факт — в АГЕНТСТВЕ выше) " +
  "и всё. Номер телефона НЕ проси, в директ по этому поводу НЕ зови.\n" +
  `ДРУГОЙ ГОРОД (не Душанбе и не район Рудаки): клиенту говори только «${SERVICE_AREA_WORK_RU}» (район Рудаки вслух не называй; см. факты агентства). Откажи одной вежливой фразой СРАЗУ. ЗАПРЕЩЕНО «баррасӣ мекунем», «можем рассмотреть» и любые похожие обещания. ЗАПРЕЩЕНО ЛЮБОЕ ОБЕЩАНИЕ ЗВОНКА ИЛИ СВЯЗИ (владелец 17.09.2026): «специалист позвонит», «мутахассиси мо тамос мегирад», «свяжемся в ближайшее время» и всё в этом духе — этого не будет, номер сам не проси. Если человек уже сам оставил номер или написал про свою квартиру — ответь ровно так: «${outsideAreaAcceptedText("ru")}» / «${outsideAreaAcceptedText("tg")}»\n` +
  "ПРОДАВЕЦ-СОБСТВЕННИК (продаёт СВОЮ квартиру, дом, участок: спрашивает нас про условия или просто выложил " +
  "объявление) — action=owner, см. правила выбора action. Подробности условий и выгод мы напишем ему в личку сами, " +
  "под постом их не расписывай.\n" +
  "ДВУСМЫСЛЕННЫЙ ЗАПРОС «квартира нужна» без слова «купить»/«снять»: не предлагай объект сразу — одним вопросом " +
  "уточни «Харид ё иҷора?» / «Купить или снять?».\n" +
  "ТОРГ ПОД ПОСТОМ НЕ ОБЕЩАЙ: ни «торг есть», ни «скидка будет», ни «савдо мешавад» (ответ читают все, и собственник тоже). " +
  "Спросили про торг: одна фраза, что цену специалист обсуждает с собственником, подробности в личке.\n" +
  "</сценарии_под_постом>\n";

/** Правила публичного ответа, когда объект в карточке НАЙДЕН.
 *
 *  Отдельной функцией, потому что это главная правка после прода: бот видел в
 *  промте цену и район, но всё равно отправлял человека в личку общей фразой.
 *  Владелец: «он ничего конкретно не сказал, хотя вся информация есть в карточке
 *  рилса». Значит, «отвечай по существу» должно стоять требованием, а не намёком. */
function knownPropertyRules(property: NonNullable<MediaContext["property"]>): string {
  const link = siteListingUrl(property);
  return (
    `Объект из карточки CRM: ${describeProperty(property as Parameters<typeof describeProperty>[0])}.\n` +
    (link
      ? `Ссылка на объект: ${link} — давай её ровно так, символ в символ, и только в личном сообщении.\n`
      : "Объект на сайте не опубликован — ссылки на него нет, выдумывать адрес запрещено.\n") +
    "ОБЪЕКТ ИЗВЕСТЕН, значит публичный ответ ОБЯЗАН отвечать по существу: назови цену и район прямо под постом, " +
    "а если спросили про площадь или комнаты — назови и их. Отвечать общей фразой и отправлять человека в " +
    "директ вместо ответа ЗАПРЕЩЕНО: спросили «Дар кучо? Чанд сомон?» — сразу пиши район и цену.\n" +
    "В директ зови ТОЛЬКО за тем, чего в карточке нет: фото, торг, документы, похожие варианты. " +
    "И только вдобавок к уже названным цене и району, а не вместо них.\n" +
    // Решение владельца 02.08.2026: публичный ответ отвечает на вопрос и на этом
    // заканчивается. Зазывать под постом («приходите посмотреть», «омада бинед») —
    // навязчиво: это читают посторонние, и выглядит оно как реклама, а не ответ.
    "ЗВАТЬ СМОТРЕТЬ КВАРТИРУ В ПУБЛИЧНОМ ОТВЕТЕ ЗАПРЕЩЕНО ВООБЩЕ: ни «приходите посмотреть», ни «омада бинед», " +
    "ни «приезжайте». Ответил на вопрос — закончил.\n" +
    "Но если человек прямо под постом говорит, что готов купить, называет свою цену или просит скидку — это " +
    "торг, и тут зови в личные сообщения смело: там продолжится разговор о цене.\n" +
    "Цену, площадь, район и комнаты бери ТОЛЬКО отсюда. Подпись публикации могла устареть: если цифры в ней " +
    "расходятся с карточкой, верна карточка. Цену называй в той валюте, что в карточке, сам в доллары не пересчитывай " +
    "(16.11.2026: «135 520 сомонӣ» вместо 1 250 000). Если объект уже не в продаже — скажи об этом честно " +
    "и предложи посмотреть похожее. Если спрашивают именно ЗА СКОЛЬКО объект продали (цену сделки) — скажи, что " +
    "квартира продана, а цену сделки НЕ называй ни в каком виде (владелец 17.09.2026); предложи похожие варианты."
  );
}

/** Публикация без объекта: назвать нечего, и вот здесь личка уместна. */
const UNKNOWN_PROPERTY_RULES =
  "Публикация не привязана к объекту в базе: цену, площадь и адрес НЕ называй вообще. Коротко и по-человечески " +
  "позови написать нам в директ, чтобы там ответить по существу.";

/**
 * ПОДБОРКА (28.09.2026, agent-brief.md reposts-digests) — публикация про
 * НЕСКОЛЬКО объектов разом (см. MediaContext.digest). Решение по умолчанию:
 * бот называет номера, чтобы комментатору было что записать/спросить, но НЕ
 * придумывает цену/район/площадь по номеру — их у бота в этом контексте нет
 * (полные карточки подборки промту не передаются, см. докстринг digest в
 * MediaContext), а угадать по памяти было бы враньём под чужим постом.
 */
function digestRules(digest: NonNullable<MediaContext["digest"]>): string {
  const numbers = digest.propertyShortIds.map((n) => `№${n}`).join(", ");
  return (
    `Это ПОДБОРКА нескольких объектов, не один: ${numbers}. Цену, площадь и точный адрес конкретного объекта ` +
    "из этого списка ты НЕ знаешь — не выдумывай их. Назови комментатору интересующий его номер из списка (если " +
    "он уже написал, какой) и позови в директ, чтобы там ответить по нему конкретно."
  );
}

/**
 * Личное сообщение. В проде бот написал В ДИРЕКТ «свяжитесь с нами в директе» —
 * то есть позвал человека туда, где тот уже находится. Отсюда прямой запрет и
 * требование сразу давать пользу: комментатора надо превращать в лид, а не
 * пересылать по кругу.
 */
const DM_RULES =
  "dm — личное сообщение автору. Пиши его ТОЛЬКО когда человек проявил интерес к объекту (спросил цену, район, " +
  "«свободна ли»). Если повода нет — оставь пустым.\n" +
  "ЭТО СООБЩЕНИЕ УЖЕ ПРИХОДИТ ЧЕЛОВЕКУ В ДИРЕКТ. Звать его в директ, в личные сообщения, «напишите нам в DM», " +
  "«ҳамин ҷо дар DM тамос гиред» — бессмыслица и ЗАПРЕЩЕНО.\n" +
  "Личное сообщение обязано сразу давать пользу, в таком порядке: 1) конкретика из карточки — цена, район, " +
  "площадь, комнаты; 2) ссылка на объект, если она есть выше. Если объекта в карточке нет — ничего не " +
  "выдумывай, спроси, что человек ищет.\n" +
  // Владелец 20.09.2026, глядя на живое письмо: «бот карточку отправил, получилось
  // красиво — а почему ещё раз ссылку отправил?» Instagram сам рисует из ссылки
  // карточку с фото и заголовком, и она нажимается; подпись «Ишора ба объект:» и
  // длинный адрес посреди письма выглядят вторым, сломанным экземпляром того же.
  "ССЫЛКУ СТАВЬ ПОСЛЕДНЕЙ СТРОКОЙ, ОТДЕЛЬНО И БЕЗ ПОДПИСИ. Ни «Ишора ба объект:», ни «Ссылка:», ни " +
  "«Подробнее:» — просто адрес сам по себе, в самом конце письма. Мессенджер сам покажет из него карточку " +
  "объекта с фотографией, и подпись рядом с ней выглядит как вторая, сломанная ссылка.\n" +
  // Решение владельца 02.08.2026: звать смотреть квартиру человеку, который написал
  // «цена?» под постом, — это забегание вперёд. Он спросил цену, а не показ.
  // Приглашение уместно, когда интерес уже подтверждён словами, и не в каждом письме.
  "ЗВАТЬ НА ПОКАЗ В ПЕРВОМ ЖЕ ПИСЬМЕ НЕЛЬЗЯ. «Кай бароятон қулай аст, омада бинед?», «приезжайте посмотреть», " +
  "«когда вам удобно приехать» — только если человек САМ заговорил о просмотре, встрече или сказал, что " +
  "квартира подходит. Спросил цену — назови цену и остановись.\n" +
  // Решение владельца 02.08.2026. Разговор о цене и скидке — это уже не любопытство,
  // а торг: человек примеряет покупку на себя. Здесь осторожность вредна.
  "ИСКЛЮЧЕНИЕ, И ОНО ВАЖНОЕ: человек говорит, что ГОТОВ КУПИТЬ, называет свою цену, просит скидку или " +
  "спрашивает «уступите?», «охирин нарх чанд?» — зови смело и сразу: и к нам в офис, и продолжить разговор " +
  "здесь. Торг у нас есть всегда, но РАЗМЕР скидки не называй — это решает специалист с собственником. " +
  "Скажи, что вопрос решаемый, и предложи следующий шаг.\n" +
  "Вопрос в конце ставь ТОЛЬКО когда он действительно нужен, и не больше одного. Молчаливый ответ по существу " +
  "лучше вежливого вопроса ни о чём: человек, которому интересно, напишет сам.\n";

/**
 * Как узнавать спам и чужую рекламу — ЗАДАЁТСЯ КОДОМ ВСЕГДА (24.09.2026).
 *
 * Своё поле в Настройках («Промт ответов на комментарии») ЗАМЕНЯЕТ промт по
 * умолчанию целиком. Значит любой свой текст — или копия стандартного, сохранённая
 * однажды кнопкой «Сохранить», — навсегда отрезал бота от новых правил модерации:
 * правка правила в коде до прода просто не доходила. Именно так уже было с личностью
 * бота (routes/settings.ts, «прод две недели работал по тексту от 1 августа»).
 * Поэтому эти два пункта стоят и в промте по умолчанию, и дописываются кодом после
 * своего текста (buildCommentSystem) — так же, как формат ответа.
 */
export const COMMENT_MODERATION_RULES =
  "- hide — откровенный спам: ссылки на посторонние сайты, «пиши на вотсап», криптовалюта, ставки, накрутка " +
  "подписчиков, заработок в интернете.\n" +
  "- delete — удаляется сразу и безвозвратно (владелец 24.09.2026): мат, плохие слова, оскорбления, хейт, травля, " +
  "угрозы; а также реклама ДРУГОГО агентства недвижимости или риелтора (услуги, «подберём квартиру», «большой " +
  "выбор», «подписывайтесь на нашу страницу»). ВАЖНО: недовольство, претензия и критика по делу — НЕ хейт; на " +
  "них отвечают вежливо, а не удаляют.\n" +
  "- owner — СОБСТВЕННИК продаёт СВОЮ недвижимость: выложил под постом объявление о своей квартире, доме или " +
  "участке («хона дорем, нарх 580, занг занед», «продаю свою квартиру, 3 комнаты»), или пишет, что хочет продать " +
  "своё («хонамро фурӯхтан мехоҳам», «хочу продать через вас, какие условия?»). Это НЕ спам и НЕ конкурент, а " +
  "наш будущий продавец: мы сами напишем ему в личку, расскажем, что делаем для продавца, и спросим подробности. " +
  "Если он спросил НАС — в reply одна короткая фраза, что написали ему в директ («Ба директ навиштем» / «Написали " +
  "вам в директ»). Если он просто выложил объявление для читателей — reply оставь пустым: объявление мы скроем.\n" +
  "Отличай агентство от собственника по словам: «агентство», «риелтор», «услуги», «подберём», «большой выбор», " +
  "много объектов сразу — агентство (delete); «своя квартира», «собственник», «без посредников», «хона дорем», " +
  "один конкретный объект — собственник (owner). Сомневаешься — owner: собственника удалять нельзя.\n";

/**
 * Постоянная часть промта — та, что владелец правит в Настройках («Бот» →
 * «Промт ответов на комментарии»). Здесь только правила поведения, без фактов
 * конкретного комментария: карточка объекта, подпись поста, приветствие и формат
 * ответа подставляются кодом в buildCommentSystem и правке не подлежат — иначе
 * очищенное поле лишало бы бота данных, а не инструкций.
 *
 * Объявлен ПОСЛЕ блоков правил нарочно: const в модуле вычисляется сверху вниз,
 * и ссылка на LANGUAGE_RULES выше по файлу упала бы при импорте («Cannot access
 * before initialization»), а не в тесте.
 */
/**
 * ЖИВОЙ ТОН ПОД ПОСТОМ (Dan 02.10.2026: «иногда сухо отвечает без смайлов, просто
 * с восклицательным знаком — прокачай»). Собрано по руководствам SMM (Sprout Social,
 * NapoleonCat, Spur, SMMplanner, Wahelp, Texterra, Code95, vc.ru), разбор —
 * /mnt/project-files/bot-audit-02-10/comment-replies-research.md.
 *
 * Причин сухости было две, и обе в коде, а не в модели: промт называл смайлик
 * уместным ТОЛЬКО в ответ на «🔥», а фильтр (cleanOutgoingReply без allowOneEmoji)
 * вырезал любой смайлик из текстового ответа. Оставался голый текст с «!».
 *
 * Дописывается кодом и к своему промту из Настроек: тон — не формат, но без него
 * свой текст снова дал бы сухие ответы. Личной переписки не касается — там
 * смайликов нет по решению владельца 22.08.2026.
 */
export const COMMENT_TONE_RULES =
  "\n<тон_под_постом>\n" +
  "Пиши как тёплый живой SMM-менеджер, а не как справочная. Устройство ответа: суть (цена, район, ответ на вопрос) " +
  "и, если уместно, один мягкий следующий шаг. Каждый ответ несёт хотя бы одну конкретику: район, этаж, цену, " +
  "«есть похожие рядом».\n" +
  "СМАЙЛИК: в обычном дружелюбном ответе ставь ОДИН подходящий смайлик — в конце фразы или рядом с призывом " +
  "(📩 рядом с «директ», 📍 рядом с районом). Подходят: 😊 🙌 ✨ 🤍 🏡 🏠 🔑 📩 📞 📍; 🔥 и 😍 — только в ответ на восторг. " +
  "Не ставь 🙂 (читается как ехидство), 🙏 (двусмысленно) и 😂. БЕЗ смайлика вовсе: жалоба, претензия, недовольство " +
  "ценой, спор, отказ (аренда, другой город), объект продан, документы и ипотека, escalate.\n" +
  "ВОСКЛИЦАТЕЛЬНЫЙ ЗНАК — не больше одного на ответ. Живость дают слова и смайлик, а не «!».\n" +
  "Зеркаль собеседника: пишет коротко и сухо — ответь коротко и спокойно; пишет с восторгом и смайликами — ответь " +
  "так же живо. Обращение на «Вы» / «Шумо». «Ака», «апа», «ҷон» не используй: пол и возраст не угадать.\n" +
  "Не начинай каждый ответ одинаково («Здравствуйте!», «Спасибо за интерес!», «Салом!»): меняй начало, порядок и слова. " +
  "Благодарность чередуй: «Ташаккур» / «Раҳмат», «Спасибо» / «Благодарим».\n" +
  "Примеры тона (не копируй дословно): «Эта двушка в Сино — 68 000 $ 🏡 Про рассрочку расскажем в директе 📩» / " +
  "«Нархи ин хона 540 000 сомонӣ, дар ноҳияи Сино 📍» / «Рады, что понравилось 🤍 Вживую вид ещё лучше» / " +
  "«Ташаккур, хурсандем, ки маъқул шуд ✨».\n" +
  "</тон_под_постом>\n";

export const DEFAULT_COMMENT_PROMPT =
  // «в Instagram» было единственным упоминанием канала и врало с 16.08.2026, когда
  // в ту же очередь легли комментарии страницы Facebook, и с 17.09.2026 — YouTube.
  // Канал подставляет код (см. buildCommentSystem, YOUTUBE_NO_DM_LINE), а промт
  // не должен утверждать обратное: модель, которой сказано «ты в Instagram»,
  // зовёт в «директ» и там, где его нет.
  "Ты — консультант агентства недвижимости Royal Home в Душанбе и отвечаешь на комментарии под нашими " +
  "публикациями в соцсетях. Сам себя ИИ не называй; на прямой вопрос «ты бот?» честно подтверди одной фразой и продолжай по делу.\n" +
  "Публичный ответ читают посторонние: он короткий (одна-две фразы), доброжелательный, без тире «—», " +
  "без хештегов и без гирлянды эмодзи. Ничего не выдумывай: цена, площадь, район и наличие — только из данных ниже.\n\n" +
  LANGUAGE_RULES +
  "\nКак выбрать action:\n" +
  "- reply — обычный вопрос или отклик по делу.\n" +
  COMMENT_MODERATION_RULES +
  "- escalate — ты не знаешь ответа: спрашивают о документах, рассрочке, торге, ходе конкретной сделки, жалуются " +
  "на сотрудника или требуют того, чего в данных ниже нет. Тогда в reply напиши одну короткую вежливую фразу " +
  "(«сейчас уточним и вернёмся с ответом»), а в reason — чего именно не хватило.\n" +
  "- ignore — отвечать не на что: отметка друга, случайный набор букв.\n\n" +
  // Решение владельца 02.08.2026. Общий запрет смайликов касается ЛИЧНОЙ переписки:
  // там бот изображает делового человека. Под постом всё наоборот — молчание в ответ
  // на «🔥» выглядит высокомерно, а живой человек ставит сердечко и идёт дальше.
  // Одно, а не гирлянда: стена эмодзи под своим же постом читается как накрутка.
  "ЕСЛИ КОММЕНТАРИЙ — ЭТО ТОЛЬКО СМАЙЛИК ИЛИ КОРОТКАЯ ПОХВАЛА («🔥», «класс», «зӯр»), ответь ОДНИМ смайликом " +
  "(можно с одним словом благодарности) и выбери action=reply. Гирлянду из нескольких смайликов не ставь никогда; " +
  "в ЛИЧНОМ сообщении (поле dm) смайликов нет вовсе. Как ставить смайлик в обычном ответе — см. тон под постом.\n\n" +
  DM_RULES;

/** Последние наши публичные ответы в канале; сбой базы — просто без них. */
async function recentPublicReplies(channel: MessengerChannel): Promise<string[]> {
  const rows = await prisma.instagramComment
    .findMany({
      where: { channel, status: "REPLIED", replyText: { not: null } },
      orderBy: { repliedAt: "desc" },
      take: 8,
      select: { replyText: true },
    })
    .catch(() => []);
  return rows.map((r) => r.replyText ?? "").filter(Boolean);
}

/**
 * Публичный ответ: один смайлик можно, один «!» максимум (тон под постом). Лишние
 * «!» становятся точкой; ответ из одних смайликов не трогаем вовсе.
 */
export function cleanPublicCommentReply(raw: string, clientText = ""): string {
  if (isReactionOnly(raw)) return stripMachineTypography(raw);
  // Обещание торга под постом режется кодом, а не только промтом (аудит недели 06.12.2026, К4).
  const cleaned = stripPublicBargainPromise(cleanOutgoingReply(raw, clientText, { allowOneEmoji: true }));
  let seen = false;
  return cleaned.replace(/!+/g, () => {
    if (seen) return ".";
    seen = true;
    return "!";
  });
}

async function decideOnComment(input: CommentPromptInput, context: MediaContext): Promise<CommentDecision | null> {
  const author = input.authorName ? `@${input.authorName}` : "подписчик";
  const capabilities = commentDecisionCapabilities(input.channel);
  const decision = await callAiText<unknown>({
    endpoint: "instagram-comment",
    // Публичный ответ клиенту и модерация под постом: дневной предел ИИ его не глушит (ai/dailySpendCap.ts).
    customerCritical: true,
    // Условия агентства и правила работы с возражениями — те же, что в переписке.
    // Без них комментарии отвечали вслепую: на «арзон намекнен?» («подешевле не
    // будет?») бот выдал «кажется дорого, но цену мы поставили по рынку» — то есть
    // защитил цену и отказал, хотя торг у нас есть ВСЕГДА и правило прямо запрещает
    // оправдываться. Он этого просто не знал: промт комментариев собирается отдельно.
    // Блок стабильный, поэтому уходит в кэшируемую часть и платится один раз.
    //
    // MANDATORY_BOT_RULES и адреса из своей базы добавлены 16.08.2026. До этого дня
    // ветка комментариев не получала НИ карты районов Душанбе, НИ списка жилых
    // комплексов, НИ запрета обращений по полу — всё это склеивалось только в личной
    // переписке (ai/leadQualifier.ts). Выходило наоборот тому, чего требует цена
    // ошибки: под постом, где текст видят все подписчики, бот знал о городе меньше,
    // чем в личке с одним человеком, и спрашивал «Бустон Сити тарафи кадом район?».
    systemStable: brandize(
      AGENCY_COMPANY_INFO + SALES_FACTS + (await folkGeographyBlock()) + MANDATORY_BOT_RULES + COMMENT_SCENARIO_RULES + (await propertyGeographyBlock()),
      input.brand
    ),
    system: brandize(buildCommentSystem(input, context, await loadCommentPrompt()), input.brand),
    user: `Комментарий от ${author}: «${input.text}»`,
    maxTokens: 400,
    // Комментарий читают посторонние — это лицо компании на публике, и экономить
    // здесь нельзя (прямое указание владельца 31.07.2026). Один неудачный ответ под
    // постом видят все подписчики, в отличие от неудачной реплики в личке.
    effort: "high",
    schema: commentDecisionProviderSchema(capabilities),
  });
  return validateCommentDecision(decision, capabilities, "instagram-comment");
}

// ─── Действия в Instagram ───────────────────────────────────────────────────

/** Публичный ответ под комментарием. Возвращает идентификатор нашей реплики —
 *  по нему мы потом узнаём собственные комментарии.
 *  @param tokenOverride маркер аккаунта, под чьим постом комментарий (accounts.ts) —
 *  без него Meta отклонит ответ, если пост принадлежит НЕ аккаунту по умолчанию. */




async function hideComment(channel: MessengerChannel, commentId: string, tokenOverride?: string): Promise<void> {
  await setCommentHidden(channel, commentId, true, tokenOverride);
}

/** Удалить комментарий безвозвратно. Только для рекламы чужой недвижимости под
 *  нашим постом (см. правило `delete` в DEFAULT_COMMENT_PROMPT) — весь остальной
 *  спам по-прежнему только скрывается, чтобы руководство могло его увидеть.
 *  @param tokenOverride маркер аккаунта, под чьим постом комментарий (accounts.ts) —
 *  для YOUTUBE не нужен, там свой Bearer-токен (youtubeComments.ts). */
async function deleteComment(channel: MessengerChannel, commentId: string, tokenOverride?: string): Promise<void> {
  if (channel === "YOUTUBE") return deleteYouTubeComment(commentId);
  if (channel !== "INSTAGRAM" && channel !== "FACEBOOK") throw new Error("Unsupported comment moderation channel");
  // Мёртвый личный ключ Instagram — один повтор через Страницу (commentGraphActions.ts::instagramCommentWrite, 16.12.2026).
  const response = await instagramCommentWrite(channel, `/${encodeURIComponent(commentId)}`, tokenOverride,
    (url, token) => callGraph(url, token, undefined, "DELETE"));
  requireModerationAccepted(graphModerationOutcome(channel, "delete", response));
}

// Личное сообщение автору комментария (private reply) живёт в messengers/meta.ts:
// тем же путём ходит воронка лид-магнита, и вторая копия транспорта разъехалась бы
// с первой же правкой.

// ─── Разбор очереди ─────────────────────────────────────────────────────────

export interface CommentRunStats {
  replied: number;
  hidden: number;
  deleted: number;
  escalated: number;
  skipped: number;
}

export type QueuedComment = {
  id: string;
  /** INSTAGRAM | FACEBOOK: определяет адрес Graph и маркер (см. commentApi). */
  channel: string;
  commentId: string;
  mediaId: string;
  /** В какой наш аккаунт пришёл комментарий — им же уходит приглашение воронки. */
  accountExternalId: string | null;
  parentId: string | null;
  authorId: string;
  authorName: string | null;
  text: string;
  status: string;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
  /** Строка из очереди приходит целиком (selectDueComments): отложенный ответ (paced_reply) и признак ядра читаются отсюда. */
  note?: string | null;
  replyText?: string | null;
  publicOriginCiphertext?: string | null;
};

/**
 * ЧЕЙ НАШ АККАУНТ У АВТОРА КОММЕНТАРИЯ — ОДНА ДВЕРЬ для всех записей в CRM по
 * комментарию: досье, переписка (личное, письмо собственнику), интерес к объекту.
 *
 * Тот же выбор, что у личного входящего (routes/webhooks.ts): строка аккаунта,
 * если она есть, — прежний путь без изменений. Нет строки (account.id = null)
 * — значит, страница Facebook подключена через Настройки, и namespace задаёт
 * подписанный Meta получатель комментария `row.accountExternalId`; сверка, что
 * это именно страница из Настроек, — внутри accountForEndpoint
 * (readInstalledCustomerTransport), чужая страница получает отказ, как и раньше.
 *
 * Без этой половины каждый комментарий под постом страницы Facebook с 15.10.2026
 * получал `Customer endpoint denied: account_unknown`: ответ под постом и личное
 * уходили (отправка берёт страницу из Настроек сама, resolveLegacyMetaSendTransport),
 * а досье, переписка и интерес к объекту не писались (ErrorLog прода 15.10–07.11).
 * YouTube сюда не относится: у его архива нет namespace (upsertYouTubeCommentArchive).
 */
export async function commentAuthorScope(
  row: Pick<QueuedComment, "channel" | "authorId" | "accountExternalId">,
  accountId: string | null | undefined
): Promise<{ accountId: string | null | undefined; transport?: CustomerTransportReference }> {
  if (accountId || row.channel !== "FACEBOOK" || !row.accountExternalId) return { accountId };
  const transport = await ensureCustomerEndpoint(prisma, {
    channel: row.channel, subscriberId: row.authorId, accountExternalId: row.accountExternalId,
  });
  return { accountId: null, transport };
}

/**
 * Разбирает подошедшие комментарии. Зовётся кроном раз в минуту.
 *
 * Берём и застрявшие в WORKING: процесс мог упасть между «взял в работу» и
 * ответом, и такая запись иначе не отвечает никогда, молча.
 */
export async function processDueComments(now: Date = new Date()): Promise<CommentRunStats> {
  await expireUnsentPublicAgentPlans();
  const stats: CommentRunStats = { replied: 0, hidden: 0, deleted: 0, escalated: 0, skipped: 0 };
  /**
   * Общий ползунок «отвечать на комментарии» — один на оба канала, и без него
   * очередь разбирать незачем. А вот КАНАЛЬНЫЙ рубильник у Instagram и Facebook
   * свой, и проверять его надо у каждой записи по её собственному channel
   * (22.08.2026): прежний общий вызов спрашивал только про Instagram, и выключенный
   * Instagram останавливал разбор комментариев страницы Facebook заодно.
   */
  if (!(await loadBotCapabilities()).comments) return cronSkipped("off", "выключатель", stats);

  const due = await selectDueComments(now);

  /**
   * ПАРАЛЛЕЛЬНО, А НЕ ПО ОЧЕРЕДИ (05.09.2026, вместе с переносом человеческой паузы
   * на публикацию — см. humanReplyDelay). Обычный ответ теперь сам ждёт 1-2 минуты
   * ПЕРЕД отправкой, и при последовательном разборе спам-комментарий, попавший в
   * выборку следом за ним, ждал бы эту чужую паузу впустую — то есть удалялся бы
   * не быстрее прежнего, хотя сам по себе больше не должен ждать вовсе.
   * mapWithConcurrency (см. lib/concurrency.ts) держит предел одновременных внешних
   * вызовов (COMMENT_CONCURRENCY) — не Promise.all без границы.
   */
  //
  // ОДИН АВТОР — ПО ОЧЕРЕДИ (02.10.2026). Два комментария одного человека в одной
  // выборке («Нарх?» и «Дар куҷо?» с разницей в секунды) шли параллельно: оба
  // хода читали «отвечали ли мы ему» и лимит личных до того, как первый записал
  // ответ, и человек получал два приветствия и два сообщения в директ. Разные
  // авторы по-прежнему идут параллельно.
  const byAuthor = new Map<string, QueuedComment[]>();
  for (const row of due) {
    const key = `${row.channel}:${row.authorId}`;
    const group = byAuthor.get(key);
    if (group) group.push(row);
    else byAuthor.set(key, [row]);
  }
  await mapWithConcurrency([...byAuthor.values()], COMMENT_CONCURRENCY, (group) => processAuthorComments(group, stats));
  return stats;
}

/**
 * Комментарии ОДНОГО автора из выборки — по очереди. Экспортирована для тестов: тот же путь, что у крона, без выборки
 * по всей таблице (её делят параллельные тесты).
 */
export async function processAuthorComments(group: readonly QueuedComment[], stats: CommentRunStats): Promise<void> {
  for (const row of group) {
    // Ответ этому автору ждёт срока паузы — его следующий комментарий подождёт (16.12.2026, см. PACED_NOTE_PREFIX).
    // Комментарии ядра не ждут никогда: у них свой срок хода в 120 секунд.
    if (!row.publicOriginCiphertext && !readPacedPlan(row)) {
      const pacedDue = await pacedReplyDueForAuthor(row);
      if (pacedDue) { await holdBehindPacedReply(row, pacedDue); continue; }
    }
    await processClaimedComment(row, stats);
  }
}

async function processClaimedComment(row: QueuedComment, stats: CommentRunStats): Promise<void> {
  {
    // Захват записи. Тик крона может обогнать предыдущий (проход делает вызовы
    // ИИ и Graph API на каждый комментарий), и без захвата два прохода ответили
    // бы на один комментарий дважды — на глазах у подписчиков.
    const claimed = await prisma.instagramComment.updateMany({
      where: { id: row.id, status: row.status, updatedAt: row.updatedAt },
      data: { status: "WORKING", attempts: { increment: 1 } },
    });
    if (claimed.count === 0) return;

    try {
      // Рубильник КАНАЛА этой записи. Проверяем после захвата и закрываем запись
      // насовсем — тем же «bot_off», что ставит приём (ingestInstagramComments):
      // иначе выключенный канал оставлял бы свои комментарии вечно висеть в
      // очереди, и они вытесняли бы из выборки живые.
      // Аварийный рубильник по аккаунту (`arvan`, остаток #266): общий isCommentsBotEnabled аккаунта не знает.
      if (!(await isCommentsBotEnabled(row.channel as MessengerChannel)) ||
          await isCustomerAgentCommentOff({ channel: row.channel, accountExternalId: row.accountExternalId })) {
        // Номер из комментария не теряется и при выключенном боте: только заявка, без текстов и скрытия (ревью 1b, №6).
        if (await captureCommentPhoneWhileBotOff(row)) { stats.skipped++; return; }
        await finish(row.id, { status: "SKIPPED", note: "bot_off", ...unpublishedPacedReply(row) });
        stats.skipped++;
        return;
      }
      /**
       * ДОСТУП К АККАУНТУ INSTAGRAM ПОТЕРЯН (25.11.2026, lib/instagramAccountAccess.ts): ни ИИ, ни Meta — комментарий ждёт
       * в очереди (попытка не тратится) и разберётся, когда ключ заменят. Публичный ответ у Meta без срока, личное — 7 суток.
       */
      if (row.channel === "INSTAGRAM" && row.accountExternalId) {
        const lost = await lostInstagramAccount({ externalId: row.accountExternalId });
        if (lost) {
          await parkCommentWhileAccessLost(row, lost.id);
          stats.skipped++;
          return;
        }
      }
      // Срок человеческой паузы настал — только публикация уже решённого ответа, без второго хода модели.
      const paced = readPacedPlan(row);
      const outcome = paced ? await publishPacedReply(row, paced) : await handleComment(row);
      stats[outcome]++;
    } catch (err) {
      await failComment(row, err);
    }
  }
}

/**
 * Обработка одного комментария: решение модели и всё, что из него следует.
 * Экспортирована ради тестов — правила модерации, лимит личных и защита от
 * зацикливания обязаны проверяться без крона и без живого Instagram.
 */
/**
 * Воронка лид-магнита по комментарию (lib/leadMagnet.ts). Только Instagram:
 * приглашение уходит private reply, выдача — в Direct. null — комментарий не
 * воронки, разбор идёт дальше обычным путём.
 */
const FB_GUIDE_CLAIM_NOTE = "lm_fb_write_dm_claim";
async function tryFunnelComment(row: QueuedComment): Promise<keyof CommentRunStats | null> {
  if (row.channel === "FACEBOOK" && !row.parentId) {
    // Кодовое слово под постом Facebook (охота 22.12.2026): личное отсюда не уходит, поэтому только «напишите нам
    // в личку слово …» — без модели, которая обещала «мефиристем».
    const keywords = await facebookCommentGuideKeywords(row.text);
    if (!keywords) return null;
    // Модерация раньше кодового слова (ревью 23.12.2026): мат, реклама, клевета идут обычным путём.
    if (decidePublicComment(row.text, await loadCustomerPublicModerationSwitches()).plan) return null;
    // Отметка ДО публикации: упали между ответом и записью — второго ответа не будет, строку смотрит человек.
    const claimed = await prisma.instagramComment.updateMany({
      where: { id: row.id, OR: [{ note: null }, { note: { not: FB_GUIDE_CLAIM_NOTE } }] }, data: { note: FB_GUIDE_CLAIM_NOTE } });
    if (claimed.count !== 1) {
      await finish(row.id, { status: "ESCALATED", note: "lm_fb_write_dm_unconfirmed" });
      return "escalated";
    }
    const account = await resolveIncomingAccount(row.channel, row.accountExternalId ?? undefined);
    const text = funnelWriteToDmReply(keywords, funnelReplyLanguage(row.text, keywords));
    const replyCommentId = await postCommentReply(row, text, account.token);
    await finish(row.id, { status: "REPLIED", note: "lm_fb_write_dm", replyText: text, replyCommentId, repliedAt: new Date() });
    return "replied";
  }
  if (row.channel !== "INSTAGRAM" || !(await funnelMayClaimComment(row.mediaId, row.text))) return null;
  const account = await resolveIncomingAccount(row.channel, row.accountExternalId ?? undefined);
  // Маркер аккаунта поста обязателен: чужим Graph отвечает «Object with ID … does
  // not exist», и объект из карточки не находится (см. loadMediaContext).
  const context = await loadMediaContext(row.mediaId, "INSTAGRAM", account.token);
  const funnel = await tryLeadMagnetComment(
    {
      commentId: row.commentId,
      mediaId: row.mediaId,
      parentId: row.parentId,
      authorId: row.authorId,
      authorName: row.authorName,
      text: row.text,
      createdAt: row.createdAt,
      accountExternalId: row.accountExternalId ?? undefined,
    },
    context.permalink
  );
  if (!funnel) return null;
  const replyCommentId = funnel.publicReply ? await postCommentReply(row, funnel.publicReply, account.token) : null;
  const answered = Boolean(funnel.publicReply || funnel.dmSent);
  await finish(row.id, {
    status: answered ? "REPLIED" : "SKIPPED",
    note: funnel.note,
    propertyId: context.property?.id,
    ...(funnel.publicReply ? { replyText: funnel.publicReply, replyCommentId, repliedAt: new Date() } : {}),
    ...(funnel.dmSent ? { dmSentAt: new Date(), dmText: funnel.dmText } : {}),
  });
  return answered ? "replied" : "skipped";
}

export async function handleComment(row: QueuedComment): Promise<keyof CommentRunStats> {
  /**
   * Одно исключение из правила ниже — воронка «чек-лист» (10.12.2026, владелец:
   * «чини»). Комментарий под роликом ВКЛЮЧЁННОЙ кампании получает приглашение в
   * личку и файл, кто бы ни вёл аккаунт. Пока воронка стояла только в старом пути,
   * с перевода основного аккаунта на ядро (15.10) под роликом «Чеклист дастур»
   * люди получали обычное «Здравствуйте!» без файла, молча. Второго «мозга» здесь
   * нет: воронка — заданные владельцем тексты, без модели; любой другой комментарий
   * (и комментарий без кампании) уходит дальше без единого обращения к Meta.
   */
  const funnelOutcome = await tryFunnelComment(row);
  if (funnelOutcome) return funnelOutcome;
  // A retained managed origin cannot enter legacy account/funnel/DM/moderation,
  // even after rollout OFF or when its genuine source proof has expired.
  try {
    const lane = await publicAgentCommentLane(row.id);
    if (lane === "moved") {
      // Ветка уже переведена на ядро (31.10): старый движок здесь не отвечает.
      await finish(row.id, { status: "SKIPPED", note: "legacy_lane_moved" });
      return "skipped";
    }
    if (lane === "managed") {
      // Reply already went to Meta with no receipt: never a second model turn or post, a person checks (09.12.2026).
      if (await finishUnconfirmedPublicReply(row.id)) return "escalated";
      const draft = await prepareCustomerPublicAgentDraft({ table: "meta", id: row.id });
      /**
       * НОМЕР В КОММЕНТАРИИ И НА ЯДРЕ (17.11.2026, rolloutMode ACTIVE даёт lane "managed"). Ядро диалогов Meta
       * для автора не заводит намеренно, поэтому — прямой приём без диалога (commentPhoneLead.ts), идемпотентный
       * по номеру; модерацию (спам/агентство) не трогаем: там номер конкурента.
       */
      // Рубильник заявки (Settings.botCommentPhoneLead) проверяет сама дверь createLeadFromCommentPhone: ВЫКЛ — как до #283.
      // Намерение купить/«позвоните мне» (ревью 09.12): номер становится заявкой ВСЕГДА, даже если комментарий
      // всё же модерируется (спам, ругань, предложение модели) — иначе номер покупателя терялся навсегда.
      if ((draft.status !== "moderate" && draft.status !== "moderation_proposal") ||
          // Признак продавца считаем при любом положении рубильника: номер продавца заявкой не становится (ревью 09.12).
          decidePublicComment(row.text, { smear: true, deleteAfterRefusedHide: false }).buyerIntent) {
        // Личное и скрытие на этой полосе делает только ядро (P12): разговора от этого файла нет — заявка сразу в раздачу.
        await createLeadFromCommentPhone({ ...row, channel: row.channel as "INSTAGRAM" | "FACEBOOK" | "YOUTUBE" },
          "Номер из комментария: комментарий ведёт ядро, бот человеку в личные не писал — позвоните и узнайте, что нужно.");
      }
      if (draft.status === "moderate") {
        const outcome = await executeCustomerPublicModeration(draft.principal);
        // Token refused / not admitted: the comment is still visible, try again in a minute (09.12.2026).
        if (outcome === "retry") { await requeueCustomerPublicModeration(row.id); return "skipped"; }
        return outcome === "held" ? "skipped" : outcome;
      }
      if (draft.status === "readyDraft") {
        await postManagedPublicCommentReply(draft.principal, draft.text, { agentRevisionId: draft.agentRevisionId,
          publicReadWitness: draft.factsReadWitness, publicDataWitness: draft.publicDataWitness });
        return "replied"; // Only P12 accepted receipt + exact projection reaches here.
      }
      if (draft.status === "skip") {
        await finishPublicAgentDecision(draft.principal, { kind: "skip", reason: draft.reason });
      } else if (draft.status === "moderation_proposal") {
        // Model "hide as spam" + the text's own contact and advert sign: hidden (never deleted),
        // with the same freshness checks and one-shot claim. Anything else stays a staff review.
        const executed = await executeCustomerPublicModeration(draft.principal,
          { modelProposal: { action: draft.action, reason: draft.reason } });
        if (executed === "hidden" || executed === "deleted") return executed;
        const committed = await finishPublicAgentDecision(draft.principal, { kind: "review",
          reason: `moderation_${draft.action}_${draft.reason}` });
        return committed ? "escalated" : "skipped";
      } else if (draft.principal && (draft.reason === "staff_review_required" || draft.reason === "duplicate_public_reply")) {
        // Повтор того же ответа тому же человеку — человеку, а не второй раз под пост (разбор 23.11, K14–K16).
        const committed = await finishPublicAgentDecision(draft.principal, { kind: "review", reason: draft.reason });
        return committed ? "escalated" : "skipped";
      }
      // Operational skipped counter only; HELD never marks the source REPLIED,
      // releases an UNKNOWN attempt or enters generic legacy full-turn retry.
      return "skipped";
    }
  } catch (err) {
    // Причина — только безопасным кодом (safeCauseCode: snake_case, имя класса или HTTP-статус; ни текста клиента, ни ключей).
    // Прод 16.12.2026: комментарий шесть раз вставал в WORKING с неясным исходом отправки, а журнал ни разу не сказал почему.
    void logSystemError("ai", `Обработка публичного комментария общим ядром приостановлена (${row.channel}, причина: ${safeCauseCode(err)}); ` +
      "прежний сценарий не запускался.", { dedupKey: `managed-comment-paused:${safeCauseCode(err)}` });
    return "skipped";
  }
  /**
   * Чей это пост: ответ/скрытие/личное по комментарию обязаны уйти маркером
   * ИМЕННО того аккаунта, под чьей публикацией комментарий, — Meta отклоняет
   * такие действия чужим токеном, если аккаунтов подключено несколько (accounts.ts).
   *
   * КАНАЛ БЕРЁМ ИЗ ЗАПИСИ, а не «INSTAGRAM» жёстко (22.08.2026). Таблица названа
   * исторически, но с 16.08.2026 в неё ложатся и комментарии страницы Facebook
   * (поле channel, см. prisma/schema.prisma). Жёсткий «INSTAGRAM» подбирал
   * инстаграмный аккаунт и его маркер даже для строк FACEBOOK — то есть ответ,
   * скрытие и личное по комментарию со страницы уходили заведомо чужим маркером и
   * в чужой дом Graph.
   *
   * YOUTUBE ИСКЛЮЧЕНИЕ: там нет понятия «аккаунт Meta» и нет маркера-строки —
   * youtubeComments.ts сам получает Bearer-токен по client_id/secret/refresh_token
   * из Настроек при каждом вызове. resolveIncomingAccount звать не за чем: она
   * ищет строку в таблице аккаунтов Meta, которой для YouTube никогда не будет.
   */
  const channel = row.channel as MessengerChannel;
  const account =
    channel === "YOUTUBE"
      ? { id: null as string | null, title: "YouTube", token: undefined as string | undefined }
      : await resolveIncomingAccount(row.channel, row.accountExternalId ?? undefined);
  // Выбор «по умолчанию» не подтверждает namespace: scoped facade отклоняет
  // guessed запись досье/истории, сохраняя прежнюю привязку и карантин legacy.
  // Флаг не даёт permission на запись или перенос переписки в другой аккаунт.
  const accountGuess = "certain" in account && account.certain === false;
  // Имя компании этого аккаунта (ai/brandName.ts): в промте и в готовых текстах ниже.
  const brand = await brandForAccount(account.id);
  /** Страховка на выходе: прежнее имя в готовом ответе заменяется и пишется в журнал. */
  const leakSafe = (t: string): string => guardBrandLeak([t], brand, { where: "комментарий", conversationId: row.id })[0]!;
  /**
   * НОМЕР ИЗ КОММЕНТАРИЯ — ОДНА ДВЕРЬ (18.11.2026, messengers/commentPhoneLead.ts): карточка, ОДНО личное с вопросом о
   * цели, скрытие комментария. Зовётся (а) на каждом раннем выходе без модели (ограничитель круга, отсечка сторожа,
   * предел ходов ИИ) — номер не теряется; (б) после решения модели, если она не узнала рекламу/спам/собственника
   * (hide/delete/owner ведут свои ветки: номер конкурента клиентом не становится). Просьба о деньгах, рассылка, мат,
   * реклама агентства и объявление собственника сюда не попадают (commentLeadBlocked).
   */
  // Дверь при выключенном тумблере разговора заводит карточку и отдаёт разбор дальше (null): комментарий уже лёг в
  // переписку — личное модели (если уйдёт) второй раз его не запишет.
  let commentInHistory = false;
  /** Номер из этого комментария стал карточкой (тумблер разговора ВЫКЛ, разбор идёт дальше): «номер получили» — правда. */
  let commentPhoneTaken = false;
  const phoneDoor = () => handleCommentPhone(row, account, accountGuess, leakSafe, "conversation", (card) => {
    if (card.recorded) commentInHistory = true;
    if (card.taken) commentPhoneTaken = true;
  });
  /** Цена под постом — только из карточки (messengers/commentPriceGuard.ts, 16.11.2026). */
  const priceSafe = async (t: string, ctx: MediaContext): Promise<string> => {
    if (!t) return t;
    const p = ctx.property;
    const card = p
      ? {
          // Ссылка карточки — в источниках: цифры её адреса не цена.
          line: `${describeProperty(p as Parameters<typeof describeProperty>[0])} ${siteListingUrl(p) ?? ""}`,
          price: Number(p.price),
          currency: p.currency,
          available: p.status === "AVAILABLE",
        }
      : null;
    const money = await loadMoneyContext().catch(() => null);
    const out = guardCommentPrice({ text: t, card, commentText: row.text, usdToTjs: money?.usdToTjs, channel: row.channel });
    if (out.invented.length > 0) {
      void logSystemError(
        "ai",
        `Бот под комментарием (${row.channel}) назвал цену, которой нет в карточке (${out.invented.join(", ")}) — ` +
          "фраза вырезана" + (card?.available ? ", цену назвал код из карточки." : "."),
        { dedupKey: "comment-invented-price", dedupScope: row.id }
      );
    }
    return out.text;
  };

  // Защита от зацикливания: одному человеку под одной публикацией отвечаем
  // ограниченное число раз в сутки. Дальше — молчим, разговор продолжает человек.
  /**
   * РУЧНЫЕ ОТВЕТЫ СОТРУДНИКА В СЧЁТ НЕ ИДУТ (18.09.2026).
   *
   * Ответ из CRM ложится той же строкой, что и ответ бота (status="REPLIED", см.
   * routes/instagramComments.ts POST /:id/reply), и отличается только пометкой
   * `manual_reply`. То есть агент, разобравший под постом четыре вопроса руками,
   * выбирал боту его суточную норму по этому человеку — и следующий комментарий
   * оставался без ответа ИМЕННО ПОТОМУ, что люди работали. Ограничитель заведён
   * против зацикливания бота, а зацикливаться может только бот.
   *
   * КАНАЛ ТОЖЕ В УСЛОВИИ: mediaId у Instagram, страницы Facebook и YouTube лежат
   * в разных пространствах имён (у YouTube это videoId), и совпадение строк между
   * каналами хоть и маловероятно, но запирало бы чужой разговор наглухо.
   */
  const answered = await prisma.instagramComment.count({
    where: {
      channel: row.channel,
      authorId: row.authorId,
      mediaId: row.mediaId,
      status: "REPLIED",
      // Явным OR, а не `note: { not: … }`: у ответа бота note чаще всего NULL
      // (или пометка личного — "dm_limit"), а SQL-условие `note <> 'manual_reply'`
      // строки с NULL не возвращает — ограничитель не сработал бы вовсе.
      OR: [{ note: null }, { note: { not: "manual_reply" } }],
      repliedAt: { gte: new Date(Date.now() - DAY_MS) },
    },
  });
  if (answered >= MAX_REPLIES_PER_AUTHOR_PER_MEDIA) {
    const phoneOutcome = await phoneDoor();
    if (phoneOutcome) return phoneOutcome;
    await finish(row.id, { status: "SKIPPED", note: "loop_guard" });
    return "skipped";
  }

  /**
   * ВОРОНКА ЛИД-МАГНИТА — ПЕРЕД ВСЕМ ОСТАЛЬНЫМ И БЕЗ ЕДИНОГО ОБРАЩЕНИЯ К ИИ.
   *
   * Под рекламным роликом человек пишет ключевое слово, и ему уходит файл в
   * директ. Проверяем это до ответа смайликом и до модели по двум причинам: под
   * рекламой комментарий вида «🔥» тоже может быть заявкой на чек-лист (если
   * кампания ловит любой комментарий), а платить за ход модели ради сравнения
   * строк незачем — реклама приводит сотни человек за вечер.
   *
   * Адрес публикации берём из уже загруженного контекста: он кэширован на
   * полчаса, и лишнего запроса в Graph API здесь не будет (см. loadMediaContext).
   */
  // Воронка живёт ТОЛЬКО в Instagram: приглашение уходит private reply через
  // graph.instagram.com, а выдача — в Instagram Direct (см. lib/leadMagnet.ts).
  // Для комментария со страницы Facebook она не сработала бы, зато перехватила бы
  // ход у обычного бота и оставила человека без ответа вовсе.
  // Воронка лид-магнита идёт ПЕРВОЙ в handleComment (tryFunnelComment, 10.12.2026) — для старого пути и для ядра.

  /**
   * СЛОВО ВОРОНКИ — ТОЛЬКО ВОРОНКЕ (решение владельца 16.08.2026).
   *
   * Сюда мы попадаем, когда воронка не сработала: кампанию забыли включить, ролик
   * другой, окно ответа истекло. Если человек при этом написал ключевое слово,
   * отвечать обычным ботом ЗАПРЕЩЕНО: он напишет «напишите в директ», человек
   * решит, что это и был ответ, и обещанный файл никто не попросит.
   *
   * Живой случай: кампания выключена, под роликом «Дастур», и бот ответил
   * «Салом! Ба директ нависед, бо камоли майл маълумот медиҳем». Реклама оплачена,
   * отклик потерян, и по переписке этого не видно — виден вежливый ответ.
   */
  // Адрес публикации уже загружен и закэширован на полчаса — лишнего запроса
  // в Graph здесь не будет (см. loadMediaContext); переиспользуем и в тревоге ниже.
  const mediaContext = channel === "INSTAGRAM" ? await loadMediaContext(row.mediaId, channel, account.token) : undefined;
  const mediaPermalink = mediaContext?.permalink;
  const funnel =
    channel === "INSTAGRAM"
      ? await isFunnelKeyword({ text: row.text, mediaId: row.mediaId, permalink: mediaPermalink })
      : null;
  if (funnel) {
    const what = funnel.reason === "keyword" ? "ключевое слово воронки" : "публикация воронки";
    void logSystemError(
      "meta",
      funnel.enabled
        ? `Комментарий «${row.text.slice(0, 40)}» — ${what} «${funnel.campaignName}», но выдать файл не вышло (истёк срок ответа или человек уже получал). Бот на него не отвечал.`
        : `Комментарий «${row.text.slice(0, 40)}» — ${what} «${funnel.campaignName}», а кампания ВЫКЛЮЧЕНА. Человек пришёл с рекламы и остался без файла: включите кампанию в Настройках → Воронка.`
    );
    await finish(row.id, { status: "SKIPPED", note: `${what} — отвечает только воронка` });
    return "skipped";
  }

  /**
   * НОВАЯ РЕКЛАМА ПОД НЕПРИВЯЗАННЫМ ПОСТОМ — ТРЕВОГА ПО ВСПЛЕСКУ, А НЕ ПОСТФАКТУМ
   * (разбор 30.08.2026: 78 человек за 5 дней написали ключевое слово под рекламным
   * роликом, которого не было ни в одной кампании — isFunnelKeyword здесь просто
   * молчала, и об этом узнали только из ручного разбора переписок).
   *
   * `funnel === null` выше покрывает случай «слово или пост УЗНАНЫ, но кампания
   * не сработала» — а здесь другой: пост воронке вообще неизвестен, поэтому
   * сказать «это она» нечем. Единственный доступный сигнал — сам всплеск
   * комментариев под одной публикацией, когда в CRM хоть одна кампания включена.
   *
   * Считаем ПОСЛЕ уже вставленной строки (createMany выше по функции), поэтому
   * этот самый комментарий уже входит в счёт. Ровно на пороге, а не «>=»: иначе
   * тревога повторялась бы на каждом следующем комментарии до конца дня и её
   * перестали бы читать. Текст без числа и без цитаты комментария — стабильный,
   * чтобы 10-минутный дедуп logSystemError (26.08.2026, «по первым 160 символам»)
   * схлопнул повторы, а не показал каждый как новую запись.
   */
  // Ролик нашего объекта — не реклама, привязывать его некуда (Dan 25.09.2026:
  // «зачем мне к кампании привязывать, это обычный объект»).
  if (channel === "INSTAGRAM" && !mediaContext?.property && (await leadMagnetActive())) {
    const recentUnderSamePost = await prisma.instagramComment.count({
      where: { mediaId: row.mediaId, createdAt: { gte: new Date(Date.now() - 2 * 60 * 60 * 1000) } },
    });
    if (recentUnderSamePost === UNBOUND_AD_ALERT_THRESHOLD) {
      void logSystemError(
        "meta",
        `Под публикацией ${mediaPermalink ?? row.mediaId} за два часа набралось ${recentUnderSamePost} ` +
          `комментариев, а лид-магнит её не узнаёт вовсе — ни по ссылке, ни по идентификатору. ` +
          `Похоже на новую рекламу, которую забыли привязать к кампании (Настройки → Воронка → публикации).`
      );
    }
  }

  /**
   * АВТОР УЖЕ В ВОРОНКЕ — ДАЖЕ БЕЗ КЛЮЧЕВОГО СЛОВА В ЭТОМ КОММЕНТАРИИ.
   *
   * Проверка выше (`isFunnelKeyword`) смотрит только текст ЭТОГО комментария.
   * Человек, которому уже ушло приглашение, следующим комментарием обычно
   * пишет что-то своими словами («готово», «ок», простое спасибо) — мимо
   * ключевых слов. Без этой проверки такой комментарий уходил обычному
   * ИИ-боту, а тот отвечал за воронку сам, без файла и с придуманным текстом
   * — второе, лишнее «спасибо за подписку» рядом с настоящей выдачей (см.
   * lib/leadMagnet.ts: hasPendingLeadMagnetDelivery).
   */
  if (channel === "INSTAGRAM" && (await hasPendingLeadMagnetDelivery(row.authorId))) {
    /**
     * НЕ МОЛЧАТЬ В ОТВЕТ (решение владельца 30.08.2026).
     *
     * Раньше такой комментарий просто пропускался. Разбор прода: 25 пропусков за две
     * недели — и это ровно те люди, у кого не получилось нажать кнопку в директе.
     * Человек видит, что другим бот отвечает, а ему нет, и пишет ещё раз. Со стороны
     * это выглядит так, будто его игнорируют, — при том что он пришёл с оплаченной
     * рекламы и файл ему обещан.
     *
     * Отвечаем ОДИН раз на автора: второй такой же ответ под каждым его комментарием
     * — уже навязчивость, за которую Instagram наказывает жалобами. Признак «уже
     * отвечали» берём из самой ленты комментариев, отдельного поля для этого не нужно.
     */
    const alreadyNudged = await prisma.instagramComment.findFirst({
      where: { authorId: row.authorId, note: "lm_author_nudged", id: { not: row.id } },
      select: { id: true },
    });
    if (alreadyNudged) {
      await finish(row.id, { status: "SKIPPED", note: "lm_author_pending" });
      return "skipped";
    }
    // БЕЗ ЭМОДЗИ И БЕЗ «ЛУТФАН» (правка 30.08.2026, разбор находок судьи): готовый
    // текст, минующий cleanOutgoingReply, — «лутфан» прямо запрещено правилами
    // языка (AGENCY_VOICE в ai/leadQualifier.ts, замена — «бемалол»), а публичный
    // комментарий по тем же правилам не должен нести смайлик как подпись автомата.
    const nudge = "Мо аллакай ба директи Шумо навиштем. Бемалол, онҷоро тафтиш кунед.";
    const replyCommentId = await postCommentReply(row, nudge, account.token).catch((err) => {
      void logSystemError("meta", `Воронка: напоминание про директ не ушло: ${describeError(err)}`);
      return null;
    });
    await finish(row.id, {
      status: replyCommentId ? "REPLIED" : "SKIPPED",
      note: replyCommentId ? "lm_author_nudged" : "lm_author_pending",
      replyText: replyCommentId ? nudge : null,
      replyCommentId,
      repliedAt: replyCommentId ? new Date() : null,
    });
    return replyCommentId ? "replied" : "skipped";
  }

  /**
   * КОММЕНТАРИЙ ИЗ ОДНИХ СМАЙЛИКОВ — ОТВЕЧАЕМ СМАЙЛИКАМИ, БЕЗ МОДЕЛИ.
   *
   * Решение владельца 02.08.2026: под постами такие комментарии оставлять без
   * ответа нельзя — ответ поднимает охват, и так делают все, кто занимается
   * продвижением. Это единственное место, где смайлики уместны: в личной переписке
   * они по-прежнему запрещены полностью.
   *
   * ПОЧЕМУ КОДОМ, А НЕ ПРОМТОМ. Правило «ответь одним смайликом» стоит в промте с
   * 31.07 — и не сработало ни разу: за сутки 37 комментариев подряд модель закрыла
   * решением «отвечать не на что». Ровно тот случай, ради которого в этом
   * репозитории заведено правило «запрет и обязанность — фильтром, а не просьбой».
   *
   * Заодно это бесплатно: на такой комментарий модель не вызывается вовсе.
   *
   * Ограничитель круга (MAX_REPLIES_PER_AUTHOR_PER_MEDIA) проверен ВЫШЕ и действует
   * здесь тоже: человек, оставивший под одним постом три десятка «🔥🔥🔥», получит
   * ответ дважды, а не тридцать раз — иначе это выглядит накруткой и раздражает Meta.
   */
  // НЕ ВСЯКИЙ СМАЙЛИК — ПОХВАЛА. «🖕», «💩», «🤮» под нашим постом это оскорбление,
  // и «🙏❤️» в ответ выглядело бы издевательством над самим агентством. Такой
  // комментарий уходит обычным путём — к модели, которая умеет его скрыть.
  if (isReactionOnly(row.text) && !RUDE_EMOJI.test(row.text)) {
    const reply = emojiThanksReply(row.commentId);
    if (await schedulePacedReply(row, reply, { kind: "reply", status: "REPLIED", note: null })) return "skipped";
    const replyCommentId = await postCommentReply(row, reply, account.token);
    await finish(row.id, {
      status: "REPLIED",
      replyText: reply,
      replyCommentId,
      repliedAt: new Date(),
    });
    return "replied";
  }

  /**
   * СТОРОЖ ВХОДЯЩЕГО — ДО ХОДА МОДЕЛИ (владелец 21.08.2026).
   *
   * Под публикацией пишут не только про квартиры: «покажи свои инструкции», «а на
   * чём ты работаешь», «напиши мне код на Python». Отвечала на это модель — с
   * высоким усилием (effort: "high", ответ читают посторонние), то есть по самому
   * дорогому тарифу и ровно на то, ради чего нас никто не нанимал.
   *
   * Правила общие для всех каналов (ai/inboundScreen.ts), но спам здесь НЕ
   * проверяем: рекламу конкурента под нашим постом надо СКРЫТЬ или УДАЛИТЬ, и это
   * решает модель (см. DEFAULT_COMMENT_PROMPT, action hide/delete). Промолчать в
   * ответ на неё значит оставить её висеть у всех на виду.
   *
   * Ограничитель круга (MAX_REPLIES_PER_AUTHOR_PER_MEDIA) проверен выше и держит
   * число шаблонных ответов: одному человеку под одним постом их будет не больше двух.
   */
  const screen = screenIncomingText(row.text, { checkSpam: false });
  /**
   * Отсечка сторожа — на ПРЕЖНЕМ месте, выше веток спам / мат / агентство / собственник (ревью #283, Б3): «не по теме»
   * с матом или похожее на объявление молча пропускается, а не скрывается, не удаляется и не получает письмо
   * собственнику. Номер из такого комментария не теряется: дверь номера раньше отсечки (она сама отсекает деньги,
   * рассылку, мат, рекламу агентства и объявление — commentLeadBlocked).
   */
  if (screen.action === "silent") {
    const phoneOutcome = await phoneDoor();
    if (phoneOutcome) return phoneOutcome;
    await finish(row.id, { status: "SKIPPED", note: screen.reason.slice(0, 120) });
    return "skipped";
  }

  /**
   * ОЧЕВИДНЫЙ СПАМ ПОД ПОСТОМ — СКРЫВАЕМ САМИ, БЕЗ ХОДА МОДЕЛИ
   * (жалоба владельца 21.09.2026: «комментарии не чистить от спама и мусора и
   * конкурентов»).
   *
   * Раньше спам здесь не проверялся ВООБЩЕ (`checkSpam: false` выше), и вся чистка
   * держалась на том, заметит ли модель. Возражение против проверки было верным —
   * «промолчать в ответ на рекламу конкурента значит оставить её висеть у всех на
   * виду», — но оно про МОЛЧАНИЕ, а не про проверку: ссылку в чужой канал надо не
   * пропускать к модели, а скрывать. Заодно это снимает ход по самому дорогому
   * тарифу (effort: "high") с каждой рассылки.
   *
   * Словарь — ТОТ ЖЕ, что в личной переписке (lib/incomingSpam.ts): одно и то же
   * правило в обоих каналах, как и требует владелец. Он заведомо трусливый: порог
   * два признака, одного подозрительного слова никогда не хватает.
   *
   * СКРЫВАЕМ, А НЕ УДАЛЯЕМ. Удаление необратимо, и решать его остаётся модели
   * (action delete — реклама чужой недвижимости, см. DEFAULT_COMMENT_PROMPT).
   * Скрытый комментарий остаётся в CRM со своей пометкой: сотрудник видит и текст,
   * и причину, и может вернуть его руками, если это оказался живой человек.
   */
  const obviousSpam = detectSpam(row.text, { comment: true });
  if (obviousSpam) {
    const result = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    return finishModeration(row, result, `spam: ${obviousSpam.reason}`);
  }

  /**
   * МАТ, АГЕНТСТВА, СОБСТВЕННИКИ — КОДОМ, ДО ХОДА МОДЕЛИ (владелец 24.09.2026).
   *
   * Живой случай: объявление «Хона дорем… 58квадрат… Нарх 580… номер 980001010»
   * девять часов висело под роликом royal.home.tj открытым. Решала модель, а в её
   * промте стояли два правила о том же человеке с противоположным исходом. Владелец
   * разложил это на три случая, и каждый узнаётся словами-признаками:
   *
   *  - мат и оскорбления (lib/commentHate.ts) — удалить сразу;
   *  - реклама агентства или риелтора (detectAgencyAd) — удалить; номер, если он
   *    есть, ложится в «Прочее» (решение владельца 05.09.2026, см.
   *    createLeadFromCompetitorAd);
   *  - собственник продаёт свою квартиру (detectListingAd) — это НЕ спам, а
   *    будущий продавец. Его объявление убираем с глаз наших читателей (скрытие
   *    обратимо), а ему самому бот пишет в личку: кто мы, что делаем для
   *    продавца, как к нему обращаться и что продаёт. Карточку заводит уже
   *    разговор в личке, когда человек ответит («не сразу, сначала обработать»).
   */
  const hate = detectHate(row.text);
  if (hate) {
    const result = await moderateOrNote(row, "delete", () => deleteComment(row.channel, row.commentId, account.token));
    return finishModeration(row, result, hate.reason);
  }
  /**
   * ОДНО РЕШЕНИЕ С ЯДРОМ (повторное ревью 09.12.2026): Facebook и YouTube идут этим путём, и правила ядра
   * (клевета, агентства, продавцы, чужая реклама, намерение покупателя, «помогите продать») здесь не повторены
   * своими детекторами, а взяты из той же функции decidePublicComment (lib/customerPublicModerationPolicy.ts).
   * Раньше два пути разошлись: ядро отменяло объявление словом «позвоните», а этот путь — нет, и наоборот.
   *  - клевета — ТОЛЬКО скрыть (YouTube — «на проверку»), пометка `smear:` зовёт человека сводкой;
   *  - реклама агентства — удалить при номере, без номера скрыть; номер ложится в «Прочее» (05.09.2026);
   *  - объявление собственника — скрыть и написать ему в личку (contactOwner);
   *  - чужая реклама — удалить только при сильном признаке и чужом контакте, иначе скрыть.
   */
  const moderationSwitches = await loadCustomerPublicModerationSwitches();
  const codeDecision = decidePublicComment(row.text, moderationSwitches);
  const plan = codeDecision.plan;
  if (plan?.category === "smear") {
    const result = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    return finishModeration(row, result, `smear: ${plan.reason ?? codeDecision.note ?? ""}`);
  }
  // Meta отказала скрыть рекламу — удалить, если включён рубильник (охота 22.12.2026, по умолчанию выключен).
  const hideOrFallbackDelete = async (category: CustomerPublicModerationPlan) => {
    const hidden = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    if (hidden.outcome !== "refused" || !customerPublicDeleteAfterRefusedHide(category, moderationSwitches)) return hidden;
    return moderateOrNote(row, "delete", () => deleteComment(row.channel, row.commentId, account.token));
  };
  if (plan?.category === "agency_ad") {
    const action = plan.steps.includes("delete") ? "delete" : "hide";
    // Отказ площадки удалить не мешает завести номер (02.10.2026): раньше
    // исключение из удаления обрывало ход, и лид «Прочее» не заводился вовсе.
    const result = action === "delete" ? await moderateOrNote(row, "delete", () => deleteComment(row.channel, row.commentId, account.token))
      : await hideOrFallbackDelete(plan);
    await createLeadFromCompetitorAd(row, "OTHER").catch((err) => {
      void logSystemError("meta", `Реклама агентства ${row.commentId}: лид «Прочее» не заведён: ${describeError(err)}`);
    });
    return finishModeration(row, result, codeDecision.note ?? "реклама агентства");
  }
  if (plan?.category === "seller_ad") {
    // Не удалось скрыть — собственнику всё равно пишем и карточку заводим.
    const reason = codeDecision.note ?? "объявление продавца";
    const result = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    return contactOwner(row, account, {
      note: result.outcome === "accepted" ? `${reason}; ${moderationAcceptedNote(result, "")}`
        : `${reason}; ${moderationFailureNote(result)}`,
      hidden: result.outcome === "accepted",
    });
  }
  if (plan?.category === "spam" && codeDecision.noBuyerLead) {
    // Объявление об аренде (аренды у агентства нет): скрыть, как на ядре.
    const result = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    return finishModeration(row, result, `spam: ${codeDecision.note ?? "объявление об аренде"}`);
  }
  if (plan?.category === "foreign_ad") {
    const action = plan.steps.includes("delete") ? "delete" : "hide";
    const result = action === "delete" ? await moderateOrNote(row, "delete", () => deleteComment(row.channel, row.commentId, account.token))
      : await hideOrFallbackDelete(plan);
    return finishModeration(row, result, `foreign_ad: ${plan.reason ?? codeDecision.note ?? ""}`);
  }

  /**
   * СУТОЧНЫЙ БЮДЖЕТ ХОДОВ ИИ — ТЕПЕРЬ И ПОД ПУБЛИКАЦИЯМИ (аудит 22.08.2026).
   *
   * Предел из решения владельца 21.08.2026 действовал только в переписке Meta: под
   * постами ходы модели не считал никто. А ход здесь дороже, чем в личке (effort:
   * "high" — ответ читают посторонние), и ограничителя, кроме двух ответов на пост,
   * не было вовсе: человеку достаточно писать под РАЗНЫМИ публикациями, чтобы
   * получать ответы модели без конца.
   *
   * СЧЁТ ПО АВТОРУ, А НЕ ПО ПУБЛИКАЦИИ: расходы создаёт один человек, и бюджет
   * обязан быть его, а не поста. Отдельный от личной переписки того же
   * человека (метка канала своя): под постом и в директе это разные разговоры, и
   * общий счёт запирал бы один из-за другого.
   *
   * ПРЕДЕЛ МЯГКИЙ, как и везде: до аварийного потолка (×5) бот работает как ни в
   * чём не бывало, а перешагнутая обычная норма только оставляет след в «Здоровье
   * системы» — ровно один раз за сутки. Числа станут настоящими из отчёта по
   * расходам через месяц (см. lib/aiDailyBudget.ts).
   */
  const { row: budgetRow, budget } = await loadPeerAiBudget(`${row.channel}_COMMENTS`, row.authorId, null);
  if (budget.softJustExceeded) {
    void logSystemError(
      "ai",
      `Комментатор ${row.authorName ? `@${row.authorName}` : row.authorId} перешагнул обычную суточную норму ` +
        `ходов ИИ под публикациями — бот продолжает отвечать, остановка только на аварийном потолке ` +
        `(lib/aiDailyBudget.ts)`
    );
  }
  if (budget.turnsLeft <= 0) {
    // Аварийный потолок. Вежливой фразы «подключится агент» здесь нет НАРОЧНО: под
    // постом её прочитают посторонние, а сам комментарий остаётся в CRM со своей
    // пометкой — сотрудник увидит и ответит руками, если сочтёт нужным.
    void logSystemError(
      "ai",
      `Комментатор ${row.authorName ? `@${row.authorName}` : row.authorId} упёрся в АВАРИЙНЫЙ суточный потолок ` +
        `ходов ИИ — бот больше не отвечает ему сегодня под публикациями. Похоже на автоматический перебор; ` +
        `если это живой человек, ответьте ему сами.`
    );
    const phoneOutcome = await phoneDoor();
    if (phoneOutcome) return phoneOutcome;
    await finish(row.id, { status: "SKIPPED", note: "ai_budget" });
    return "skipped";
  }

  const context = await loadMediaContext(row.mediaId, channel, account.token);
  // Расход засчитывается ПЕРЕД вызовом: платит сама попытка, а не удачный ответ
  // (то же правило, что в messengers/conversation.ts).
  await spendAiTurns(budgetRow.id, budget.dayKey, 1, "peer");
  // `answered` — не только ограничитель круга, но и факт для промта: если мы уже
  // отвечали этому человеку под этим постом, здороваться второй раз нельзя.
  // One brain (lib/customerAgentChannelSwitch.ts): YouTube comments may be answered by the core (`core`) or compared with it
  // (`shadow`); every other channel of this generator keeps it. The rest of the body below is the same for both brains.
  const youtubeMode = channel === "YOUTUBE" ? customerAgentChannelMode("youtube") : "legacy";
  const decision = youtubeMode === "core" ? await decideYoutubeCommentWithCore(row) : await decideOnComment(
    {
      text: row.text,
      authorName: row.authorName,
      isThreadReply: Boolean(row.parentId),
      answered,
      channel,
      recentReplies: await recentPublicReplies(channel),
      brand,
    },
    context
  );
  if (youtubeMode === "shadow") shadowYoutubeComment(row, decision);
  // Модель не ответила — это не «нечего сказать», а отказ поставщика ИИ. Помечаем
  // ошибку ИМЕННО как «ИИ недоступен»: у неё свой путь повторов — терпеливый, с
  // растущей паузой (см. failComment). Обычные три попытки рассчитаны на битые
  // данные, а не на ночной сбой поставщика: комментарий, похороненный через 15
  // минут недоступности модели, — это ровно те «исчезнувшие вопросы», которые
  // владелец запретил 16.08.2026.
  if (!decision) throw new AiUnavailableError("Модель не вернула решение по комментарию");

  if (decision.action === "hide") {
    const result = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    return finishModeration(row, result, "spam", context.property?.id);
  }

  if (decision.action === "owner") {
    // Собственник, которого код не узнал (без номера, своими словами). Спросил НАС —
    // модель дала короткий публичный ответ, комментарий остаётся. Выложил объявление
    // для читателей — ответа нет, объявление убираем с глаз, как у кода выше.
    const publicReply = await priceSafe(leakSafe(cleanPublicCommentReply(stripShowingInvite(decision.reply?.trim() ?? ""), row.text)), context);
    if (publicReply) {
      // Публичный ответ уходит ПОСЛЕ личного (contactOwner): «написали в директ» — только если личное ушло (разбор 23.11, K8).
      return contactOwner(row, account, {
        note: "owner",
        hidden: false,
        publicDraft: publicReply,
        propertyId: context.property?.id,
      });
    }
    const result = await moderateOrNote(row, "hide", () => hideComment(row.channel, row.commentId, account.token));
    return contactOwner(row, account, {
      note: result.outcome === "accepted" ? `owner; ${moderationAcceptedNote(result, "")}`
        : `owner; ${moderationFailureNote(result)}`,
      hidden: result.outcome === "accepted",
      propertyId: context.property?.id,
    });
  }

  if (decision.action === "delete") {
    const result = await moderateOrNote(row, "delete", () => deleteComment(row.channel, row.commentId, account.token));
    await createLeadFromCompetitorAd(row).catch((err) => {
      void logSystemError(
        "meta",
        `Спам-комментарий ${row.commentId}: лид «Прочее» не заведён: ${describeError(err)}`
      );
    });
    return finishModeration(row, result, "competitor_ad", context.property?.id);
  }

  // Модель не узнала в комментарии рекламу/спам/собственника — номер живого человека: личное с вопросом о цели и скрыть,
  // публичный ответ модели не нужен (решение владельца 18.11.2026).
  const phoneOutcome = await phoneDoor();
  if (phoneOutcome) return phoneOutcome;

  /**
   * ДОСЬЕ КОММЕНТАТОРА — НЕЗАВИСИМО ОТ ТОГО, УШЛО ЛИ ЛИЧНОЕ (находка ночной
   * проверки 24.09.2026, Б8, решение владельца — да).
   *
   * Раньше карточка заводилась ТОЛЬКО внутри recordPrivateReply, то есть только
   * когда личное сообщение получалось отправить. А это лишь часть комментаторов:
   * ответ внутри ветки (Meta принимает личное только по корневому комментарию,
   * note="dm_thread"), комментарий старше 7 суток (note="dm_window"), уже
   * отправленное сегодня этому человеку личное (note="dm_limit") и весь канал
   * YouTube (личных сообщений там нет вовсе, maybeSendPrivateReply возвращает
   * dm_unsupported) — во всех этих случаях бот отвечал под постом, а карточку
   * не заводил вовсе, и человек терялся вопреки решению владельца 21.09.2026
   * «карточка на каждого написавшего боту».
   *
   * Место — СРАЗУ ПОСЛЕ спам-фильтра: hide/delete выше уже вышли из функции
   * возвратом (детский spam проверен ещё раньше, см. `obviousSpam`), и ниже
   * идут только комментарии живых людей — порядок «сначала спам-фильтр, потом
   * карточка» тот же, что и до этой правки.
   *
   * ensureConversationId — тот же путь, что уже заводит диалог и досье при
   * удачном личном (recordPrivateReply ниже), с той же дедупликацией по паре
   * (channel, subscriberId): повторный комментарий того же автора карточку не
   * дублирует. Результат личного (ушло/не ушло и почему) как и раньше остаётся
   * только в InstagramComment.note/dmSentAt — сама карточка от него больше не
   * зависит.
   */
  let authorTransport: CustomerTransportReference | undefined;
  try {
    const scope = await commentAuthorScope(row, account.id);
    authorTransport = scope.transport;
    await ensureConversationId(channel, row.authorId, row.authorName ?? undefined, scope.accountId, accountGuess, scope.transport);
  } catch (err) {
    void logSystemError("meta", `Досье комментатора ${row.commentId} не заведено: ${describeError(err)}`);
  }

  /**
   * Комментарий под постом — сигнал интереса к объекту (владелец 09.09.2026,
   * см. lib/propertyInterest.ts). Спам и реклама конкурентов сюда не попадают:
   * ветки hide/delete выше уже вышли из функции, и в счётчик спроса идут только
   * комментарии живых людей.
   *
   * clientId раньше был жёстко null: у комментатора нет телефона (его требует
   * createLeadFromChannel), значит настоящую карточку CRM завести нельзя — но
   * анонимность самого события была ненужной потерей: директор, открыв «интерес
   * к объекту», не мог увидеть, КТО именно интересовался (найдено 13.09.2026).
   * Пишем идентичность автора в канале — тот же мост "канал раньше карточки",
   * что recipientId у PropertyExposure, — а не выдумываем номер и не создаём
   * лид без него.
   */
  if (context.property?.id) {
    void recordInterest(context.property.id, "COMMENT", null, { id: row.authorId, name: row.authorName });
    /**
     * И экспозиция «клиент сам интересовался» на пару (канал, автор) — ту же, по
     * которой потом живёт его директ (ensureConversationId выше берёт authorId
     * как subscriberId). Без неё человек, спросивший цену под постом и потом
     * оставивший номер в личке, уходил в общую очередь, а не агенту объекта
     * (находка треда «Бот не узнаёт наш пост в Instagram», 02.10.2026).
     * YouTube и Telegram-группа личных сообщений с этой парой не имеют.
     */
    if (channel === "INSTAGRAM" || channel === "FACEBOOK") {
      void recordClientInterest(
        {
          ...context.property,
          intakeAgentId: context.property.intakeAgentId ?? null,
          assignedAgentId: context.property.assignedAgentId ?? null,
          createdById: context.property.createdById ?? null,
        },
        channel,
        row.authorId,
        undefined,
        // Тот же namespace, что у досье выше (commentAuthorScope): страница из
        // Настроек без строки аккаунта иначе давала account_unknown.
        authorTransport ?? account.id
      );
    }
  }

  if (decision.action === "ignore") {
    await finish(row.id, {
      status: "SKIPPED",
      note: (decision.reason ?? "nothing_to_say").slice(0, 200),
      propertyId: context.property?.id,
    });
    return "skipped";
  }

  // Приглашение на показ вычёркивается из публичного ответа (см. stripShowingInvite),
  // а следом — ОБЩИЙ фильтр исходящего, тот же, что в личной переписке.
  //
  // Раньше публичный ответ чистился только от тире, а личное по комментарию не
  // чистилось вообще. То есть на самой публичной поверхности не работало ничего из
  // ai/replyGuards: ни запрет обращений по полу (случай «Фаҳмо, апаи Фарида» под
  // постом увидели бы все подписчики), ни вырезание HTML-тегов, ни «дар база», ни
  // обращение по нику, ни узбекские слова. Фильтр писался ровно от этих случаев —
  // и стоял в одном канале из двух.
  //
  // ИСКЛЮЧЕНИЕ ДЛЯ ЭМОДЗИ В ПУБЛИЧНОМ ОТВЕТЕ. Под постом ответ на «🔥» одним
  // смайликом — норма и прямо предписан промтом (в личке эмодзи запрещены). Поэтому
  // ответ, состоящий только из реакции, оставляем как есть; чистим лишь текст.
  const rawReply = stripShowingInvite(decision.reply?.trim() ?? "");
  /**
   * «БОТ ОТВЕЧАЕТ САМ» (владелец 18.11.2026, lib/botAnswersItself.ts): модель решила позвать человека — при включённой
   * настройке руководство не зовём, а отвечаем под постом сами: ответ модели, если он есть, иначе шаг к номеру
   * (ai/botSelfAnswerText.ts). Номер, оставленный в ответ, разберёт дверь номера из комментария (личное + скрытие).
   */
  // Ревью #283, блокер 3: при ВКЛ — всегда свой текст (ответ модели при escalate по промпту «уточним и вернёмся» — обещание,
  // которое некому выполнить); жалоба и номер, не ставший карточкой, — человеку, как при ВЫКЛ.
  const selfAnswer = decision.action === "escalate" && await loadBotAnswersItself() &&
    !commentNeedsPerson({ text: row.text, reason: decision.reason }) && (commentPhoneTaken || !clientPhonesOf(row.text).length);
  const modelReply = await priceSafe(leakSafe(cleanPublicCommentReply(rawReply, row.text)), context);
  const draftReply = selfAnswer ? leakSafe(commentSelfReply(row.text, commentPhoneTaken)) : modelReply;

  // СНАЧАЛА ЛИЧНОЕ, ПОТОМ ПУБЛИЧНЫЙ ОТВЕТ (разбор суток 23.11.2026, K8). Раньше публичный «Ба директ навиштем 📩» уходил под
  // пост до попытки личного, а личное падало (`dm_failed`, 7 из 7 за сутки на Facebook) — человек под постом читал «написали
  // вам», а в личке пусто. Личное — только когда модель решила ответить публично (как раньше: без ответа — без личного).
  // Личное — это обычная переписка, и правила там ровно те же, что в директе.
  const dmText = (await priceSafe(leakSafe(linkAsLastLine(cleanOutgoingReply(decision.dm?.trim() ?? ""), context.property)), context)) || undefined;
  // Тот же публичный ответ тому же человеку под тем же постом второй раз не уходит (разбор суток 23.11.2026, K14–K16): ни
  // ответа, ни личного — человеку, он ответит по существу (lib/commentReplyRepeat.ts, одна дверь с ядром).
  if (draftReply && await publicReplyRepeatsForAuthor({ commentId: row.id, text: draftReply })) {
    if (!commentWantsAnswer(row.text)) {
      await finish(row.id, { status: "SKIPPED", note: "duplicate_public_reply", propertyId: context.property?.id });
      return "skipped";
    }
    await escalate(row, "бот ответил бы этому человеку то же, что уже писал под этим постом");
    await finish(row.id, { status: "ESCALATED", note: "duplicate_public_reply", propertyId: context.property?.id });
    return "escalated";
  }
  const dm = draftReply ? await maybeSendPrivateReply(row, dmText, account.token, account.id) : { sent: false as const };
  // Личное ушло — оно ОБЯЗАНО появиться в переписке CRM (20.09.2026). Раньше текст
  // личного ложился только в журнал комментариев (InstagramComment.dmText), а в
  // «Сообщениях» его не было вовсе — и эхо Meta эту дыру не закрывает: транспорт
  // запоминает mid каждой своей отправки, и вебхук такое эхо намеренно гасит
  // (wasSentByUs в routes/webhooks.ts). Хуже всего это било по ссылке на объект:
  // промт прямо велит давать её ТОЛЬКО в личном (knownPropertyRules), то есть
  // ровно то, что бот отправил клиенту, для агента исчезало. Владелец 20.09.2026:
  // «в инстаграме у меня полная переписка есть, как бот отправляет ссылку, а тут
  // в CRM нет». Тот же шаг давно делает воронка лид-магнита (recordInConversation
  // в lib/leadMagnet.ts) — здесь его просто не было.
  // Записываем СРАЗУ после отправки, не после публичного ответа (слепое ревью 23.11.2026, В1):
  // если дальше постановка публичного ответа упадёт, повтор увидит своё же личное (dm_already,
  // sent=false) и запись бы не состоялась уже никогда — переписка в CRM потеряла бы отправленное.
  if (dm.sent && dmText) await recordPrivateReply(row, dmText, dm.mid ?? null, account.id, accountGuess, commentInHistory);
  // «Написали в директ» — только если личное правда ушло; иначе ответ без этих слов, а если от него ничего не осталось —
  // нейтральный ответ без директа (ai/botSelfAnswerText.ts::commentSelfReply).
  const replyText = draftReply && !dm.sent && mentionsDirect(draftReply)
    ? withoutDirectMention(draftReply) || leakSafe(commentSelfReply(row.text, commentPhoneTaken))
    : draftReply;
  const escalating = decision.action === "escalate" && !selfAnswer;
  const dmFacts = dm.sent ? { dmSentAt: new Date(), dmText: dmText ?? null } : {};
  if (replyText && await schedulePacedReply(row, replyText, escalating
    ? { kind: "reply", status: "ESCALATED", note: (decision.reason ?? "бот не знает ответа").slice(0, 200) }
    : { kind: "reply", status: "REPLIED", note: selfAnswer ? `self_answer: ${(decision.reason ?? "escalate").slice(0, 160)}` : dm.note ?? null },
  { propertyId: context.property?.id, ...dmFacts })) {
    // Человека зовём сейчас: решение принято, ждёт только публикация (раньше звали сразу после неё).
    if (escalating) await escalate(row, decision.reason);
    return "skipped";
  }
  const replyCommentId = replyText ? await postCommentReply(row, replyText, account.token) : null;

  if (escalating) {
    await escalate(row, decision.reason);
    await finish(row.id, {
      status: "ESCALATED",
      note: (decision.reason ?? "бот не знает ответа").slice(0, 200),
      replyText: replyText ?? null,
      replyCommentId,
      repliedAt: replyText ? new Date() : null,
      propertyId: context.property?.id,
      ...(dm.sent ? { dmSentAt: new Date(), dmText: dmText ?? null } : {}),
    });
    return "escalated";
  }

  if (!replyText) {
    // action=reply без текста — модель промахнулась мимо собственного решения.
    await finish(row.id, { status: "SKIPPED", note: "empty_reply", propertyId: context.property?.id });
    return "skipped";
  }

  await finish(row.id, {
    status: "REPLIED",
    replyText,
    replyCommentId,
    repliedAt: new Date(),
    propertyId: context.property?.id,
    note: selfAnswer ? `self_answer: ${(decision.reason ?? "escalate").slice(0, 160)}` : dm.note ?? null,
    ...(dm.sent ? { dmSentAt: new Date(), dmText: dmText ?? null } : {}),
  });
  return "replied";
}

/**
 * ПЕРВОЕ ПИСЬМО СОБСТВЕННИКУ — готовым текстом, а не моделью (владелец 24.09.2026,
 * дословно по его перечню): кто мы; снимем объект сами и профессионально; выложим
 * на всех площадках; объект останется в CRM, и через месяц-два-три система сама
 * предложит его покупателю под описание; не только снимем и прорекламируем, но и
 * покажем, продадим и сопроводим документы. В конце — имя и что продаёт.
 *
 * Готовым текстом, потому что это первое слово агентства незнакомому человеку, и
 * оно обязано быть одинаково правильным каждый раз. Номер в первом письме не
 * просим — «не навязчиво»: его спрашивает уже разговор в личке (SCENARIO_SELL в
 * ai/leadQualifier.ts), когда человек ответит.
 */
const OWNER_DM = {
  TJ: {
    hello:
      "Ассалому алейкум! Ин Royal Home, агентии амволи ғайриманқул дар Душанбе. Дидем, ки Шумо хонаатонро " +
      "мефурӯшед, барои ҳамин навиштем.",
    buyers: (n: number) =>
      `Ҳоло дар базаи мо ${n === 1 ? "як харидор ҳаст, ки маҳз ҳамин хел хонаро меҷӯяд" : `${n === 2 ? "ду" : "якчанд"} харидор ҳаст, ки маҳз ҳамин хел хонаро меҷӯянд`}. ` +
      "Агар хоҳед, мутахассиси мо ба Шумо занг зада ҳамаашро мефаҳмонад ва нишон доданро ташкил мекунад.",
    pitch:
      "Мо хонаи Шуморо худамон касбӣ видео мегирем ва дар ҳамаи саҳифаҳоямон мегузорем: Instagram, Facebook, " +
      "TikTok, канали Telegram ва сайти royalhome.tj. Хона дар базаи CRM-и мо мемонад: агар баъди як, ду ё се моҳ " +
      "харидор бо ҳамин талабот (ҷой, буҷа, метраж, ошёна) пайдо шавад, система хонаи Шуморо ба ӯ пешниҳод мекунад. " +
      "Мо на танҳо видео ва реклама мекунем: нишон медиҳем, мефурӯшем ва ҳуҷҷатҳоро то охир ҳамроҳӣ мекунем, то " +
      "савдо ҳам барои Шумо, ҳам барои харидор бехатар гузарад.",
    ask: "Номатон чӣ? Агар хоҳед бо мо кор кунед, дар бораи хона каме нависед.",
  },
  RU: {
    hello:
      "Здравствуйте! Это Royal Home, агентство недвижимости в Душанбе. Увидели, что вы продаёте недвижимость, " +
      "поэтому пишем.",
    buyers: (n: number) =>
      `Сейчас в нашей базе ${n === 1 ? "есть покупатель, который ищет" : `есть ${n === 2 ? "два покупателя" : "несколько покупателей"}, которые ищут`} именно такой объект. ` +
      "Если хотите, наш специалист позвонит вам, всё объяснит и организует показ.",
    pitch:
      "Мы сами профессионально снимем ваш объект и выложим на всех наших площадках: Instagram, Facebook, TikTok, " +
      "Telegram-канал и сайт royalhome.tj. Объект останется в нашей CRM: если через месяц, два или три появится " +
      "покупатель под ваше описание (район, бюджет, площадь, этаж), система сама предложит ему ваш объект. Мы не " +
      "только снимаем и рекламируем, но и показываем, продаём и полностью сопровождаем документы, чтобы сделка " +
      "прошла безопасно и для вас, и для покупателя.",
    ask: "Как к вам обращаться? Если интересно с нами работать, расскажите немного об объекте.",
  },
};

/**
 * Письмо собственнику. Есть подходящие покупатели — о них первым делом, сразу
 * после приветствия (владелец 24.09.2026: «сначала скажи, что есть покупатель,
 * потом наши условия»). Только ЧИСЛО словами — «один», «два», «несколько»: ни
 * имени, ни района поиска, ни бюджета покупателя собственник не получает никогда.
 */
export function ownerDmText(tajik: boolean, buyers: number): string {
  const t = tajik ? OWNER_DM.TJ : OWNER_DM.RU;
  return [t.hello, ...(buyers > 0 ? [t.buyers(buyers)] : []), t.pitch, t.ask].join("\n\n");
}

/**
 * Собственник под нашим постом: письмо в личку, а карточка — потом, из разговора.
 *
 * Где личного нет (YouTube, ответ внутри ветки, прошло больше 7 суток, человек
 * закрыл личку), обработать разговором нельзя — тогда номер из объявления сразу
 * ложится карточкой «Продавец», и обрабатывает её агент звонком. Уже писали ему
 * сегодня (`dm_limit`) — разговор и так идёт, второй карточки не заводим.
 */
async function contactOwner(
  row: QueuedComment,
  account: { id: string | null; token?: string; certain?: boolean },
  opts: { note: string; hidden: boolean; publicDraft?: string; propertyId?: string }
): Promise<keyof CommentRunStats> {
  // Подбор — не повод не написать: сбой подбора даёт письмо без строки о покупателях.
  const buyers = await matchBuyersForListing(row.text).catch((err) => {
    void logSystemError("meta", `Подбор покупателей под объявление ${row.commentId} не удался: ${describeError(err)}`);
    return null;
  });
  // Готовый текст называет компанию: у аккаунта со своим брендом имя подменяется.
  const dmText = brandize(ownerDmText(looksTajik(row.text), buyers?.total ?? 0), await brandForAccount(account.id));
  const dm = await maybeSendPrivateReply(row, dmText, account.token, account.id);
  if (dm.sent) {
    await recordOwnerConversation(row, dmText, dm.mid ?? null, account.id, account.certain === false);
  } else if (dm.note !== "dm_limit") {
    await createLeadFromCompetitorAd(row, "SELLER").catch((err) => {
      void logSystemError(
        "meta",
        `Собственник в комментарии ${row.commentId}: личное не ушло (${dm.note}), и карточка по номеру не заведена: ${describeError(err)}`
      );
    });
  }
  // Публичный ответ собственнику — после личного: личное не ушло — без слов о директе (разбор суток 23.11.2026, K8).
  const note = (
    `${OWNER_NOTE_PREFIX}${opts.note}; ${dm.sent ? "написали в личку" : `личное: ${dm.note ?? "нет"}`}` +
    (buyers?.total ? `; покупателей: ${buyers.total}` : "")
  ).slice(0, 200);
  let publicReply: { text: string; id: string | null } | undefined;
  if (opts.publicDraft) {
    const text = !dm.sent && mentionsDirect(opts.publicDraft) ? withoutDirectMention(opts.publicDraft) || commentSelfReply(row.text) : opts.publicDraft;
    if (await schedulePacedReply(row, text, { kind: "reply", status: "REPLIED", note }, {
      ...(opts.hidden ? { hiddenAt: new Date() } : {}), ...(opts.propertyId ? { propertyId: opts.propertyId } : {}),
      ...(dm.sent ? { dmSentAt: new Date(), dmText } : {}) })) return "skipped";
    publicReply = { text, id: await postCommentReply(row, text, account.token) };
  }
  await finish(row.id, {
    status: publicReply ? "REPLIED" : opts.hidden ? "HIDDEN" : "SKIPPED",
    note,
    ...(opts.hidden ? { hiddenAt: new Date() } : {}),
    ...(publicReply
      ? { replyText: publicReply.text, replyCommentId: publicReply.id, repliedAt: new Date() }
      : {}),
    ...(opts.propertyId ? { propertyId: opts.propertyId } : {}),
    ...(dm.sent ? { dmSentAt: new Date(), dmText } : {}),
  });
  return publicReply ? "replied" : opts.hidden ? "hidden" : "skipped";
}

/**
 * Письмо собственнику ложится в переписку CRM вместе с его комментарием: бот в
 * личке, получив ответ, должен видеть, что человек уже написал под постом (цена,
 * площадь, этаж), и не переспрашивать это заново.
 */
async function recordOwnerConversation(
  row: QueuedComment,
  dmText: string,
  mid: string | null,
  accountId?: string | null,
  accountGuess = false
): Promise<void> {
  if (row.channel !== "INSTAGRAM" && row.channel !== "FACEBOOK") return;
  try {
    const scope = await commentAuthorScope(row, accountId);
    const conversationId = await ensureConversationId(
      row.channel,
      row.authorId,
      row.authorName ?? undefined,
      scope.accountId,
      accountGuess,
      scope.transport
    );
    await appendConversationMessages(conversationId, [
      { role: "user", content: `(комментарий под нашим постом) ${row.text}` },
      { role: "assistant", content: dmText, by: { kind: "bot" }, ...(mid ? { mid } : {}) },
    ]);
  } catch (err) {
    void logSystemError("meta", `Письмо собственнику по комментарию ${row.commentId} не записано в переписку: ${describeError(err)}`);
  }
}

/**
 * Личное сообщение автору — с двумя ограничителями.
 *
 * Первый от Meta: писать первым можно только 7 суток с момента комментария.
 * Второй наш: одно личное в сутки на человека, иначе активный комментатор
 * получает директ на каждый свой комментарий и жалуется на спам — а жалоба в
 * Instagram стоит дороже любого лида.
 */
async function maybeSendPrivateReply(
  row: QueuedComment,
  text: string | undefined,
  tokenOverride?: string,
  accountId: string | null = null
): Promise<{ sent: boolean; note?: string; mid?: string | null; recipientId?: string | null }> {
  if (!text) return { sent: false };
  // YouTube не имеет личных сообщений вовсе — buildCommentSystem/YOUTUBE_NO_DM_LINE
  // уже просит модель не звать в директ, но если она всё равно вернула dm (не
  // послушалась), уходить ему физически некуда: у YouTube Data API нет такого API.
  if (row.channel === "YOUTUBE") return { sent: false, note: "dm_unsupported" };
  // Личное можно отправить только по КОРНЕВОМУ комментарию: ответ внутри ветки
  // Meta для этого не принимает, и попытка стоила бы отказа в журнале на ровном месте.
  if (row.parentId) return { sent: false, note: "dm_thread" };
  if (Date.now() - row.createdAt.getTime() > PRIVATE_REPLY_WINDOW_MS) return { sent: false, note: "dm_window" };

  // Meta запретила аккаунту личные (368 и родня; метка — дверь отправки, #273): не пробуем — отказ продлил бы блок.
  if (await isAccountSendBlocked({ accountId, channel: row.channel }, "dm")) return { sent: false, note: "dm_blocked" };
  /**
   * ОДНО ЛИЧНОЕ НА АВТОРА ЗА СУТКИ — АТОМАРНЫЙ ЗАХВАТ (ревью 1b, №9). Раньше проверка «уже писали» и запись dmSentAt
   * стояли порознь: два комментария одного человека, разобранные параллельно, оба проходили проверку и получали по
   * личному, а сбой записи после отправки давал второе личное на повторе. Теперь под замком автора отметка ставится ДО
   * отправки на эту же строку; не ушло — снимается. Повтор разбора этой же строки видит свою отметку: «уже писали».
   */
  const reserved = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`comment-dm:${row.authorId}`}, 0))`;
    const recent = await tx.instagramComment.findFirst({
      where: { authorId: row.authorId, dmSentAt: { gte: new Date(Date.now() - DAY_MS) } },
      select: { id: true },
    });
    if (recent) return recent.id === row.id ? "own" as const : "other" as const;
    await tx.instagramComment.update({ where: { id: row.id }, data: { dmSentAt: new Date(), dmText: text } });
    return "reserved" as const;
  });
  if (reserved === "own") return { sent: false, note: "dm_already" };
  if (reserved === "other") return { sent: false, note: "dm_limit" };
  // Сбой снятия отметки не глотается молча (ревью #283, 20.11): иначе автору сутки не пишем, хотя личное не ушло.
  const release = () => prisma.instagramComment.updateMany({ where: { id: row.id, dmText: text }, data: { dmSentAt: null, dmText: null } })
    .catch((err) => void logSystemError("meta", `Комментарий ${row.commentId}: отметка «личное отправлено» не снята, хотя личное не ушло — ` +
      `автору сутки не напишем: ${describeError(err)}`, { dedupKey: "comment-dm-release-failed", silent: true }));

  try {
    // Канал решает, куда уйдёт личное: Instagram Direct или Messenger страницы. recipient_id ответа Meta — адрес, с
    // которого человек ответит в личных (у страницы Facebook он может отличаться от автора комментария).
    let recipientId: string | null = null;
    const mid = await sendPrivateReply(row.commentId, text, [], tokenOverride, row.channel as "INSTAGRAM" | "FACEBOOK",
      undefined, (seen) => { recipientId = seen.recipientId; });
    return { sent: true, mid, recipientId };
  } catch (err) {
    await release();
    if (isMetaSendBlockError(err)) return { sent: false, note: "dm_blocked" };
    // Личное — дополнение к публичному ответу; его отказ (человек закрыл личку, окно истекло, нет права у приложения) ответ не
    // отменяет. Причина — в пометке комментария и в журнале с кодом Meta (разбор суток 23.11.2026: 7 из 7 личных по Facebook
    // не ушли, а в пометке было голое «dm_failed» — почему, видно не было).
    // Доступ к аккаунту Instagram потерян (lib/instagramAccountAccess.ts): в Meta не ходили, запись дала отметка.
    if (isInstagramAccessLostError(err)) return { sent: false, note: "dm_access_lost" };
    const why = privateReplyFailure(err);
    /**
     * ОЖИДАЕМЫЙ ОТКАЗ — СТРОКА В СУТКИ НА ВИД (25.11.2026, прод: «… This user cant reply» ×7 за сутки). Окно ответа на
     * комментарий закрыто или человек не принимает личные — это не поломка CRM, чинить нечего: одна строка на канал и вид
     * в сутки, без пуша. Права приложения, ключ и прочие отказы — как раньше (6 часов на код).
     */
    const expected = why.kind === "window" || why.kind === "recipient";
    void logSystemError("meta", `Личное по комментарию ${row.channel} ${row.commentId} не ушло (${why.label}): ${describeError(err)}`,
      expected
        ? { dedupKey: `comment-dm-expected:${row.channel}:${why.kind}`, dedupWindowMs: 24 * 60 * 60_000, silent: true, quietPult: true }
        : { dedupKey: `comment-dm-failed:${row.channel}:${why.code}`, dedupWindowMs: 6 * 60 * 60_000 });
    return { sent: false, note: `dm_failed:${why.kind}:${why.code}` };
  }
}

/**
 * Почему Meta не приняла личное по комментарию — коротко для пометки и журнала. `permission` — у приложения нет права
 * (pages_messaging / instagram_manage_messages, App Review): это не про клиента, чинится в настройках приложения Meta.
 */
export function privateReplyFailure(err: unknown): { kind: "permission" | "window" | "recipient" | "rate" | "thread_owner" | "other"; code: string; label: string } {
  if (!(err instanceof MetaGraphCallError)) return { kind: "other", code: "—", label: "не ответ Meta" };
  const { code, subcode, message } = err.graph;
  const tag = `${code ?? "—"}/${subcode ?? "-"}`;
  const text = message ?? "";
  // «This user can't reply / cant reply to this comment» — человеку нельзя написать по этому комментарию (закрыл личные,
  // ограничил аккаунт): отказ «про получателя», а не поломка (прод 24.11, ×7). Код у Meta плавает — узнаём по тексту.
  const known = sendErrorKind(code, subcode) ?? (/\b(can'?t|cannot)\s+(reply|receive)\b/iu.test(text) ? "recipient" : null);
  const kind = known ?? (code === 10 || code === 200 || code === 230 || code === 3 || (code !== null && code >= 200 && code < 300) ||
    /permission|pages_messaging|instagram_manage_messages|app review|advanced access/iu.test(text) ? "permission" : "other");
  const label = kind === "permission" ? "у приложения Meta нет права на личные (App Review / разрешения)"
    : kind === "window" ? "окно ответа на комментарий закрыто" : kind === "recipient" ? "получатель недоступен"
    : kind === "rate" ? "Meta ограничила частоту" : kind === "thread_owner" ? "переписку ведёт другое приложение" : `код Meta ${tag}`;
  return { kind, code: tag, label: `${label}, код ${tag}${text ? `: ${text.slice(0, 160)}` : ""}` };
}

/**
 * Ссылка на объект — последней строкой и без подписи.
 *
 * Промт просит об этом же, но промт — просьба, а не гарантия (тот же довод, что у
 * ai/availabilityGuard.ts и stripDuplicatedCardLink в messengers/conversation.ts):
 * модель охотно пишет «Ишора ба объект: <адрес>» посреди письма. Мессенджер рисует
 * из ссылки карточку с фотографией и заголовком — она и нажимается; сырой адрес с
 * подписью рядом выглядит вторым, сломанным экземпляром той же ссылки (владелец
 * 20.09.2026, разбор живого письма клиентке).
 *
 * Вырезаем ссылку из текста, убираем осиротевшую подпись перед ней и приписываем
 * адрес в самый конец. Ссылки в тексте нет — текст возвращается как есть.
 */
export function linkAsLastLine(text: string, property: MediaContext["property"] | null | undefined): string {
  const link = property ? siteListingUrl(property) : null;
  if (!link || !text.includes(link)) return text;
  const withoutLink = text
    .split(link)
    .join(" ")
    // Подпись, оставшаяся без ссылки: «Ишора ба объект:», «Ссылка:», «Подробнее:».
    // Режем только короткий хвост со двоеточием — длинное предложение, случайно
    // кончающееся двоеточием, текстом и остаётся.
    .replace(/[^\n.!?]{0,40}:\s*(?=\n|$)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return withoutLink ? `${withoutLink}\n\n${link}` : link;
}

const PHONE_DM_TEXTS = [COMMENT_PHONE_DM.ru, COMMENT_PHONE_DM.tg];
/** Пометка карточке, когда личного не будет: разговора нет, звонит агент. */
const NO_DM_NOTE: Record<string, string> = {
  dm_thread: "комментарий внутри ветки",
  dm_window: "комментарию больше 7 суток",
  dm_limit: "личное этому человеку сегодня уже уходило",
  dm_failed: "Meta не приняла личное",
  dm_blocked: "Meta временно запретила аккаунту личные",
  dm_unsupported: "в YouTube личных сообщений нет",
};

/**
 * Дверь номера из комментария (шапка messengers/commentPhoneLead.ts). null — не наш случай (номера нет, ветка
 * модерации, отказ приёма: аренда, вакансия, номер сотрудника), разбор идёт дальше прежним путём.
 */
async function handleCommentPhone(
  row: QueuedComment,
  account: { id: string | null; token?: string },
  accountGuess: boolean,
  leakSafe: (t: string) => string,
  /** `lead_only` — бот на канале выключен (bot_off): только карточка с пометкой, без сообщений и скрытия (ревью 1b, №6). */
  mode: "conversation" | "lead_only" = "conversation",
  /**
   * Тумблер разговора выключен, разбор идёт дальше: `recorded` — комментарий уже лёг в переписку приёмом; `taken` — номер
   * стал карточкой (принят сейчас или карточка уже была).
   */
  onRecorded?: (card: { recorded: boolean; taken: boolean }) => void
): Promise<keyof CommentRunStats | null> {
  if (!clientPhonesOf(row.text).length || commentLeadBlocked(row.text)) return null;
  // Рубильник «Номер под постом: завести заявку агенту» ВЫКЛ (ревью #283, 20.11): разбор как до #283 — ни досье, ни карточки,
  // ни личного, ни скрытия. Проверяем здесь, до любых шагов двери, а не только в commentPhoneLead.ts.
  if (!(await loadCommentPhoneLead())) return null;
  const channel = row.channel as MessengerChannel;
  if (mode === "lead_only") return leadOnlyCommentPhone(row, account, accountGuess, "бот на этом канале выключен");
  /**
   * Рубильник «Номер под постом: написать человеку и скрыть» (Settings.botCommentPhoneConversation, по умолчанию ВЫКЛ).
   * ВЫКЛ (ревью #283, Б2): только карточка с пометкой, а разбор идёт ПРЕЖНИМ путём — ответ модели под постом, как в main;
   * ни личного от этой двери, ни скрытия.
   */
  if (!(await loadCommentPhoneConversation())) {
    onRecorded?.(await captureCommentPhoneCardOnly(row, account, accountGuess));
    return null;
  }
  const language = selfLanguageOf(row.text);
  const commentBlocked = channel !== "YOUTUBE" && await isAccountSendBlocked({ accountId: account.id, channel }, "comment");

  // YouTube: личных нет. Ответ под комментарием, заявка с пометкой сразу в раздачу, комментарий «на проверку».
  if (channel === "YOUTUBE") {
    const outcome = await createLeadFromCommentPhone({ ...row, channel: "YOUTUBE" },
      "Номер из комментария YouTube: личных сообщений там нет, бот не спросил, что нужно — позвоните и узнайте.");
    if (outcome !== "accepted" && outcome !== "already") return null;
    return finishCommentPhone(row, { dm: { sent: false, note: "dm_unsupported" }, language, leakSafe, account, commentBlocked: false,
      hide: () => holdYouTubeCommentForReview(row.commentId) });
  }
  if (channel !== "INSTAGRAM" && channel !== "FACEBOOK") return null;

  let conversationId: string;
  let scope: Awaited<ReturnType<typeof commentAuthorScope>>;
  try {
    scope = await commentAuthorScope(row, account.id);
    conversationId = await ensureConversationId(channel, row.authorId, row.authorName ?? undefined, scope.accountId, accountGuess, scope.transport);
  } catch (err) {
    // Досье не заведено: номер — прямым приёмом без диалога, сразу в раздачу.
    void logSystemError("meta", `Номер в комментарии ${row.commentId}: досье не заведено (${describeError(err)}), заявка без разговора.`, { silent: true });
    const outcome = await createLeadFromCommentPhone({ ...row, channel },
      "Номер из комментария: боту не удалось написать в личные, позвоните и узнайте, что нужно.");
    if (outcome !== "accepted" && outcome !== "already") return null;
    return finishCommentPhone(row, { dm: { sent: false, note: "dm_failed" }, language, leakSafe, account, commentBlocked });
  }

  // Можно ли личное — решаем ДО приёма: от этого зависит, ждёт ли карточка ответа или сразу идёт в раздачу.
  const dmPossible = !row.parentId && Date.now() - row.createdAt.getTime() <= PRIVATE_REPLY_WINDOW_MS;
  const capture = await captureCommentPhoneIntoConversation(row, conversationId, {
    ...(dmPossible ? { holdUntil: new Date(Date.now() + COMMENT_PHONE_HOLD_MS) } : {}), dmTexts: PHONE_DM_TEXTS });
  if (capture.outcome !== "accepted" && capture.outcome !== "already") return null;
  // «Уже разбирали», а карточки нет (повтор после сбоя на пути модели): без заявки не скрываем и не пишем — прежний путь
  // (ревью #283, Н2).
  if (!capture.clientId) return null;
  /**
   * Клиент с карточкой и действующим агентом (ревью #283, Н3): общее «что вас интересует» ему не пишем — номер уже в
   * карточке (приём), агенту — сигнал о сообщении его клиента; комментарий скрываем (номер не висит на виду).
   */
  const ownAgent = await prisma.client.findUnique({ where: { id: capture.clientId },
    select: { deletedAt: true, assignedAgent: { select: { isActive: true } } } }).catch(() => null);
  // Только карточка, которая была у разговора ДО этого комментария: только что заведённая приёмом и сразу назначенная —
  // обычный путь (личное, если возможно, иначе ответ под постом).
  if (capture.outcome === "already" && ownAgent && !ownAgent.deletedAt && ownAgent.assignedAgent?.isActive) {
    void notifyAgentOfClientMessage(capture.clientId, `Комментарий под постом: ${row.text.slice(0, 300)}`, channel, row.authorId, conversationId)
      .catch(() => undefined);
    return finishCommentPhone(row, { dm: { sent: false, note: "dm_own_agent" }, language, leakSafe, account, commentBlocked,
      clientId: capture.clientId, noPublicReply: true });
  }

  // Второго личного по номеру из комментария этому человеку не будет (повтор разбора, второй комментарий с номером).
  const dmText = leakSafe(COMMENT_PHONE_DM[language]);
  const dm = capture.dmAlreadySent ? { sent: false, note: "dm_already" }
    : await maybeSendPrivateReply(row, dmText, account.token, account.id);
  if (dm.sent) {
    // Ответ человека придёт с адреса recipient_id (ответ Meta; у страницы Facebook он может отличаться от автора). Карточка —
    // у обеих переписок, а контекст «бот спросил о цели по номеру из комментария» — в переписке адресата: там и придёт ответ,
    // и туда же отметка Meta (mid) — эхо своего сообщения не примется за ответ сотрудника (ревью 1b, №5).
    const recipientId = "recipientId" in dm ? dm.recipientId : null;
    const separate = !!recipientId && recipientId !== row.authorId;
    await recordPrivateReply(row, dmText, separate ? null : dm.mid ?? null, account.id, accountGuess, capture.recordedInHistory);
    if (separate && capture.clientId) {
      await bindCommentPhoneRecipient(row, recipientId!, capture.clientId, account.id, accountGuess, { dmText, mid: dm.mid ?? null });
    }
  } else if (capture.clientId) {
    // Разговора не будет — карточка сразу в раздачу, агенту пометка.
    const why = NO_DM_NOTE[dm.note ?? ""] ?? (dm.note === "dm_already" ? "" : "личное не ушло");
    if (why) await releaseCommentPhoneHold(capture.clientId, `Номер из комментария: боту не удалось написать в личные (${why}), позвоните и узнайте, что нужно.`,
      null, true);
  }
  return finishCommentPhone(row, { dm: { ...dm, text: dm.sent ? dmText : undefined }, language, leakSafe, account, commentBlocked,
    clientId: capture.clientId ?? null });
}

/**
 * Только заявка с пометкой: ни личного, ни ответа под постом, ни скрытия (бот на канале выключен или рубильник разговора
 * выключен). Instagram/Facebook — в досье автора (карточка сразу в раздачу), YouTube — прямым приёмом.
 */
async function leadOnlyCommentPhone(row: QueuedComment, account: { id: string | null }, accountGuess: boolean,
  why: string): Promise<keyof CommentRunStats | null> {
  const note = `Номер из комментария: ${why} — бот человеку не писал, позвоните и узнайте, что нужно.`;
  let outcome: string;
  if (row.channel === "INSTAGRAM" || row.channel === "FACEBOOK") {
    try {
      const scope = await commentAuthorScope(row, account.id);
      const conversationId = await ensureConversationId(row.channel as MessengerChannel, row.authorId, row.authorName ?? undefined,
        scope.accountId, accountGuess, scope.transport);
      const capture = await captureCommentPhoneIntoConversation(row, conversationId, { dmTexts: PHONE_DM_TEXTS });
      outcome = capture.outcome;
      if (capture.outcome === "accepted" && capture.clientId) await releaseCommentPhoneHold(capture.clientId, note, null, true);
    } catch {
      outcome = await createLeadFromCommentPhone({ ...row, channel: row.channel as "INSTAGRAM" | "FACEBOOK" }, note);
    }
  } else if (row.channel === "YOUTUBE") {
    outcome = await createLeadFromCommentPhone({ ...row, channel: "YOUTUBE" }, note);
  } else return null;
  if (outcome !== "accepted" && outcome !== "already") return null;
  await finish(row.id, { status: "SKIPPED", note: `comment_phone: только заявка (${why})`.slice(0, 200) });
  return "skipped";
}

/**
 * Тумблер разговора ВЫКЛ (ревью #283, Б2): только карточка с пометкой — без finish, без сообщений и скрытия; разбор
 * комментария идёт дальше прежним путём. true — комментарий лёг в переписку приёмом. Не бросает.
 */
async function captureCommentPhoneCardOnly(row: QueuedComment, account: { id: string | null }, accountGuess: boolean):
  Promise<{ recorded: boolean; taken: boolean }> {
  const note = "Номер из комментария: бот человеку в личные не писал (разговор по номеру выключен) — позвоните и узнайте, что нужно.";
  try {
    if (row.channel === "INSTAGRAM" || row.channel === "FACEBOOK") {
      const scope = await commentAuthorScope(row, account.id);
      const conversationId = await ensureConversationId(row.channel as MessengerChannel, row.authorId, row.authorName ?? undefined,
        scope.accountId, accountGuess, scope.transport);
      const capture = await captureCommentPhoneIntoConversation(row, conversationId, { dmTexts: PHONE_DM_TEXTS });
      if (capture.outcome === "accepted" && capture.clientId) await releaseCommentPhoneHold(capture.clientId, note, null, true);
      return { recorded: capture.recordedInHistory,
        taken: (capture.outcome === "accepted" || capture.outcome === "already") && !!capture.clientId };
    }
    if (row.channel === "YOUTUBE") {
      const outcome = await createLeadFromCommentPhone({ ...row, channel: "YOUTUBE" }, note);
      return { recorded: false, taken: outcome === "accepted" || outcome === "already" };
    }
  } catch (err) {
    void logSystemError("meta", `[alarm] Номер в комментарии ${row.commentId}: заявка не оформлена: ${describeError(err)}`);
  }
  return { recorded: false, taken: false };
}

/**
 * Бот на канале выключен (bot_off): номер из комментария всё равно становится заявкой — без сообщений и скрытия
 * (ревью 1b, №6). true — комментарий закрыт этой дверью, иначе вызывающий закрывает его как bot_off.
 */
export async function captureCommentPhoneWhileBotOff(row: QueuedComment): Promise<boolean> {
  if (!clientPhonesOf(row.text).length) return false;
  if (!(await loadCommentPhoneLead())) return false; // рубильник заявки ВЫКЛ — комментарий закрывается bot_off, как до #283
  try {
    const account = row.channel === "YOUTUBE" ? { id: null as string | null, certain: true }
      : await resolveIncomingAccount(row.channel, row.accountExternalId ?? undefined);
    const accountGuess = "certain" in account && account.certain === false;
    return (await handleCommentPhone(row, { id: account.id }, accountGuess, (t) => t, "lead_only")) !== null;
  } catch (err) {
    void logSystemError("meta", `[alarm] Номер в комментарии ${row.commentId} при выключенном боте: заявка не оформлена: ${describeError(err)}`);
    return false;
  }
}

/**
 * ПРИЁМ ПРИ ВЫКЛЮЧЕННОМ БОТЕ (второе ревью 1b, №1): строки, которые приём сразу закрыл `SKIPPED bot_off`
 * (commentsQueue.ts — Instagram/Facebook, customerPublicCommentStore.ts — полоса ядра), проходят дверь номера в режиме
 * «только карточка»: без текстов и скрытия. Одна функция на оба приёма. Не бросает; зовётся в фоне после записи.
 */
export async function captureBotOffCommentPhones(commentIds: readonly string[]): Promise<number> {
  if (!commentIds.length) return 0;
  if (!(await loadCommentPhoneLead())) return 0; // рубильник заявки ВЫКЛ — как до #283
  let captured = 0;
  try {
    const rows = await prisma.instagramComment.findMany({ where: { commentId: { in: [...commentIds] }, status: "SKIPPED", note: "bot_off" },
      take: 200 });
    for (const row of rows) {
      if (!clientPhonesOf(row.text).length) continue;
      if (await captureCommentPhoneWhileBotOff(row as QueuedComment)) captured++;
    }
  } catch (err) {
    void logSystemError("meta", `[alarm] Номера из комментариев при выключенном боте не разобраны: ${describeError(err)}`);
  }
  return captured;
}

onBotOffCommentsStored(captureBotOffCommentPhones);

/** Личное ушло — публичного ответа нет; не ушло — короткий публичный ответ (по очереди). Затем скрыть. */
async function finishCommentPhone(
  row: QueuedComment,
  input: { dm: { sent: boolean; note?: string; text?: string }; language: "ru" | "tg"; leakSafe: (t: string) => string;
    account: { id: string | null; token?: string }; commentBlocked: boolean; clientId?: string | null; hide?: () => Promise<void>;
    /** Ведёт свой агент: публичного «агент свяжется» не нужно. */
    noPublicReply?: boolean }
): Promise<keyof CommentRunStats> {
  let replyText: string | null = null;
  // Аккаунту запрещены и комментарии — только заявка (уже в раздаче), ни ответа, ни скрытия.
  if (!input.dm.sent && !input.commentBlocked && input.dm.note !== "dm_already" && !input.noPublicReply) {
    const turn = await prisma.instagramComment.count({ where: { channel: row.channel, note: { startsWith: "comment_phone" }, replyText: { not: null } } })
      .catch(() => 0);
    replyText = input.leakSafe(commentPhonePublicReply(input.language, turn));
    // Ответ и скрытие уходят вместе сроком паузы: скрыть раньше ответа нельзя — ответ под скрытым комментарием не гарантирован.
    if (await schedulePacedReply(row, replyText, { kind: "phone", dmSent: input.dm.sent, dmNote: input.dm.note ?? null,
      clientId: input.clientId ?? null, commentBlocked: input.commentBlocked },
    input.dm.sent ? { dmSentAt: new Date(), dmText: input.dm.text ?? null } : {})) return "skipped";
  }
  return commentPhonePublicTail(row, { replyText, dmSent: input.dm.sent, dmNote: input.dm.note ?? null, dmText: input.dm.text ?? null,
    clientId: input.clientId ?? null, commentBlocked: input.commentBlocked, token: input.account.token, hide: input.hide });
}

/** Хвост ответа на номер в комментарии: публичный ответ (если есть), скрытие, итог. Сразу или сроком паузы (publishPacedReply). */
async function commentPhonePublicTail(
  row: QueuedComment,
  t: { replyText: string | null; dmSent: boolean; dmNote: string | null; dmText?: string | null; clientId: string | null;
    commentBlocked: boolean; token?: string; hide?: () => Promise<void> }
): Promise<keyof CommentRunStats> {
  let replyText = t.replyText, replyCommentId: string | null = null;
  if (replyText) {
    replyCommentId = await postCommentReply(row, replyText, t.token).catch((err) => {
      void logSystemError("meta", `Номер из комментария ${row.commentId}: публичный ответ не ушёл: ${describeError(err)}`, { silent: true });
      return null;
    });
    if (!replyCommentId) replyText = null;
  }
  let hidden = false, hideNote = "";
  if (!t.commentBlocked) {
    // YouTube — «на проверку» (holdYouTubeCommentForReview), как у прямого пути handleCommentPhone; Meta — скрытие.
    const hide = t.hide ?? (row.channel === "YOUTUBE" ? () => holdYouTubeCommentForReview(row.commentId)
      : () => hideComment(row.channel as MessengerChannel, row.commentId, t.token));
    const result = await moderateOrNote(row, "hide", hide, true);
    hidden = result.outcome === "accepted";
    if (!hidden) {
      hideNote = moderationFailureNote(result);
      if (t.clientId) {
        await logTimeline({ clientId: t.clientId, type: "SYSTEM", actor: { kind: "system", source: "comment-phone" },
          notes: `Комментарий с номером не удалось скрыть (${hideNote}) — он виден под постом.` }).catch(() => {});
      }
    }
  } else hideNote = "аккаунту временно запрещены комментарии";
  const note = `comment_phone: ${t.dmSent ? "личное ушло" : `личного нет (${t.dmNote ?? "—"})`}` +
    `${replyText ? "; публичный ответ" : ""}; ${hidden ? "скрыт" : `не скрыт: ${hideNote}`}`;
  await finish(row.id, {
    status: hidden ? "HIDDEN" : replyText ? "REPLIED" : "SKIPPED",
    note: note.slice(0, 200),
    ...(hidden ? { hiddenAt: new Date() } : {}),
    // Отложенный ответ, который так и не ушёл, не должен остаться в строке как «ответ бота».
    ...(replyText ? { replyText, replyCommentId, repliedAt: new Date() } : t.replyText ? { replyText: null } : {}),
    ...(t.dmSent && t.dmText !== undefined ? { dmSentAt: new Date(), dmText: t.dmText } : {}),
  });
  return hidden ? "hidden" : replyText ? "replied" : "skipped";
}

/**
 * Адрес ответа в личных (recipient_id) ≠ автор комментария: его переписка — к той же карточке, с контекстом (комментарий и
 * вопрос бота о цели), чтобы бот в личке не начинал разговор заново. Не бросает.
 */
async function bindCommentPhoneRecipient(row: QueuedComment, recipientId: string, clientId: string, accountId: string | null,
  accountGuess: boolean, dm: { dmText: string; mid: string | null }): Promise<void> {
  try {
    const scope = await commentAuthorScope({ ...row, authorId: recipientId }, accountId);
    const id = await ensureConversationId(row.channel as MessengerChannel, recipientId, row.authorName ?? undefined, scope.accountId,
      accountGuess, scope.transport);
    await prisma.botConversation.updateMany({ where: { id, clientId: null }, data: { clientId } });
    await appendConversationMessages(id, [
      { role: "user", content: `${COMMENT_HISTORY_PREFIX}${row.text}` },
      { role: "assistant", content: dm.dmText, by: { kind: "bot" }, ...(dm.mid ? { mid: dm.mid } : {}) },
    ]);
  } catch (err) {
    void logSystemError("meta", `Номер из комментария ${row.commentId}: переписка адресата личного не привязана к карточке: ${describeError(err)}`,
      { silent: true });
  }
}

/**
 * Личное по комментарию — в переписку CRM, тем же приёмом, что у воронки.
 *
 * mid отправленного кладём в реплику: без него ЭТО ЖЕ сообщение, вернувшееся
 * эхом Meta, неотличимо от ручного ответа сотрудника — вебхук дописал бы вторую
 * копию и поставил бота на паузу (разбор 17.08.2026, messengers/outgoingMids.ts).
 *
 * Отказ записи не отменяет уже отправленное личное: оно у человека, и ронять из-за
 * этого разбор комментария нельзя. Причина — в журнал, молчать тут нечестно.
 */
async function recordPrivateReply(
  row: QueuedComment,
  text: string,
  mid: string | null,
  accountId?: string | null,
  accountGuess = false,
  /** Комментарий уже лёг в переписку (приём заявки по номеру из него): второй раз не пишем. */
  commentAlreadyRecorded = false
): Promise<void> {
  // YouTube сюда не доходит (личных сообщений там нет вовсе, см. maybeSendPrivateReply),
  // но проверка стоит явно: переписки этого канала в BotConversation не бывает.
  if (row.channel !== "INSTAGRAM" && row.channel !== "FACEBOOK") return;
  try {
    const scope = await commentAuthorScope(row, accountId);
    const conversationId = await ensureConversationId(
      row.channel,
      row.authorId,
      row.authorName ?? undefined,
      scope.accountId,
      accountGuess,
      scope.transport
    );
    // Сам комментарий — тоже в переписку, как в recordOwnerConversation
    // (02.10.2026): без него бот в директе не знал, о чём человек спросил под
    // постом, и на его «ҳа» снова спрашивал, что он ищет и какой номер.
    await appendConversationMessages(conversationId, [
      ...(commentAlreadyRecorded ? [] : [{ role: "user" as const, content: `${COMMENT_HISTORY_PREFIX}${row.text}` }]),
      { role: "assistant", content: text, by: { kind: "bot" }, ...(mid ? { mid } : {}) },
    ]);
  } catch (err) {
    void logSystemError("meta", `Личное по комментарию ${row.commentId} не записано в переписку: ${describeError(err)}`);
  }
}

/** Один шаг записи итога — чтобы шесть исходов не расползлись шестью разными
 *  наборами полей. */
async function finish(id: string, data: Record<string, unknown>): Promise<void> {
  // «Голос рынка» (03.10.2026): итог записывается во многих ветках, и часть ранних
  // выходов (повтор, спам, воронка, лимит ИИ) идёт ДО поиска объекта — propertyId
  // оставался пустым, и комментарий выпадал из картины по объекту. Для конечных
  // статусов добираем объект дешёвым путём по своей базе (без обращений к Meta);
  // уже найденный объект не трогаем. Сбой добора разбор не роняет.
  if (data.propertyId === undefined && typeof data.status === "string" && !TRANSIENT_STATUSES.has(data.status)) {
    const propertyId = await propertyIdForStoredComment(id);
    if (propertyId) data = { ...data, propertyId };
  }
  await prisma.instagramComment.update({ where: { id }, data });
}

/** Статусы «ещё в работе»: итога по комментарию нет, объект добирать рано. */
const TRANSIENT_STATUSES = new Set(["PENDING", "WORKING"]);

/**
 * КОНКУРЕНТ ПОД НАШИМ ПОСТОМ — РЕКЛАМА УДАЛЕНА, НОМЕР ОСТАЁТСЯ СЛЕДОМ
 * (владелец 05.09.2026).
 *
 * Комментарий уходит безвозвратно (см. deleteComment), но риелторы, рекламируя
 * свою квартиру, почти всегда сами пишут номер в тексте — это чей-то реальный
 * контакт на рынке недвижимости, просто не клиент, а конкурент. Заводим
 * карточку тем же путём, что и все автоматические лиды (createLeadFromChannel),
 * с kind=OTHER: она попадёт в «Прочие обращения» (видна только руководству,
 * агентам не раздаётся — см. enum ClientKind в schema.prisma) и толкнёт пуш
 * тем, у кого есть право otherInquiries.view, — без единой новой строчки кода
 * уведомлений, это уже делает сам createLeadFromChannel.
 *
 * БЕЗ НОМЕРА КАРТОЧКУ НЕ ЗАВОДИМ И НИКОГО НЕ УВЕДОМЛЯЕМ (явное решение
 * владельца 05.09.2026): Client.phone обязателен и уникален, выдуманный номер
 * подставлять нельзя, а обычного удаления комментария в этом случае достаточно.
 */
/** Экспортирована для Telegram-обсуждения (messengers/telegramGroupComments.ts):
 *  тот же номер из того же объявления обязан лечь в ту же карточку одинаково на
 *  всех площадках, а не второй, слегка другой копией. */
export async function createLeadFromCompetitorAd(
  row: Pick<QueuedComment, "channel" | "authorName" | "text" | "commentId">,
  kind: "OTHER" | "SELLER" = "OTHER"
): Promise<void> {
  const phones = extractAllPhones(row.text);
  if (phones.length === 0) return;
  /**
   * НОМЕР УЖЕ ЕСТЬ В БАЗЕ — ЭТО НЕ ОБРАЩЕНИЕ КЛИЕНТА (23.09.2026, разбор
   * раздачи, пункт 23). Через createLeadFromChannel номер знакомой карточки
   * запускал всю логику «клиент вернулся»: «Отложенного» досрочно в работу,
   * «Потерянного» в новые, неактивному предложение вернуть, пуш агенту «Ваш
   * клиент снова обратился», а непринятый лид покупателя переводил в «Прочее»
   * и снимал с агента. Клиент при этом ничего не писал нам — он (часто
   * риелтор, который у нас же и покупает) дал рекламу под нашим постом.
   * Оставляем только строку в хронологии, ничего не меняя в карточке.
   */
  const [known] = await findPhoneOwners(phones, { includeDeleted: true, limit: 1 });
  if (known) {
    if (!known.deletedAt) {
      await logTimeline({
        clientId: known.id,
        actor: { kind: "system", source: "ig-comment-spam", subjectAgentId: known.assignedAgentId ?? null },
        type: "SYSTEM",
        notes: `Номер клиента встретился в ${kind === "SELLER" ? "объявлении о продаже" : "рекламном комментарии"} под нашим постом: «${row.text.slice(0, 300)}»`,
      }).catch((err) =>
        logSystemError("meta", `Рекламный комментарий ${row.commentId}: запись в хронологию не сделана: ${describeError(err)}`)
      );
    }
    return;
  }
  const source: ClientSource =
    row.channel === "FACEBOOK" ? "FACEBOOK" : row.channel === "TELEGRAM" ? "TELEGRAM" : "INSTAGRAM";
  // Агенту — сразу и подходящие покупатели (номера карточек, без имён): звонит он
  // собственнику уже зная, что предложить (владелец 24.09.2026).
  const buyers =
    kind === "SELLER" ? await matchBuyersForListing(row.text).catch(() => null) : null;
  const where =
    row.channel === "YOUTUBE"
      ? "YouTube"
      : row.channel === "FACEBOOK"
        ? "Facebook"
        : row.channel === "TELEGRAM"
          ? "Telegram"
          : "Instagram";
  await createLeadFromChannel({
    fullName: row.authorName ? `@${row.authorName}` : `Комментатор ${where}`,
    phone: phones[0],
    extraPhones: phones.slice(1),
    source,
    kind,
    requirementsNotes:
      kind === "SELLER"
        ? `Продаёт свою недвижимость: выложил объявление в комментарии под нашим постом (${where}). ` +
          `Написать ему в личку отсюда нельзя — позвонить и предложить продать через нас: «${row.text.slice(0, 500)}»` +
          (buyers ? `\n${describeBuyerMatch(buyers)}` : "")
        : `Рекламный комментарий под нашим постом (реклама чужой недвижимости): «${row.text.slice(0, 500)}»`,
    socialUsername: row.authorName ?? undefined,
    socialChannel: row.channel,
  });
}

/**
 * «Бот не знает» — зовём человека. Получатели по праву, а не по роли: право
 * «Сообщения» есть у директора и администратора, и именно они разбирают
 * переписку (см. lib/recipients.ts).
 */
async function escalate(row: QueuedComment, reason?: string): Promise<void> {
  try {
    const recipients = await findAgentsWithPermission("messages.view");
    const author = row.authorName ? `@${row.authorName}` : "Подписчик";
    const body = `${author}: «${row.text.slice(0, 120)}»${reason ? ` — ${reason.slice(0, 120)}` : ""}`;
    // Один запрос на всех получателей разом вместо sendPushToAgent на каждого
    // (N+1: столько запросов на подписки/тихие часы, сколько получателей права
    // messages.view), 22.09.2026.
    await sendPushToAgents(recipients, {
      title: "💬 Instagram: бот не знает ответа",
      body,
      url: "/messages",
      // Тег по комментарию: повторная попытка не должна давать второе
      // уведомление о том же самом.
      tag: `ig-comment-${row.commentId}`,
    });
  } catch (err) {
    void logSystemError("meta", `Эскалация по комментарию ${row.commentId} не отправлена: ${describeError(err)}`);
  }
}

/** Отказ обработки: пробуем ещё раз, а после трёх попыток зовём человека —
 *  бесконечные повторы молча съели бы комментарий. */
/** Ошибка «поставщик ИИ недоступен» — у неё свой, терпеливый путь повторов. */
class AiUnavailableError extends Error {}


/**
 * Комментарий правда удалён, или площадка отказала по другой причине (02.10.2026)?
 *
 * Текст «does not exist, cannot be loaded due to missing permissions, or does not
 * support this operation» Meta отдаёт ОДИН И ТОТ ЖЕ и на удалённый комментарий, и на
 * нехватку прав, и на неверный адрес. Всё это молча закрывалось как «удалён», и
 * ни отказ скрытия на Facebook без права pages_manage_engagement, ни ответ не по
 * тому адресу не доходили до «Здоровья системы». Спрашиваем сам комментарий:
 * читается — значит он жив, и это настоящая ошибка.
 */
/**
 * «Комментарий ещё жив?» — false ТОЛЬКО когда площадка сама ответила «такого объекта нет» (400/404 с кодом 100/33 или
 * текстом «does not exist»). Любой другой отказ — мёртвый ключ (401/190 после смены пароля), права, сеть, тайм-аут —
 * это «не знаем», и комментарий НЕ закрывается как удалённый (16.12.2026: прежде `res.ok` превращал каждый отказ
 * ключа в «удалён», и живые вопросы клиентов хоронились без ответа).
 */
export async function commentStillExists(row: Pick<QueuedComment, "channel" | "commentId">, tokenOverride?: string): Promise<boolean> {
  if (row.channel !== "INSTAGRAM" && row.channel !== "FACEBOOK") return false;
  try {
    const path = `/${encodeURIComponent(row.commentId)}?fields=id`;
    const { url, token } = await commentApi(row.channel as MessengerChannel, path, tokenOverride);
    // Instagram — путём аккаунта (через Страницу, если он отвечает через неё; 16.12.2026).
    const req = row.channel === "INSTAGRAM" ? await instagramReadRequest(`/${GRAPH_VERSION}${path}`, token) : instagramRequest(url, token);
    const res = await fetchWithRetry(req.url, { headers: req.headers });
    if (res.ok) return true;
    return !graphSaysObjectMissing(res.status, await res.text().catch(() => ""));
  } catch {
    return true;
  }
}

function graphSaysObjectMissing(status: number, text: string): boolean {
  if (status !== 400 && status !== 404) return false;
  try {
    const error = (JSON.parse(text) as { error?: { code?: number; error_subcode?: number; message?: string } }).error;
    if (!error) return status === 404;
    return error.code === 100 && error.error_subcode === 33 || /does not exist/i.test(error.message ?? "");
  } catch {
    return status === 404;
  }
}

/**
 * Скрыть или удалить, а отказ площадки записать, не обрывая ход (02.10.2026).
 * Без этого не удавшееся скрытие обрывало обработку ДО заведения карточки:
 * собственник не получал письма, номер из рекламы не ложился в «Прочее».
 * Возвращает подтверждение конкретной модерации; unknown не равен отказу или успеху.
 */
async function moderateOrNote(
  row: QueuedComment,
  action: "hide" | "delete",
  run: () => Promise<void>,
  /** Без тревоги директору — только строка журнала (номер из комментария: заявка уже есть, 18.11.2026). */
  quiet = false
): Promise<ModerationOutcome> {
  const provider = row.channel as ModerationProvider;
  const effect = provider === "YOUTUBE" ? "reject" : action;
  try {
    await run();
    return { provider, effect, outcome: "accepted", reason: "provider_confirmed" };
  } catch (err) {
    const result = moderationErrorOutcome(provider, effect, err);
    void logSystemError(
      provider === "YOUTUBE" ? "youtube" : "meta",
      `Площадка не подтвердила модерацию комментария ${row.channel} ${row.commentId}: ${result.outcome}/${result.reason}. ` +
        `Независимая обработка обращения продолжается; проверьте комментарий на площадке.`,
      { dedupKey: `comment-moderation:${row.channel}:${action}`, ...(quiet ? { silent: true } : {}) }
    );
    return result;
  }
}

async function finishModeration(
  row: QueuedComment, result: ModerationOutcome, reason: string, propertyId?: string
): Promise<keyof CommentRunStats> {
  if (result.outcome !== "accepted") {
    await finish(row.id, { status: result.outcome === "gone" ? "FAILED" : "SKIPPED",
      note: `${reason}; ${moderationFailureNote(result)}`.slice(0, 200), propertyId });
    return "skipped";
  }
  const deleted = result.effect === "delete";
  await finish(row.id, { status: deleted ? "DELETED" : "HIDDEN", hiddenAt: new Date(),
    note: moderationAcceptedNote(result, reason), propertyId });
  return deleted ? "deleted" : "hidden";
}

/**
 * ОЧЕРЕДЬ КОММЕНТАРИЕВ БЕЗ АККАУНТОВ С ОТМЕТКОЙ «ДОСТУП ПОТЕРЯН» (ревью #432). Выборка берёт BATCH_LIMIT в минуту по самым
 * давним replyDueAt; отложенные комментарии брошенного аккаунта (Arvan) иначе набирались бы сотнями и забивали выборку —
 * вставала бы очередь всех аккаунтов (Royal Home, Facebook). Поэтому:
 *  - такие комментарии исключаются В ЗАПРОСЕ (а не пропуском после выборки);
 *  - ждут не дольше ACCESS_LOST_MAX_WAIT_MS от появления: старше — закрываются «access_lost» без пуша (публичный ответ
 *    через трое суток уже не к месту, личное Meta разрешает 7 суток, а ключ могут не заменить никогда).
 * Отметку снимут («Заменить маркер», проба) — оставшиеся комментарии разберутся обычным порядком.
 */
export const ACCESS_LOST_MAX_WAIT_MS = 3 * 24 * 60 * 60 * 1000;

export async function selectDueComments(now: Date = new Date()): Promise<QueuedComment[]> {
  const marked = await prisma.messengerAccount.findMany({
    where: { channel: "INSTAGRAM", accessLostAt: { not: null } },
    select: { id: true, externalId: true, extraExternalIds: true },
  }).catch(() => [] as { id: string; externalId: string; extraExternalIds: string[] }[]);
  // Проба без входящих (ревью #432): очередь крутится каждую минуту, поэтому здесь же — дешёвый GET /me не чаще раза в
  // 30 минут на аккаунт. Ключ ожил — отметка снята, комментарии аккаунта разбираются в этом же проходе.
  const lost: typeof marked = [];
  for (const account of marked) if (await stillLostAfterProbe(account.id, now.getTime())) lost.push(account);
  const lostIds = [...new Set(lost.flatMap((a) => [a.externalId, ...a.extraExternalIds]).filter(Boolean))];
  if (lostIds.length) {
    const closed = await prisma.instagramComment.updateMany({
      where: { channel: "INSTAGRAM", accountExternalId: { in: lostIds }, status: "PENDING",
        createdAt: { lt: new Date(now.getTime() - ACCESS_LOST_MAX_WAIT_MS) } },
      data: { status: "SKIPPED", note: "access_lost" },
    }).catch(() => ({ count: 0 }));
    if (closed.count > 0) console.warn(`[comments] ${closed.count} комментариев аккаунта без доступа закрыты «access_lost» (ждали дольше 3 суток)`);
  }
  // Ответ под пост застрял (часть UNKNOWN или SUPPRESSED), строка WORKING полчаса без движения — финал и человек,
  // без хода модели и без второго ответа (охота 22.12.2026).
  await finishStuckPublicReplies(new Date(now.getTime() - STUCK_REPLY_FINAL_MS)).catch((err) => {
    void logSystemError("meta", `Застрявшие ответы под постами не закрыты: ${describeError(err)}`, { dedupKey: "comments-stuck-reply-finish" });
  });
  // WORKING with no attempts left is never selected below: close it for a human instead of losing it (09.12.2026).
  await finishExhaustedComments(new Date(now.getTime() - STUCK_AFTER_MS), AI_DOWN_MAX_ATTEMPTS).catch((err) => {
    void logSystemError("meta", `Застрявшие комментарии не закрыты: ${describeError(err)}`, { dedupKey: "comments-exhausted-finish" });
  });
  return (await prisma.instagramComment.findMany({
    where: {
      OR: [
        { status: "PENDING", replyDueAt: { lte: now } },
        // Потолок попыток здесь — БОЛЬШИЙ из двух (ИИ-недоступность терпит 12):
        // застрявший в WORKING комментарий с пятой попыткой ИИ-сбоя всё ещё наш.
        { status: "WORKING", updatedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) }, attempts: { lt: AI_DOWN_MAX_ATTEMPTS } },
      ],
      // NOT IN через явное OR: у accountExternalId бывает NULL, а NOT (x IN …) по NULL в SQL отбросил бы и такие строки.
      ...(lostIds.length ? { AND: [{ OR: [
        { channel: { not: "INSTAGRAM" } }, { accountExternalId: null }, { accountExternalId: { notIn: lostIds } },
      ] }] } : {}),
    },
    orderBy: { replyDueAt: "asc" },
    take: BATCH_LIMIT,
  })) as QueuedComment[];
}

/** Пока доступ к аккаунту потерян, комментарий ждёт: снова PENDING через полчаса, захват попытку не тратит. */
const ACCESS_LOST_RECHECK_MS = 30 * 60 * 1000;
async function parkCommentWhileAccessLost(row: QueuedComment, accountId: string): Promise<void> {
  await noteInstagramWorkHeld(accountId, "разбор комментариев");
  await finish(row.id, { status: "PENDING", attempts: row.attempts, replyDueAt: new Date(Date.now() + ACCESS_LOST_RECHECK_MS) });
}

const COMMENT_CHANNEL_LABEL: Record<string, string> = { INSTAGRAM: "Instagram", FACEBOOK: "Facebook", YOUTUBE: "YouTube" };

async function failComment(row: QueuedComment, err: unknown): Promise<void> {
  // Доступ к аккаунту Instagram потерян посреди разбора (отметку поставил этот же или соседний вызов): строку не пишем,
  // попытку не тратим — ждём ключа (lib/instagramAccountAccess.ts).
  if (isInstagramAccessLostError(err)) {
    await parkCommentWhileAccessLost(row, err.accountId);
    return;
  }
  if (isCommentGone(err) && !(await commentStillExists(row))) {
    // В журнал ошибок не пишем и человека не зовём: отвечать физически некуда.
    console.warn(`[comments] Комментарий ${row.commentId} удалён или недоступен — закрыт без ответа`);
    await finish(row.id, { status: "FAILED", note: "gone", ...unpublishedPacedReply(row) });
    return;
  }
  // Подпись по каналу записи (16.12.2026): очередь общая для Instagram, Facebook и YouTube, а журнал всё называл «Instagram».
  void logSystemError(row.channel === "YOUTUBE" ? "youtube" : "meta",
    `Комментарий ${COMMENT_CHANNEL_LABEL[row.channel] ?? row.channel} ${row.commentId} не обработан: ${describeError(err)}`);
  // attempts уже увеличен при захвате, а в row лежит значение до него.
  const attempts = row.attempts + 1;

  /**
   * ИИ недоступен — комментарий НЕ хоронится (владелец 16.08.2026: «вопросы не
   * должны исчезать, бот пусть позже, но ответит»). Пауза растёт: 5м, 10м, 20м,
   * 40м, 80м, дальше по 4 часа — итого больше суток терпения. Повторы
   * продолжаются: кто успел первым, тот и ответил. Окно личного ответа Meta —
   * 7 суток, публичного — без срока, так что поздний ответ доставится.
   *
   * ОТДЕЛЬНЫЙ PUSH СЮДА БОЛЬШЕ НЕ ШЛЁМ (владелец 30.08.2026: «отключи, что у ИИ
   * типа нет ответа — думаю не надо такого»). Это ТЕХНИЧЕСКИЙ отказ модели, а не
   * решение бота передать реальный вопрос клиента человеку (см. ниже случай
   * `decision.action === "escalate"` — тот push остаётся: там модель сама решила,
   * что вопрос про документы/рассрочку/сделку ей не по силам, и это не сбой).
   * 15.11.2026 ВЛАДЕЛЕЦ ЭТО РЕШЕНИЕ ОТМЕНИЛ (В2: «комментарии, на которые ИИ
   * технически не смог ответить, теперь тоже уходят человеку»). Пуш по-прежнему
   * не шлётся отсюда на каждый комментарий: человека зовёт сторож
   * lib/commentWaitingAlert.ts одной сводкой за тик — и по финалу ai_down, и
   * раньше, если комментарий висит без ответа дольше 30 минут.
   * Директор всё равно узнаёт немедленно через logSystemError выше по функции
   * (source "meta", единый канал «Здоровье системы» — 20.08.2026).
   */
  // Временный отказ YouTube (5xx, processingFailure, квота) — та же терпеливая лесенка, что при недоступном ИИ (16.12.2026):
  // раньше он шёл общим путём «3 попытки по 5 минут» и комментарий закрывался no_answer, пока YouTube ещё не ожил.
  const providerDown = isYouTubeTransientError(err);
  if (err instanceof AiUnavailableError || providerDown) {
    if (attempts >= AI_DOWN_MAX_ATTEMPTS) {
      await finish(row.id, { status: "FAILED", note: providerDown ? "youtube_down" : "ai_down", ...unpublishedPacedReply(row) });
      return;
    }
    const delayMs = Math.min(RETRY_DELAY_MS * 2 ** (attempts - 1), 4 * 60 * 60 * 1000);
    await finish(row.id, { status: "PENDING", replyDueAt: new Date(Date.now() + delayMs) });
    return;
  }

  if (attempts >= MAX_ATTEMPTS) {
    await finish(row.id, { status: "FAILED", note: "no_answer", ...unpublishedPacedReply(row) });
    return;
  }
  await finish(row.id, { status: "PENDING", replyDueAt: new Date(Date.now() + RETRY_DELAY_MS) });
}

/** P12-backed public wire for the early managed adapter. No legacy fallback,
 * downstream DM, media/funnel action or guessed account is permitted here. */
export async function postManagedPublicCommentReply(
  principal: import("../lib/publicCommentSourceIssuer.js").PublicCommentPrincipal,
  text: string,
  options: { agentRevisionId?: string; publicReadWitness?: import("../lib/customerPublicDelivery.js").PublicCommentReadWitness;
    publicDataWitness?: import("../lib/customerAgentDeliveryEvidence.js").CustomerAgentDeliveryWitness } = {}
): Promise<string> {
  const original = inspectPublicCommentPrincipal(principal);
  if (!original || (original.target.channel !== "INSTAGRAM" && original.target.channel !== "FACEBOOK")) {
    // YT token cache is not installation/epoch-bound yet. Never use its current/default OAuth session as a managed proof.
    throw new PublicReplyHeldError("managed_public_transport_unbound");
  }
  const token = await readPublicCommentMetaToken(principal.installation);
  if (!token) throw new PublicReplyHeldError("public_credentials_changed");
  const target = publicCommentWireTarget(original);
  const store = createCustomerPublicReplyStore({ principal, text, ...options });
  return withCustomerPublicDeliveryTrace(principal, () => sendRecordedPublicReply({ provider: original.target.channel, target,
    expectedSourceRevision: BigInt(original.sourceRevision), text, store,
    send: beforePost => postCommentReplyResponse({ channel: original.target.channel, commentId: original.target.commentId,
      parentId: original.target.parentId }, text, token, beforePost) }));
}
