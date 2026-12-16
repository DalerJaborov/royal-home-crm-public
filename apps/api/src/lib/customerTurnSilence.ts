// ONE DOOR: a customer DM turn that ends without an answer (13.11.2026).
//
// Owner's rule: "the bot's silence without a reason is an incident". A core turn
// that ends HELD used to be written into the ticket and nothing else: the person
// waited, the CRM chat only showed their text and nobody was told (prod 13.11:
// a client asked about renovated flats in Instagram, `round_limit`, no answer and
// no signal; a job candidate on WhatsApp waited 11 hours).
//
// Every HELD reason is therefore one of two things:
//  - INTENDED silence (listed below, on purpose): not a customer question, spam,
//    our own account, a question the bot must not repeat, or an input put aside
//    for a newer one (the newer one is answered or, if it ends HELD, reported
//    itself);
//  - everything else, including every FUTURE reason by default: a person gets the
//    text and a push "answer by hand" (customerHeldMessage.ts).
// The list itself lives in customerIntendedSilence.ts (one list for both guards).
// Unclassified reasons need no test to be safe: by default they call a person.
import { NO_TEXT_NOTE } from "@royal-home/shared";
import { prisma } from "../db.js";
import { CUSTOMER_TURN_INTENDED_SILENCE, CUSTOMER_TURN_SWEEP_ONLY, customerTurnSilenceIsIntended } from "./customerIntendedSilence.js";
import { notifyUnansweredCustomerTurn, recordHeldCustomerMessage } from "./customerHeldMessage.js";
import { resolveCustomerEndpoint } from "./customerConversationScope.js";
import { logSystemError } from "./systemError.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { CLIENT_WAITING_REARM_HOURS } from "./clientWaitingPolicy.js";
import { decryptCustomerIngressPayload, type CustomerNormalizedIngressInput } from "./customerIngressPayload.js";

type TicketPayloadRef = { order: bigint | null; scopeKey: string | null; endpointScopeId: string | null; payloadVersion: number | null;
  payloadCiphertext: string | null; payloadHash: string | null };

/** The ticket's own normalized input (strict AES-GCM binding). Null when it is historical or does not decrypt. */
function ticketInput(eventKey: string, row: TicketPayloadRef): CustomerNormalizedIngressInput | null {
  if (row.payloadVersion !== 1 || !row.payloadCiphertext || !row.payloadHash || !row.endpointScopeId || !row.scopeKey || row.order === null) return null;
  try {
    return decryptCustomerIngressPayload({ version: 1, eventKey, order: row.order.toString(), scopeKey: row.scopeKey,
      endpointScopeId: row.endpointScopeId, payloadHash: row.payloadHash }, row.payloadCiphertext);
  } catch {
    return null;
  }
}

export { CUSTOMER_TURN_INTENDED_SILENCE, customerTurnSilenceIsIntended };

/**
 * Удержанный билет без чата → тот же текст и файлы в чате человека, без ответа и без модели (как у удержания
 * маршрутизацией, customerHeldMessage.ts). null — класть нечего или некуда: эхо и метка рекламы, свой аккаунт,
 * чат удалён сотрудником, область не определяется. Никогда не бросает.
 * Только для «Meta не дала прочитать отправителя» (так отложенные директы выглядят при мёртвом ключе): при прочих
 * причинах не ясно, клиент ли это вообще (реестр своих номеров и аккаунтов неполон), — там остаётся одна сводка.
 */
async function placeHeldMessageInChat(reason: string, input: CustomerNormalizedIngressInput): Promise<string | null> {
  if (reason !== "sender_read_unavailable") return null;
  try {
    if (!input.peer || input.observations.providerEcho || input.observations.referralOnly) return null;
    if (input.accountExternalId && input.peer === input.accountExternalId) return null;
    const ownAccount = await prisma.messengerAccount.findFirst({
      where: { OR: [{ externalId: input.peer }, { messagingId: input.peer }, { extraExternalIds: { has: input.peer } }] },
      select: { id: true } });
    if (ownAccount) return null;
    const transport = await resolveCustomerEndpoint({ channel: input.channel, subscriberId: input.peer,
      accountExternalId: input.accountExternalId ?? undefined });
    const held = await recordHeldCustomerMessage({ reason, input, transport });
    return held.conversationId;
  } catch (error) {
    void logSystemError("meta", `Отложенное сообщение клиента не записано в чат CRM: ${error instanceof Error ? error.message : String(error)}`,
      { dedupKey: "customer-held-chat-write-failed", quietPult: true });
    return null;
  }
}

/** Слова сотруднику, когда бот стоит на паузе, а клиенту давно никто не писал (Б1, 28.11.2026). Без служебных кодов. */
export const PAUSED_NO_REPLY_WHY = `бот на паузе (переписку ведёт сотрудник), но клиенту больше ${CLIENT_WAITING_REARM_HOURS} ч никто не писал`;

/** Called once a core turn ended HELD for `reason`. Never throws.
 *  `why` / `since` — the catch-up door after a pause (customerTurnCatchUp.ts): its own words and its own episode key. */
export async function reportUnansweredCustomerTurn(eventKey: string, reason: string,
  opts: { gaveUp?: boolean; why?: string; since?: Date } = {}): Promise<void> {
  const gaveUp = opts.gaveUp === true;
  if (customerTurnSilenceIsIntended(reason) || CUSTOMER_TURN_SWEEP_ONLY.includes(reason)) return;
  try {
    // Пауза бота — «у человека», но только пока наша сторона писала клиенту недавно (Б1, 28.11.2026): «вечная» пауза без
    // единого ответа сотрудника дольше CLIENT_WAITING_REARM_HOURS ответом не считается. Без рубильника — как раньше.
    const pauseNeedsRecentReply = await automationSwitchOn("clientWaitingLongWatchEnabled").catch(() => false);
    const [row] = await prisma.$queryRaw<Array<{ conversationId: string | null; channel: string | null; peer: string | null; excerpt: string | null;
      answered: boolean; chatDeleted: boolean; paused: boolean } & TicketPayloadRef>>`
      SELECT t."conversationId", c."channel", c."subscriberId" AS "peer",
        (c."pausedUntil" IS NOT NULL AND c."pausedUntil" > now()) AS "paused",
        (t."originalConversationId" IS NOT NULL AND t."conversationId" IS NULL) AS "chatDeleted",
        t."order", t."scopeKey", t."endpointScopeId", t."payloadVersion", t."payloadCiphertext", t."payloadHash",
        (SELECT left(CASE WHEN jsonb_typeof(m.elem -> 'content')='string' THEN m.elem ->> 'content' ELSE '' END, 160)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages")='array' THEN c."messages" ELSE '[]'::jsonb END)
          WITH ORDINALITY AS m(elem, ord) WHERE m.elem ->> 'role'='user' ORDER BY m.ord DESC LIMIT 1) AS "excerpt",
        -- "answered" = nobody needs to be alarmed: an answer exists or is coming, the ticket is not HELD any more or a worker holds it,
        -- or a person already runs this chat (pause, opt-out, property chat agent, the last message is not the customer's).
        -- A responsible agent is NOT "answered" (review 193-2, 15.11): the push goes exactly to that agent.
        (EXISTS (SELECT 1 FROM "CustomerOutboxPart" p WHERE p."ticketEventKey"=t."eventKey") OR EXISTS (SELECT 1 FROM "CustomerPropertyIngressTicket" x
          WHERE x."scopeKey"=t."scopeKey" AND x."endpointScopeId"=t."endpointScopeId" AND x."order">t."order" AND x."processingState" IN ('PLANNED','RECEIVED','CLAIMED'))
          -- after the queue job gave up, a ticket left in RECEIVED/CLAIMED is exactly the failure: only PLANNED means answered
          OR (CASE WHEN ${gaveUp}::boolean THEN t."processingState"='PLANNED'
                ELSE t."processingState" IS DISTINCT FROM 'HELD' OR (t."leaseOwner" IS NOT NULL AND t."leaseUntil" > now()) END)
          -- No chat of its own (review 198-3): the same person may have a chat via another ticket; an answer there after this
          -- ticket arrived means nobody needs to be called. Prod 15.11: 2 of 37 such people were answered another way.
          OR (c."id" IS NULL AND EXISTS (SELECT 1 FROM "CustomerPropertyIngressTicket" s JOIN "BotConversation" sc ON sc."id"=s."conversationId"
            WHERE s."scopeKey"=t."scopeKey" AND s."eventKey"<>t."eventKey"
              AND (sc."messages" -> -1 ->> 'role') IS DISTINCT FROM 'user' AND sc."lastMessageAt" >= t."createdAt"))
          OR (c."id" IS NOT NULL AND (
            (c."pausedUntil" IS NOT NULL AND c."pausedUntil" > now() AND (NOT ${pauseNeedsRecentReply}::boolean OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages")='array' THEN c."messages" ELSE '[]'::jsonb END) AS o(elem)
              WHERE o.elem ->> 'role'='assistant' AND (o.elem ->> 'deliveryStatus') IS DISTINCT FROM 'failed'
                -- CASE, а не AND: порядок условий PostgreSQL не обещает, а приведение кривой строки к времени бросает.
                AND CASE WHEN (o.elem ->> 'at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?Z$'
                  THEN (o.elem ->> 'at')::timestamptz > now() - make_interval(hours => ${CLIENT_WAITING_REARM_HOURS}::int) ELSE false END)))
            OR c."optedOutAt" IS NOT NULL OR c."propertyChatAgentId" IS NOT NULL
            OR (c."messages" -> -1 ->> 'role') IS DISTINCT FROM 'user'))) AS "answered"
      FROM "CustomerPropertyIngressTicket" t LEFT JOIN "BotConversation" c ON c."id"=t."conversationId"
      WHERE t."eventKey"=${eventKey} AND t."tombstonedAt" IS NULL`;
    if (!row || row.answered) return; // gone, or the customer already got an answer to this or a newer input
    // A chat staff deleted stays deleted: their decision, the core does not resurrect it (customerIngressProducer.ts).
    if (row.chatDeleted) {
      void logSystemError("meta", `Бот не ответил клиенту (причина «${reason}»): чат этого человека удалён сотрудником — человека не зовём.`,
        { dedupKey: `customer-turn-unanswered-deleted:${reason}`, quietPult: true });
      return;
    }
    if (!row.conversationId) {
      // No CRM chat (15.11.2026, task 5): who and where come from the ticket's own encrypted input, never from a guess.
      const input = ticketInput(eventKey, row);
      // Текст всё равно должен лежать в CRM → Чаты (16.12.2026: директы, отложенные из-за мёртвого ключа Instagram,
      // сотрудники видели только в самом Instagram). Не вышло положить — прежняя сводка «Ответьте вручную».
      const chatId = input ? await placeHeldMessageInChat(reason, input) : null;
      // Зовём людей ПРЕЖНЕЙ сводкой, а не срочным сигналом по чату (ревью 16.12.2026): волна отложенных директов не должна
      // стать волной пушей, а при «отправителя не опознали» в чате может оказаться и наш второй аккаунт.
      await notifyUnansweredCustomerTurn({ reason, channel: input?.channel ?? "", peer: input?.peer ?? "", conversationId: null,
        inChat: chatId !== null,
        accountExternalId: input?.accountExternalId ?? null, displayName: input?.displayName ?? null,
        excerpt: input?.inputText.trim().slice(0, 160) || NO_TEXT_NOTE });
      return;
    }
    await notifyUnansweredCustomerTurn({ reason, channel: row.channel ?? "", peer: row.peer ?? "", conversationId: row.conversationId,
      excerpt: (row.excerpt ?? "").trim() || NO_TEXT_NOTE, ...(opts.since ? { since: opts.since } : {}),
      // Пауза идёт, а наша сторона давно молчит: человеку правда о паузе, а не служебная причина хода.
      ...(opts.why ? { why: opts.why } : row.paused ? { why: PAUSED_NO_REPLY_WHY } : {}) });
  } catch (error) {
    void logSystemError("meta", `Не удалось сообщить о неотвеченном ходе бота (${reason}): ${error instanceof Error ? error.message : String(error)}`,
      { dedupKey: "customer-turn-unanswered-report-failed", quietPult: true });
  }
}
