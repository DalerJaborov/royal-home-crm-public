import { randomUUID } from "node:crypto";
import { customerClaimedContactSchema } from "@royal-home/shared";
import { prisma } from "../db.js";
import { sendPushToAgent, sendPushToAgents } from "../push.js";
import { enqueueBackgroundJob } from "../jobs/enqueue.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { logSystemAudit } from "./audit.js";
import { findPhoneOwners } from "./clientPhones.js";
import { customerLinesSince, isEmptyCustomerMessage } from "./customerContentfulMessage.js";
import { farewellToDeal, isOptOutMessage, optOutReleaseIntent, talksBuyOrSell } from "./customerOptOut.js";
import { customerConversationSettled } from "./customerTurnSettled.js";
import { inspectRecoveredCustomerPendingEnvelope, recoverCustomerPendingEnvelope } from "./customerIngressAuthority.js";
import { clientOwnWords } from "../ai/untrustedContent.js";
import { describeError } from "./describeError.js";
import { dushanbeDateString } from "./dushanbeTime.js";
import { returnAcceptDueFromNow } from "./workingDue.js";
import { loadMustReachSettings } from "./mustReachTask.js";
import { partitionByPermission, findAgentsWithPermission } from "./recipients.js";
import { restoreClientFromTrash } from "./restoreClient.js";
import { logSystemError } from "./systemError.js";
import { logTimeline } from "./timeline.js";

/**
 * КЛИЕНТ ИЗ КОРЗИНЫ НАПИСАЛ СНОВА — ОДНА ДВЕРЬ (24.12.2026, поток P2 охоты на ошибки).
 *
 * Обещание владельцу: «если человек напишет снова, карточка вернётся сама». В новом ядре это не работало (ФАКТ, 24.12):
 * чат, привязанный к карточке из Корзины, получал ответ бота, а карточка лежала в Корзине, и никто не узнавал; номер
 * карточки из Корзины в ДРУГОМ чате давал только строку в системном журнале.
 *
 * Как устроено:
 *  1. ТОТ ЖЕ ЧАТ (личность доказана привязкой `BotConversation.clientId` и подписью Meta). ФАКТ (24.12): ядро
 *     удерживает ЛЮБОЙ ход чата, чья карточка в Корзине (lib/customerPrincipal.ts, `client_deleted`) — бот такому
 *     клиенту не отвечал вовсе, а вернуть карточку после хода и пройти ход заново нельзя: восстановление двигает
 *     ревизию привязки (триггер customer_client_binding_revisions), и принятое сообщение навсегда «устаревает»
 *     (`original_final_stale`, проверка не ослабляется). Поэтому решение — В НАЧАЛЕ хода, до приёма сообщения
 *     (`returnTrashedClientBeforeTurn`, lib/customerDmCoreContext.ts): ни один ход этого чата ответить и так не мог,
 *     ревизию сдвигать безопасно, и ход идёт уже при живой карточке — ответ уходит. Возврат — через ОДНУ дверь
 *     lib/restoreClient.ts (живой дубль, уволенный или замороженный агент, очередь — её правила, второй копии нет).
 *     Запасной путь — задание `customer-trash-return` после хода (сбой в начале хода): ждёт конца хода и отправки
 *     (lib/customerTurnSettled.ts) и возвращает карточку; на это сообщение тогда отвечает агент (ему пуш и задача).
 *     Прежний агент работает — карточка у него и задача «Дозвониться» (lib/mustReach.ts, «вернулся»); нет — раздача и
 *     руководство, как в двери. Другому агенту сама CRM не передаёт (решение владельца 16.09).
 *  2. НЕ возвращаем молча: отказ «не пишите мне» (после него клиент не вернулся к делу); «ок», смайлик, «спасибо», «нет»;
 *     прощание «уже купил»; удалена как не клиент (заявка с такой причиной, «Прочее», анкета кандидата), а сообщение не о
 *     покупке или продаже; тестовая и учебная карточки; наклейка. НЕ возвращаем, но руководству одно уведомление в сутки
 *     на карточку (ревью 24.12): убрана без одобренной заявки, а слов о деле нет («Скидки на рекламу», «вы звонили?»);
 *     «кто это?»; голосовое, фото, видео или файл без текста; причина «дубль» или «ошиблись номером»; CRM уже возвращала
 *     её сама, а человек снова убрал. Работа по карточке завершена или клиент отказался — тоже уведомление. Сообщения
 *     эха, нашего аккаунта и сотрудника до решения не доходят (отсев ядра раньше). Судим всю пачку ещё не принятых
 *     сообщений собеседника, а не одно: иначе «👍» вторым принимался раньше возврата, и без ответа оставались оба.
 *  3. ДРУГОЙ ЧАТ, ТОТ ЖЕ НОМЕР (`noticeOtherChatPhoneMatch`): номер мог назвать чужой человек, поэтому ни возврата, ни
 *     привязки, но человек узнаёт один раз на переписку: карточка в Корзине — руководство; живая карточка — её агент,
 *     если он видит переписки, иначе руководство.
 * Рубильник «Возвращать из Корзины, если клиент написал снова» (`trashReturnOnMessageEnabled`, ВКЛ). Выключен — карточка
 * остаётся в Корзине, руководству уведомление.
 */
export const TRASH_RETURN_JOB = "customer-trash-return";
const NOTICE_CHANNEL = "trash-return-notice";
/** Ход обычно заканчивается за секунды: первая проверка чуть позже, чтобы не ловить его на середине. */
const FIRST_CHECK_DELAY_MS = 15_000;

/** Причины удаления, после которых человек — обычный клиент: любое содержательное сообщение возвращает карточку. */
const CLIENT_DELETE_REASONS: ReadonlySet<string> = new Set(["NO_CONTACT_EVER", "CHANGED_MIND"]);
/** «Дубль» и «ошиблись номером»: этот чат не того человека или не той карточки — решает человек, сама CRM не возвращает. */
const MISMATCH_DELETE_REASONS: ReadonlySet<string> = new Set(["DUPLICATE", "WRONG_NUMBER"]);
/** Заявка на удаление относится к этому удалению, если её одобрили не раньше этого до ухода в Корзину. */
const REQUEST_MATCH_MS = 10 * 60_000;
/** Отметка в журнале действий о самовозврате (по ней узнаём «уже возвращали, а человек снова убрал»). */
const RETURN_AUDIT_REASON = "customer_wrote_again";

/**
 * Как карточку убрали:
 *  - client — одобренная заявка «номер нерабочий» или «передумал»: человек — обычный клиент;
 *  - unknown — без одобренной заявки (руководитель убрал сам, слияние, заготовка звонка): причину не знаем;
 *  - non_client — заявка «не клиент / реклама / аренда / работа / не собственник / объекта нет / другое», «Прочее»,
 *    анкета кандидата;
 *  - mismatch — «дубль» или «ошиблись номером»;
 *  - returned_before — CRM уже возвращала её сама, а человек снова убрал в Корзину;
 *  - test — тестовая карточка.
 */
export type TrashDeleteKind = "client" | "unknown" | "non_client" | "mismatch" | "returned_before" | "test";
/** `ask_*` — карточку не возвращаем, руководству одно уведомление в сутки на карточку: решает человек. */
export type TrashReturnVerdict = "return" | "opt_out" | "empty" | "not_business" | "test_card" |
  "ask_unclear" | "ask_media" | "ask_mismatch" | "ask_returned_before";

/** «Нет», «неа» — ни о чём: молчим. */
const BARE_NO = /^(?:нет|неа|не-а|не|no|nope|нест|не\s+надо)[\s.!)]*$/iu;
/** «Кто это?», «откуда мой номер?» — человек нас не знает: сама CRM не возвращает, руководство решает. */
const WHO_IS_IT = /^(?:(?:здравствуйте|салом|привет|алло)[\s,.!]*)?(?:кто\s+это(?:\s+пишет)?|кто\s+вы|вы\s+кто|кто\s+пишет|откуда\s+(?:у\s+вас\s+)?(?:мой\s+)?номер|шумо\s+к[иӣ]|к[иӣ]\s+[ҳх]астед|ин\s+к[иӣ](?:\s+аст)?|kim\s+siz|who\s+is\s+(?:this|it))[\s?!.)]*$/iu;

/** Вложение без текста: голосовое, фото, видео, файл, пересланный пост. Наклейка и «не поддерживается» — `unknown`, не считаем. */
export type TrashReturnMedia = readonly string[];
const MEANINGFUL_MEDIA: ReadonlySet<string> = new Set(["image", "video", "audio", "document", "share", "link", "ephemeral"]);

/**
 * Вернуть ли карточку по словам клиента после удаления (чистая). Отказ «не пишите мне», после которого клиент не
 * вернулся к делу, — нет. Содержательное — то, что не «ок / спасибо / смайлик / нет», не сам отказ и не прощание с делом.
 * Удалён как не клиент — нужно слово о покупке, продаже или жилье (иначе тишина: это реклама и посторонние). Убран без
 * одобренной заявки — тоже нужно слово о деле, иначе уведомление руководству (ревью 24.12: спам, убранный руководителем
 * сам, возвращался от «Скидки на рекламу»). Дубль, «ошиблись номером», второй возврат, голосовое или фото без слов —
 * только уведомление.
 */
export function trashReturnVerdict(lines: readonly string[], deleted: TrashDeleteKind, media: TrashReturnMedia = []): TrashReturnVerdict {
  if (deleted === "test") return "test_card";
  const words = lines.map(line => line.trim()).filter(Boolean);
  let refused = false;
  for (const line of words) {
    if (isOptOutMessage(line)) refused = true;
    else if (optOutReleaseIntent(line)) refused = false;
  }
  if (refused) return "opt_out";
  const content = words.filter(line => !isEmptyCustomerMessage(line) && !BARE_NO.test(line) && !isOptOutMessage(line) && !farewellToDeal(line));
  if (content.length === 0) {
    const sentMedia = media.some(kind => MEANINGFUL_MEDIA.has(kind));
    return sentMedia && deleted !== "non_client" ? "ask_media" : "empty";
  }
  if (deleted === "mismatch") return "ask_mismatch";
  if (deleted === "returned_before") return "ask_returned_before";
  const business = content.some(talksBuyOrSell);
  if (deleted === "non_client") return business ? "return" : "not_business";
  if (deleted === "unknown") return business ? "return" : "ask_unclear";
  return business || content.some(line => !WHO_IS_IT.test(line)) ? "return" : "ask_unclear";
}

/** Как карточку убрали (см. TrashDeleteKind): причина — в одобренной заявке на удаление; её нет — причину не знаем. */
export async function trashDeleteKind(client: { id: string; kind: string; deletedAt: Date }): Promise<TrashDeleteKind> {
  const request = await prisma.clientDeleteRequest.findFirst({
    where: { clientId: client.id, status: "APPROVED", decidedAt: { gte: new Date(client.deletedAt.getTime() - REQUEST_MATCH_MS) } },
    orderBy: { decidedAt: "desc" },
    select: { reason: true },
  });
  if (request?.reason === "TEST_CARD") return "test";
  const returnedBefore = await prisma.auditLog.count({ where: { action: "RESTORE", entityType: "Client", entityId: client.id,
    createdAt: { lt: client.deletedAt }, meta: { path: ["reason"], equals: RETURN_AUDIT_REASON } } });
  if (returnedBefore) return "returned_before";
  if (request && MISMATCH_DELETE_REASONS.has(request.reason)) return "mismatch";
  if (request && !CLIENT_DELETE_REASONS.has(request.reason)) return "non_client";
  if (client.kind === "OTHER") return "non_client";
  if (await prisma.jobApplication.count({ where: { clientId: client.id } })) return "non_client";
  return request ? "client" : "unknown";
}

/**
 * Из хода ядра (lib/customerDmCoreContext.ts), когда сообщение клиента уже записано в переписку: чат привязан к карточке
 * в Корзине — поставить проверку. Ничего не бросает и ход не задерживает: одна выборка и, редко, одна вставка.
 */
export async function scheduleTrashReturnCheck(conversationId: string): Promise<void> {
  try {
    const row = await prisma.botConversation.findUnique({ where: { id: conversationId },
      select: { client: { select: { deletedAt: true, isTraining: true } } } });
    if (!row?.client?.deletedAt || row.client.isTraining) return;
    await enqueueBackgroundJob({ type: TRASH_RETURN_JOB, payload: { version: 1, conversationId }, maxAttempts: 30,
      dedupeKey: `${TRASH_RETURN_JOB}:${conversationId}`, runAt: new Date(Date.now() + FIRST_CHECK_DELAY_MS) });
  } catch (err) {
    void logSystemError("background-jobs", `Клиент из Корзины написал снова: проверка возврата не поставлена (переписка ${conversationId}): ${describeError(err)}`,
      { dedupKey: `trash-return-schedule:${conversationId}` });
  }
}

type AskVerdict = Extract<TrashReturnVerdict, `ask_${string}`>;
export type TrashReturnOutcome =
  | { status: "restored"; clientId: string; agentId: string | null }
  | { status: "busy" }
  | { status: "skipped"; reason: "conversation_missing" | "not_in_trash" | "training" | "no_new_words" | Exclude<TrashReturnVerdict, "return" | AskVerdict> }
  | { status: "notified"; reason: "switch_off" | "assignment_closed" | "duplicate" | AskVerdict };

/** Что сказать руководству, когда CRM сама карточку не вернула, а человек решить может. */
const ASK_TEXT: Record<AskVerdict, string> = {
  ask_unclear: "По словам не понять, по делу ли он пишет, поэтому CRM карточку сама не вернула: посмотрите переписку и восстановите карточку, если нужно.",
  ask_media: "Прислал голосовое, фото, видео или файл без текста, поэтому CRM карточку сама не вернула: посмотрите переписку и восстановите карточку, если нужно.",
  ask_mismatch: "Карточку убрали как дубль или «ошиблись номером», поэтому CRM её сама не вернула: посмотрите, к какой карточке относится этот чат.",
  ask_returned_before: "CRM уже возвращала эту карточку сама, а её снова убрали в Корзину, поэтому второй раз она сама не вернулась: решите, восстановить ли её.",
};

/** Пачка: соседние ещё не принятые сообщения того же собеседника, пришедшие за это время до и после этого. */
const BATCH_WINDOW_MS = 10 * 60_000;
const BATCH_MAX = 8;

/**
 * Начало хода ядра: сообщение уже прошло отсев (не эхо, не наш аккаунт, не сотрудник), но ещё не принято
 * (lib/customerIngressRecovery.ts, `beforeAccept`). У принятого уже снята ревизия, и возврат сделал бы его «устаревшим».
 * Слова — из серверных конвертов подписанного входа: этого сообщения И соседних ещё не принятых того же собеседника
 * (ревью 24.12, п.5): «👍» вторым сообщением пачки принимался раньше, чем первое возвращало карточку, — и ответа не
 * получало ни одно. Ничего не бросает: сбой — строка в журнал, дальше выручит задание после хода.
 */
export async function returnTrashedClientBeforeTurn(eventKey: string): Promise<TrashReturnOutcome | null> {
  try {
    const ticket = await prisma.customerPropertyIngressTicket.findUnique({ where: { eventKey },
      select: { conversationId: true, endpointScopeId: true, scopeKey: true, receivedAt: true, originCiphertext: true,
        processingState: true, tombstonedAt: true } });
    if (!ticket?.endpointScopeId || ticket.originCiphertext || ticket.tombstonedAt || ticket.processingState === "PLANNED") return null;
    const own = await pendingWords(eventKey, ticket.endpointScopeId);
    if (!own) return null;
    // До приёма билет ещё не привязан к чату: чат — тот, что у этого собеседника в этом пространстве (только чтение).
    const linked = await prisma.botConversation.findFirst({
      where: ticket.conversationId ? { id: ticket.conversationId } : { endpointScopeId: ticket.endpointScopeId, subscriberId: own.peer },
      select: { id: true, client: { select: { deletedAt: true, isTraining: true } } } });
    if (!linked?.client?.deletedAt || linked.client.isTraining) return null;
    const siblings = await prisma.customerPropertyIngressTicket.findMany({
      where: { eventKey: { not: eventKey }, endpointScopeId: ticket.endpointScopeId, scopeKey: ticket.scopeKey, originCiphertext: null,
        tombstonedAt: null, NOT: { processingState: "PLANNED" },
        receivedAt: { gte: new Date(ticket.receivedAt.getTime() - BATCH_WINDOW_MS), lte: new Date(ticket.receivedAt.getTime() + BATCH_WINDOW_MS) } },
      orderBy: { order: "asc" }, take: BATCH_MAX, select: { eventKey: true } });
    const batch = [own];
    for (const sibling of siblings) {
      const words = await pendingWords(sibling.eventKey, ticket.endpointScopeId);
      // Только тот же собеседник и только его собственные сообщения (эхо, реклама, наша карточка — не в счёт).
      if (words && words.peer === own.peer && !words.foreign) batch.push(words);
    }
    return await returnTrashedClientOnMessage(linked.id, { beforeTurn: batch.map(item => item.text),
      media: batch.flatMap(item => item.media) });
  } catch (err) {
    void logSystemError("api", `Клиент из Корзины написал снова: возврат в начале хода не удался, сработает задание после хода: ${describeError(err)}`,
      { dedupKey: "trash-return-before-turn" });
    return null;
  }
}

/** Слова и вложения ещё не принятого сообщения из его серверного конверта (сверка билета и пространства). */
async function pendingWords(eventKey: string, endpointScopeId: string) {
  const pending = await recoverCustomerPendingEnvelope(eventKey);
  const evidence = pending.status === "pending" ? inspectRecoveredCustomerPendingEnvelope(pending.envelope) : null;
  if (!evidence || evidence.eventKey !== eventKey || evidence.verification.endpointScopeId !== endpointScopeId) return null;
  const observations = evidence.payload.observations;
  return { peer: evidence.payload.peer, text: evidence.payload.inputText ?? "", media: evidence.payload.media.map(item => item.kind),
    foreign: observations.providerEcho || observations.referralOnly || !!observations.classifier?.bareTemplateEcho };
}

/**
 * Решение и возврат. `beforeTurn` — слова ещё не принятого сообщения (начало хода): ждать конца хода не нужно, ни один
 * ход этого чата при карточке в Корзине ответить не может. Без него (задание после хода) — ждём конца хода и отправки:
 * "busy", задание повторит. Повтор безопасен (дверь идемпотентна, уведомления — один раз).
 */
export async function returnTrashedClientOnMessage(conversationId: string,
  opts: { beforeTurn?: string[]; media?: TrashReturnMedia; now?: Date } = {}): Promise<TrashReturnOutcome> {
  const beforeTurn = opts.beforeTurn !== undefined;
  const conversation = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: { id: true, clientId: true, messages: true } });
  if (!conversation?.clientId) return { status: "skipped", reason: "conversation_missing" };
  const client = await prisma.client.findUnique({ where: { id: conversation.clientId },
    select: { id: true, shortId: true, fullName: true, kind: true, deletedAt: true, isTraining: true,
      assignmentRefusedAt: true, assignmentCompletedAt: true } });
  if (!client?.deletedAt) return { status: "skipped", reason: "not_in_trash" };
  if (client.isTraining) return { status: "skipped", reason: "training" };
  // Решаем, когда ход закончен: к этому времени видны все сообщения пачки, а не только первое.
  if (!beforeTurn && !(await customerConversationSettled(conversation.id))) return { status: "busy" };
  const fresh = beforeTurn ? null : await prisma.botConversation.findUnique({ where: { id: conversation.id }, select: { messages: true } });
  const lines = [...customerLinesSince(fresh?.messages ?? conversation.messages, client.deletedAt),
    ...(opts.beforeTurn ?? []).map(line => clientOwnWords(line).trim()).filter(Boolean)];
  if (lines.length === 0 && !(opts.media ?? []).length) return { status: "skipped", reason: "no_new_words" };
  const verdict = trashReturnVerdict(lines, await trashDeleteKind({ ...client, deletedAt: client.deletedAt }), opts.media);
  if (verdict.startsWith("ask_")) {
    const ask = verdict as AskVerdict;
    // Одно уведомление в сутки на карточку: человек пишет «кто это?» трижды — руководство узнаёт один раз.
    await notifyManagement(`ask:${client.id}:${dushanbeDateString(opts.now ?? new Date())}`, {
      title: "Клиент из Корзины написал снова",
      body: `${client.fullName}, карточка №${client.shortId} в Корзине, снова написал в тот же чат. ${ASK_TEXT[ask]}`,
      url: `/messages?open=${conversation.id}`,
      tag: `trash-return-${client.id}`,
    });
    return { status: "notified", reason: ask };
  }
  if (verdict !== "return") return { status: "skipped", reason: verdict as Exclude<TrashReturnVerdict, "return" | AskVerdict> };

  const episode = `same:${conversation.id}:${client.deletedAt.toISOString()}`;
  const tell = (why: string) => notifyManagement(episode, {
    title: "Клиент из Корзины написал снова",
    body: `${client.fullName}, карточка №${client.shortId} в Корзине, снова написал в тот же чат. ${why}`,
    url: `/messages?open=${conversation.id}`,
    tag: `trash-return-${client.id}`,
  });
  if (!(await automationSwitchOn("trashReturnOnMessageEnabled").catch(() => true))) {
    await tell("Возврат из Корзины выключен в настройках: посмотрите переписку и восстановите карточку, если нужно.");
    return { status: "notified", reason: "switch_off" };
  }
  // Работа по карточке завершена или клиент отказался: новое сообщение не открывает её само (как у старого пути).
  if (client.assignmentRefusedAt || client.assignmentCompletedAt) {
    await tell("Работа по карточке была закрыта, поэтому CRM её сама не вернула: решите, восстановить ли её.");
    return { status: "notified", reason: "assignment_closed" };
  }

  const result = await restoreClientFromTrash(client.id, null, { cause: "customer_wrote",
    ...(beforeTurn ? {} : { guard: (tx: Parameters<typeof customerConversationSettled>[1]) => customerConversationSettled(conversation.id, tx) }) });
  if (!result.ok) {
    if (result.busy) return { status: "busy" };
    if (result.duplicateOf) {
      await tell(`Его номер уже у живой карточки №${result.duplicateOf.shortId}: свяжите переписку с ней или объедините вручную.`);
      return { status: "notified", reason: "duplicate" };
    }
    const still = await prisma.client.findUnique({ where: { id: client.id }, select: { deletedAt: true } });
    return still?.deletedAt ? { status: "busy" } : { status: "skipped", reason: "not_in_trash" };
  }

  const after = await prisma.client.findUnique({ where: { id: client.id },
    select: { assignedAgentId: true, kind: true, assignedAgent: { select: { isActive: true, frozenAt: true } } } });
  const agentId = after?.assignedAgentId && after.assignedAgent?.isActive && !after.assignedAgent.frozenAt ? after.assignedAgentId : null;
  await logTimeline({ clientId: client.id, actor: { kind: "system", source: "trash-return", subjectAgentId: agentId }, type: "SYSTEM",
    notes: "Клиент из Корзины снова написал в тот же чат. Карточку вернула CRM сама" +
      (agentId ? ", она у прежнего агента." : ", агента у неё нет: она в раздаче.") }).catch(err =>
    void logSystemError("api", `Возврат из Корзины: запись в историю карточки: ${describeError(err)}`, { dedupKey: "trash-return-timeline" }));
  logSystemAudit("RESTORE", "Client", client.id, { by: "system", reason: RETURN_AUDIT_REASON, conversationId: conversation.id });
  if (agentId) {
    await pushSafely(() => sendPushToAgent(agentId, { kind: "lead", title: "♻️ Клиент из Корзины написал снова",
      body: `${client.fullName}: карточка №${client.shortId} снова у вас. Позвоните или ответьте в переписке`,
      url: `/clients/${client.shortId}`, tag: `trash-return-${client.id}` }));
    // Срок принять вернувшегося (как у старого пути возврата, intake.ts): задачу «Связаться», затем руководству. Если
    // открыта задача «Дозвониться», срок не ставим: она сама напоминает и доводит до руководства, вторая задача на того
    // же клиента не нужна (одна задача на клиента, PR 642).
    if (!(await openReturningDuty(client.id, after?.kind ?? client.kind))) {
      await prisma.client.updateMany({ where: { id: client.id, deletedAt: null, assignedAgentId: agentId },
        data: { returnAcceptDueAt: await returnAcceptDueFromNow() } }).catch(err =>
        void logSystemError("api", `Возврат из Корзины: срок принять не поставлен: ${describeError(err)}`, { dedupKey: "trash-return-due" }));
    }
  } else if ((after?.kind ?? client.kind) === "OTHER") {
    // «Прочее» в раздачу не идёт, а дверь зовёт руководство только про очередь: без этой строки о карточке не узнал бы никто.
    await tell("Карточка «Прочее» восстановлена без агента: посмотрите переписку и решите, кому её отдать.");
  }
  return { status: "restored", clientId: client.id, agentId };
}

/** Задача «Дозвониться» как у вернувшегося клиента (правило PR 642): только при включённом правиле, у карточки для агентов. */
async function openReturningDuty(clientId: string, kind: string): Promise<boolean> {
  if (kind === "OTHER") return false;
  try {
    const settings = await loadMustReachSettings();
    if (!settings.enabled || !settings.since) return false;
    const { openMustReachDuty } = await import("./mustReach.js");
    await openMustReachDuty({ clientId, cause: "returning", triggerAt: new Date() });
    return !!(await prisma.mustReachDuty.count({ where: { clientId, status: { not: "closed" } } }));
  } catch (err) {
    void logSystemError("api", `Возврат из Корзины: задача «Дозвониться» не открыта: ${describeError(err)}`, { dedupKey: "trash-return-must-reach" });
    return false;
  }
}

/** Задание сдалось (ход так и не закончился): карточка в Корзине, руководство узнаёт. Один раз на чат и удаление. */
export async function trashReturnGaveUp(conversationId: string): Promise<void> {
  const conversation = await prisma.botConversation.findUnique({ where: { id: conversationId },
    select: { client: { select: { id: true, shortId: true, fullName: true, deletedAt: true, isTraining: true } } } });
  const client = conversation?.client;
  if (!client?.deletedAt || client.isTraining) return;
  await notifyManagement(`same:${conversationId}:${client.deletedAt.toISOString()}`, {
    title: "Клиент из Корзины написал снова",
    body: `${client.fullName}, карточка №${client.shortId} в Корзине, снова написал в тот же чат, а вернуть её сама CRM не смогла. Посмотрите переписку и восстановите карточку, если нужно.`,
    url: `/messages?open=${conversationId}`,
    tag: `trash-return-${client.id}`,
  });
  void logSystemError("background-jobs", `Клиент из Корзины написал снова, карточка не возвращена автоматически (переписка ${conversationId})`,
    { dedupKey: `trash-return-gave-up:${conversationId}` });
}

/**
 * ДРУГОЙ ЧАТ, ТОТ ЖЕ НОМЕР (задание customer-contact-intake, исход phone_collision). Ничего не возвращает и не привязывает.
 * Возвращает id переписки (для строки журнала без номера) и что сделано.
 */
export async function noticeOtherChatPhoneMatch(actionId: string): Promise<{ conversationId: string | null; outcome: "sent" | "already" | "none" }> {
  const action = await prisma.customerAction.findUnique({ where: { id: actionId }, select: { inquiryId: true } });
  const inquiry = action ? await prisma.customerInquiry.findUnique({ where: { id: action.inquiryId },
    select: { conversationId: true, claimedContact: true } }) : null;
  const conversationId = inquiry?.conversationId ?? null;
  const contact = customerClaimedContactSchema.safeParse(inquiry?.claimedContact);
  if (!conversationId || !contact.success) return { conversationId, outcome: "none" };
  const phones = [contact.data.phone, ...contact.data.extraPhones].filter((p): p is string => !!p);
  const owners = await findPhoneOwners(phones, { includeDeleted: true, limit: 5 });
  const owner = owners.find(o => !o.deletedAt) ?? owners[0];
  if (!owner) return { conversationId, outcome: "none" };
  const url = `/messages?open=${conversationId}`;
  const key = `other:${conversationId}`;
  if (owner.deletedAt) {
    const sent = await notifyManagement(key, {
      title: "Клиент из Корзины, похоже, написал снова",
      body: `В новой переписке назван номер карточки №${owner.shortId} (${owner.fullName}), она в Корзине. Сама CRM её не вернула: номер мог назвать другой человек. Откройте переписку и, если это тот же клиент, восстановите карточку №${owner.shortId}.`,
      url, tag: `trash-return-other-${conversationId}` });
    return { conversationId, outcome: sent };
  }
  const payload = {
    title: "Клиент с карточкой, похоже, написал из другого чата",
    body: `В новой переписке назван номер клиента №${owner.shortId} (${owner.fullName}). Новая заявка не заведена, переписка к карточке не привязана: номер мог назвать другой человек. Проверьте переписку и свяжите её с карточкой №${owner.shortId}, если это тот же клиент.`,
    url, tag: `phone-match-other-${conversationId}`,
  };
  const agent = owner.assignedAgentId ? await prisma.agent.findUnique({ where: { id: owner.assignedAgentId }, select: { id: true, isActive: true, frozenAt: true } }) : null;
  // Агент видит переписку, только если у него есть право на все чаты (свои он видит через карточку, а эта не привязана).
  const seesChat = agent?.isActive && !agent.frozenAt && (await partitionByPermission([agent.id], "messages.view")).granted.length > 0;
  if (seesChat && agent) {
    if (!(await claimNotice(key))) return { conversationId, outcome: "already" };
    if (!(await pushSafely(() => sendPushToAgent(agent.id, { kind: "message", ...payload })))) {
      await releaseNotice(key);
      return { conversationId, outcome: "none" };
    }
    return { conversationId, outcome: "sent" };
  }
  return { conversationId, outcome: await notifyManagement(key, payload) };
}

/** Пуш не ушёл — отметку снимаем, иначе повтор (задание, следующее сообщение) молчал бы навсегда. */
async function releaseNotice(key: string): Promise<void> {
  await prisma.processedMessage.deleteMany({ where: { channel: NOTICE_CHANNEL, messageId: key } }).catch(() => {});
}

async function claimNotice(key: string): Promise<boolean> {
  const claimed = await prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt")
    VALUES (${randomUUID()},${NOTICE_CHANNEL},${key},now()) ON CONFLICT ("channel","messageId") DO NOTHING`;
  return claimed === 1;
}

/** Руководству с правом восстанавливать карточки — один раз на ключ (переписка и эпизод). */
async function notifyManagement(key: string, payload: { title: string; body: string; url: string; tag: string }): Promise<"sent" | "already" | "none"> {
  const recipients = await findAgentsWithPermission("clients.delete");
  if (recipients.length === 0) {
    void logSystemError("background-jobs", `Клиент из Корзины написал снова, а уведомить некого (ключ ${key})`, { dedupKey: "trash-return-no-recipient" });
    return "none";
  }
  if (!(await claimNotice(key))) return "already";
  // Без вида уведомления: его нельзя выключить заодно с «сообщениями» — человек узнать обязан.
  if (!(await pushSafely(() => sendPushToAgents(recipients, payload)))) {
    await releaseNotice(key);
    return "none";
  }
  return "sent";
}

/** Пуш не роняет возврат: карточка уже вернулась, запись в ленте пишет сам пуш; сбой — строка в журнал. */
async function pushSafely(send: () => Promise<unknown>): Promise<boolean> {
  try { await send(); return true; } catch (err) {
    void logSystemError("background-jobs", `Клиент из Корзины написал снова: уведомление не ушло: ${describeError(err)}`, { dedupKey: "trash-return-push" });
    return false;
  }
}
