import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../db.js";
import type { ChatMessage } from "../ai/shared.js";
import { customerPropertyTurnTerminal } from "./customerPropertyHistory.js";
import { currentTurnHasCustomerOutbox } from "./customerOutbox.js";
import { withLegacyMetaDmSource } from "./customerLegacyPhysicalSource.js";
import { legacyMetaDmSourceAlreadyAttempted } from "./customerLegacyPhysical.js";
import { stampQuietDecision } from "../messengers/quietTurn.js";
import { loadCustomerTransportForConversation, type CustomerTransportReference } from "./customerConversationScope.js";
import { sendManagedCustomerPropertyReply } from "./customerPropertyDelivery.js";
import { withBotTurnTrace, traceOutcome, traceNoReply, traceBindAccount, traceDeferUntil } from "./botTurnTrace.js";
import { markLastReplyUndelivered, stampOutgoingMid } from "../messengers/conversationStore.js";
import { processMessengerTurn } from "../messengers/conversation.js";
import { asMetaChannel, sendMessage as sendMetaMessage } from "../messengers/meta.js";
import { WEBSITE_CHANNEL } from "../messengers/channels.js";
import { isOutboundBlockedError } from "./outboundShield.js";
import { handOverBlockedConversation, MetaGraphCallError, isMetaSendBlockError, metaSendBlockCoveringMessage, metaSendWarnedTurn, withoutMetaSendProbe } from "./metaSendBlock.js";
import { accountTokenById, listAccounts } from "../messengers/accounts.js";
import { deliverBotVoiceReply } from "./conversationDelivery.js";
import { sleep } from "../messengers/humanPacing.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { isInstagramAccessLostError, lostInstagramAccount, noteInstagramWorkHeld } from "./instagramAccountAccess.js";
import { stillLostAfterProbe } from "./instagramAccessProbe.js";

/**
 * Вердикт «ключ канала мёртв» выносит ОДИН раз транспорт (messengers/meta.ts::callGraph → MetaGraphCallError.channelKeyDead,
 * узкая проверка channelKeyAlarm.ts::isMetaAuthFailure): про тот ключ, которым шла отправка, и только если он не запасной.
 * Здесь его не пересчитывают. null — обычный сбой.
 */
export function channelKeyDeathOf(err: unknown): { fingerprint: string } | null {
  return err instanceof MetaGraphCallError ? err.channelKeyDead : null;
}
/**
 * Исход повтора. `channel-dead` — Meta не приняла ключ канала (HTTP 401, код 190/102): повторять бессмысленно.
 * `channel-paused` — у аккаунта Instagram отметка «доступ потерян» (lib/instagramAccountAccess.ts): ни ИИ, ни Meta не
 * звали; ответ ждёт замены ключа и повторится сам, когда отметку снимут (25.11.2026).
 */
export type StuckRetryOutcome = "sent" | "no-reply" | "failed" | "ai-down" | "channel-dead" | "channel-paused";

/**
 * ЗАВИСШИЕ ДИАЛОГИ — общая логика для ручной кнопки (routes/errorLog.ts) и
 * автоматического периодического прогона (cron.ts). Раньше жила только в
 * маршруте, поэтому «само починилось» работало исключительно если кто-то
 * заходил в Настройки и нажимал кнопку — вынесено сюда одним модулем, чтобы
 * не разъезжаться в двух копиях.
 */
export const STUCK_LIMIT = 200;

export interface StuckRow {
  id: string;
  channel: string;
  subscriberId: string;
  name: string | null;
  accountId: string | null;
  lastText: string;
  lastMessageAt: Date;
  /** Captured with lastText/lastMessageAt, never adopted from a later read. */
  lastMid?: string | null;
}

/**
 * Предел выборки обязателен: без него один тяжёлый день мог бы вернуть тысячи строк.
 *
 * СНЯТО 27.11.2026 (см. условие в stuckWhere): правило «бот молчит у агента» отменено 18.09, а пуш агенту на
 * каждом повторе больше не уходит — повтор помечен replay в applyInboundSideEffects. История решения ниже.
 *
 * ИСКЛЮЧЕНИЕ КЛИЕНТОВ С ЖИВЫМ АГЕНТОМ (14.09.2026, скриншоты владельца — тестовый
 * агент Далер). Диалог, у чьего клиента сейчас есть активный `assignedAgentId`
 * (не LOST/ARCHIVED/INACTIVE), бот молчит НАМЕРЕННО — conversationState.ts
 * hasActiveAssignedAgent, решение владельца 05.09.2026 «бот не должен отвечать,
 * если клиент у агента». Это НЕ «застрял», это «ждёт человека», но старая
 * выборка не отличала одно от другого: последняя реплика клиента без ответа —
 * ровно то же самое, что и настоящий сбой ИИ. Крон health-automation (каждые
 * 30 минут) ставил на такой диалог `ai-reply-retry» заново на каждом тике,
 * задание успешно завершалось (`retryStuckConversation` → "no-reply", бот и
 * должен был промолчать), а retryStuckConversation → processMessengerTurn
 * попутно шлёт `notifyAgentOfClientMessage` (тот же пуш с текстом сообщения
 * клиента) БЕЗ проверки на паузу — и агент получал одно и то же уведомление
 * каждые полчаса бесконечно, пока не примет/отклонит лид сам. Живой пример:
 * реактивационный лид «Сафия», переданный агенту в 18:32, пушил его же
 * сообщением клиента ещё шесть раз подряд за три часа.
 */
export async function findStuckConversations(): Promise<StuckRow[]> {
  return prisma.$queryRaw<StuckRow[]>`
    SELECT bc.id, bc.channel, bc."subscriberId", bc.name, bc."accountId", bc."lastMessageAt",
           COALESCE(pending.elem ->> 'content', '') AS "lastText", pending.elem ->> 'mid' AS "lastMid"
    FROM "BotConversation" bc
    JOIN LATERAL (
      SELECT m.elem FROM jsonb_array_elements(CASE WHEN jsonb_typeof(bc.messages)='array' THEN bc.messages ELSE '[]'::jsonb END)
        WITH ORDINALITY AS m(elem, ord)
      WHERE m.elem ->> 'role'='user' ORDER BY m.ord DESC LIMIT 1
    ) pending ON true
    ${stuckWhere()}
    ORDER BY bc."lastMessageAt" ASC
    LIMIT ${STUCK_LIMIT}
  `;
}

export interface StuckChannelCount {
  channel: string;
  count: number;
  oldestAt: Date;
}

/**
 * Те же «зависшие», но только ЧИСЛО по каналам, без предела (02.10.2026, класс
 * «Пагинация»). Плитка «Сейчас ждут ответа» на «Источниках» раньше считала
 * длину выборки findStuckConversations — а та режется на STUCK_LIMIT=200, и в
 * тяжёлый день экран показывал «200», когда ждали сотни сверху. COUNT по тому
 * же условию (stuckWhere — одно место на обе выборки) не тащит ни одной строки.
 */
export async function countStuckConversationsByChannel(): Promise<StuckChannelCount[]> {
  return prisma.$queryRaw<StuckChannelCount[]>`
    SELECT bc.channel, COUNT(*)::int AS count, MIN(bc."lastMessageAt") AS "oldestAt"
    FROM "BotConversation" bc
    ${stuckWhere()}
    GROUP BY bc.channel
  `;
}

/** Условие «завис» — одно на выборку для повтора и на подсчёт для экрана, чтобы
 *  число на «Источниках» и то, что чинит крон, не разъехались. */
function stuckWhere(): Prisma.Sql {
  return Prisma.sql`
    -- ОКНО — СУТКИ META, А НЕ «СЕГОДНЯ ПО ДУШАНБЕ» (27.11.2026). Прежнее «с начала суток» теряло всё, что
    -- зависло вечером: после полуночи переписка выпадала из повтора, хотя Meta ещё позволяла ответить.
    -- 23 часа — час запаса на сам повтор и его очередь.
    WHERE bc."lastMessageAt" >= now() - interval '23 hours'
      AND jsonb_typeof(bc.messages) = 'array'
      AND jsonb_array_length(bc.messages) > 0
      AND bc.messages->-1->'customerPropertyDelivery' IS NULL
      AND (
        (
          (bc.messages -> (jsonb_array_length(bc.messages) - 1) ->> 'role') = 'user'
          -- Реплику клиента записал не вебхук, а сам код (тихий приём номера, когда бот
          -- намеренно молчит) — отвечать на неё нельзя: молчание здесь решение, а не
          -- сбой. Авария 17.09.2026: сторож лидов дописывал такую реплику каждые 15
          -- минут, повтор «зависших» принимал её за неотвеченное сообщение и бот слал
          -- клиенту «Ташаккур, рақаматонро қабул кардам…» каждые полчаса, по всем чатам.
          AND COALESCE(bc.messages -> (jsonb_array_length(bc.messages) - 1) ->> 'silentCapture', 'false') <> 'true'
          -- Реплика, задержанная маршрутизацией (13.11.2026): лежит для сотрудника,
          -- ни один бот на неё не отвечает — это решение, а не зависание.
          AND COALESCE(bc.messages -> (jsonb_array_length(bc.messages) - 1) ->> 'heldRouting', 'false') <> 'true'
          -- БОТ РЕШИЛ МОЛЧАТЬ (23.12.2026, messengers/quietTurn.ts): чужой ролик, нераспознанное вложение, спам, «ок» после
          -- нашей реплики, канал выключен. Повтор проигрывал ход без признаков живого хода, и модель отвечала через полчаса
          -- там, где бот сам решил промолчать (прод 16–18.12, 5 из 5). Сбой («wait»: ИИ лежал, пауза) отметки не ставит.
          AND (bc.messages -> (jsonb_array_length(bc.messages) - 1) ->> 'quietDecision') IS NULL
          -- ЖИВОЙ ХОД ЕЩЁ ИДЁТ — ЭТО НЕ «ЗАВИС» (28.09.2026, жалоба владельца: три
          -- реплики бота подряд на одно «Ман сохибхона»). Реплика клиента пишется в
          -- историю ДО вызова модели, а ответ бота — после: окно склейки (до 90 с) и
          -- сам вызов (до 75 с) диалог выглядит неотвеченным. Крон попадал в это
          -- окно, повтор шёл мимо склейки, и модель отвечала второй раз на то же
          -- сообщение. Пять минут — с запасом на склейку и вызов модели.
          AND bc."lastMessageAt" < now() - interval '5 minutes'
        )
        OR (
          -- ОТВЕТ, КОТОРЫЙ НЕ ДОШЁЛ, ТОЖЕ «ЗАВИС» (24.09.2026, ночная проверка,
          -- находка №108). Ночью #848 научил повтор ставить deliveryStatus:'failed'
          -- на реплику бота при отказе Meta (markLastReplyUndelivered) и научил
          -- jobs/aiReplyRetry.ts проигрывать такой ход заново по реплике клиента
          -- перед недоставленным хвостом — но сама выборка «зависших» диалог
          -- по-прежнему не поднимала: последняя реплика в истории — бот, а не
          -- клиент, и первое условие выше её пропускало. Дальше диалог не видел
          -- ни этот крон, ни кнопка «Повторить зависшим» — только уже поставленное
          -- задание ai-reply-retry, если оно вообще было поставлено.
          (bc.messages -> (jsonb_array_length(bc.messages) - 1) ->> 'role') = 'assistant'
          AND (bc.messages -> (jsonb_array_length(bc.messages) - 1) ->> 'deliveryStatus') = 'failed'
          -- Реплика перед неудачным хвостом, на которой бот РЕШИЛ молчать (quietDecision), повтор не берёт: он её
          -- проигрывает и сразу заканчивает «без ответа» — и так каждые полчаса до конца суток (ревью 23.12, М3).
          AND (
            SELECT m.elem ->> 'quietDecision'
            FROM jsonb_array_elements(bc.messages) WITH ORDINALITY AS m(elem, ord)
            WHERE NOT (m.elem ->> 'role' = 'assistant' AND m.elem ->> 'deliveryStatus' = 'failed')
            ORDER BY m.ord DESC
            LIMIT 1
          ) IS NULL
          -- ЗАКРЫТОЕ ОКНО 24 ЧАСОВ — ПОВТОР БЕССМЫСЛЕН (аналог isMessagingWindowClosedError
          -- из lib/messagingWindow.ts, здесь по данным диалога, а не по тексту ошибки
          -- Graph API: сам вызов сети к моменту выборки уже давно случился и не
          -- хранится). Берём время ПОСЛЕДНЕЙ реплики КЛИЕНТА в истории — это и есть
          -- вопрос, на который бот не смог ответить, — а не bc."lastMessageAt": это
          -- поле двигает и сама неудачная ПОПЫТКА бота, которая могла случиться
          -- намного позже настоящего вопроса. Реплики без 'at' (записаны до
          -- 01.08.2026) считаются протухшими намеренно — свежести доказать нечем.
          AND (
            SELECT (m.elem ->> 'at')::timestamptz
            FROM jsonb_array_elements(bc.messages) WITH ORDINALITY AS m(elem, ord)
            WHERE m.elem ->> 'role' = 'user'
            ORDER BY m.ord DESC
            LIMIT 1
          ) >= now() - interval '24 hours'
        )
      )
      AND (bc."pausedUntil" IS NULL OR bc."pausedUntil" < now())
      -- «не пишите мне» (optedOutAt) — запрет НАШЕЙ инициативы, не ответа на сообщение человека (поток O, ревью 24.12.2026); тихий ход на повтор отказа помечен quietDecision выше.
      -- КЛИЕНТ С АГЕНТОМ — НЕ ПОВОД МОЛЧАТЬ (27.11.2026). Исключение 14.09.2026 держалось на правиле «бот молчит,
      -- если клиент у агента», а его отменили 18.09.2026 (conversationState.ts): бот молчит только на паузе. Повтор
      -- же продолжал пропускать таких клиентов — после ручного ответа и паузы их сообщения не догонял никто
      -- (прод 27.11: ПК-001113/001114/001119). Пустые повторы ограничены потолком (jobs/aiReplyRetryCap.ts).
      --
      -- ПЕРЕПИСКИ ЯДРА — НЕ СЮДА (27.11.2026). Повтор проигрывает ход старым путём бота, а он для переписки ядра
      -- сразу заканчивается «ведёт ядро» без ответа: задание раз в 30 минут, по кругу, клиент молчит (прод 27.11,
      -- af7e2c0a — четыре пустых задания подряд). Их догоняет сторож lib/customerTurnCatchUp.ts ходом самого ядра.
      AND NOT EXISTS (
        SELECT 1 FROM "CustomerPropertyIngressTicket" ct
        WHERE ct."conversationId" = bc.id AND ct."intakeAgentRevisionId" IS NOT NULL
      )
  `;
}

/**
 * Проигрывает диалог заново на уже сохранённой истории и отправляет ответ.
 *
 * `skipSaveIncoming: true` — реплика клиента УЖЕ в истории (это она и есть
 * «последнее сообщение без ответа»); без флага processMessengerTurn записал бы
 * её в BotConversation.messages второй раз (см. conversation.ts).
 */
export function retryStuckConversation(row: StuckRow, source: "ai_retry" | "manual_retry" = "manual_retry",
  /** Which run of this customer turn (the live turn was 1): a fallback bound on the core's runs (CHANNEL_CORE_MAX_ATTEMPTS). */
  attempt?: number,
  /** Out: with `channel-dead` — fingerprint of the refused key, as the transport judged it (jobs/aiReplyRetryCap.ts). */
  observed?: { channelKeyFingerprint?: string }): Promise<StuckRetryOutcome> {
  return withBotTurnTrace({ channel: row.channel, peer: row.subscriberId, conversation: row.id, event: null, source, text: row.lastText,
    knownContacts: row.name ? [row.name] : [] }, async () => {
    const result = await retryStuckConversationImpl(row, attempt, observed);
    if (result === "failed" || result === "ai-down") traceOutcome("failed");
    else if (result === "channel-dead" || result === "channel-paused") traceOutcome("blocked", "channel_key_dead");
    else if (result === "no-reply") traceNoReply();
    return result;
  });
}
async function retryStuckConversationImpl(row: StuckRow, attempt?: number, observed?: { channelKeyFingerprint?: string }): Promise<StuckRetryOutcome> {
  if (await currentTurnHasCustomerOutbox(row.id)) { traceNoReply("outbox_owned"); return "no-reply"; }
  const stored = await prisma.botConversation.findUnique({ where: { id: row.id }, select: {
    messages: true, lastMessageAt: true, channel: true, subscriberId: true, accountId: true,
  } });
  if (stored && customerPropertyTurnTerminal((stored.messages as unknown as ChatMessage[]) ?? [])) { traceNoReply("turn_terminal"); return "no-reply"; }
  const history = (stored?.messages as unknown as ChatMessage[]) ?? [];
  let last = history.length - 1;
  while (last >= 0 && history[last].role === "assistant" && history[last].deliveryStatus === "failed") last--;
  const original = history[last];
  if (original?.heldRouting === true) { traceNoReply("held_routing"); return "no-reply"; } // held by routing: no bot answers it (13.11.2026)
  // The bot already decided to stay silent on this message (messengers/quietTurn.ts): a replay must not answer it (23.12.2026).
  if (original?.role === "user" && typeof original.quietDecision === "string") { traceNoReply("quiet_decision"); return "no-reply"; }
  if (!stored || stored.channel !== row.channel || stored.subscriberId !== row.subscriberId || stored.accountId !== row.accountId ||
    stored.lastMessageAt?.getTime() !== row.lastMessageAt.getTime() || original?.role !== "user" ||
    original.content !== row.lastText || (original.mid ?? null) !== (row.lastMid ?? null)) { traceNoReply("turn_changed"); return "no-reply"; }
  const originalAt = typeof original.at === "string" && !Number.isNaN(Date.parse(original.at)) ? new Date(original.at) : row.lastMessageAt;
  // Повтор — не проба «Meta снова пропускает?»: старый ответ клиенту, который ждал, решает человек (lib/metaSendBlock.ts).
  return withLegacyMetaDmSource(row.lastMid, () =>
    withoutMetaSendProbe(() => retryStuckConversationBody(row, row.lastMid ?? undefined, attempt, originalAt, observed)));
}
async function retryStuckConversationBody(row: StuckRow, originalMid?: string, attempt?: number,
  originalAt: Date = row.lastMessageAt, observed?: { channelKeyFingerprint?: string }): Promise<StuckRetryOutcome> {
  const metaChannel = asMetaChannel(row.channel);
  /**
   * ЧАТ НА САЙТЕ ТОЖЕ ЗАВИСАЕТ (11.09.2026).
   *
   * Раньше повтор умел только каналы Meta, а `WEBSITE` уходил в ветку
   * «неизвестный канал»: посетитель сайта, чьё сообщение попало на занятый ИИ,
   * не получал ответа НИКОГДА — диалог оставался в выборке навсегда и каждый
   * ночной прогон писал в журнал одну и ту же ошибку (в утреннем отчёте
   * директора она выглядела как «×4 сбоя ИИ»).
   *
   * Отправлять в сайте нечего: реплику пишет в переписку сам
   * processMessengerTurn, а посетитель забирает её опросом — ровно так же
   * поступает общая доставка (см. messengers/sendBotMessage.ts).
   */
  const isWebsite = row.channel === WEBSITE_CHANNEL;
  if (!metaChannel && !isWebsite) {
    void logSystemError("ai", `Повтор зависшего диалога ${row.id}: неизвестный канал «${row.channel}»`);
    return "failed";
  }
  let deliveryTransport: CustomerTransportReference | undefined;
  try {
    // Аккаунт выключен тумблером: входящий путь отбирает у него токен, и отвечать им
    // повтором нельзя (CHANNEL-NEW-11). До хода ИИ, чтобы не платить за ответ, который не
    // уйдёт; завершаем как «отвечать не нужно»: включат аккаунт, и клиент напишет снова.
    if (metaChannel && row.accountId && (await accountTokenById(row.accountId, metaChannel)).disabled) { traceNoReply("account_disabled"); return "no-reply"; }
    /**
     * ДОСТУП К АККАУНТУ INSTAGRAM ПОТЕРЯН (25.11.2026, прод 24.11: «Повтор зависшего диалога (INSTAGRAM, …) не удался»
     * ×100+ за сутки — одни и те же переписки раз в 30 минут звали ИИ и бились в мёртвый ключ). До хода ИИ: ни модели,
     * ни Meta; одна строка журнала на аккаунт в сутки. Переписка остаётся «зависшей» — после «Заменить маркер» (отметка
     * снимается, messengers/accounts.ts) крон health-automation поставит повтор, и ответ уйдёт — но только пока
     * переписка проходит stuckWhere (клиент писал сегодня по Душанбе, недоставленный ответ — до 24 часов).
     */
    // Проба без входящих (ревью #432): раз в 30 минут на аккаунт — дешёвый GET /me; ключ ожил — отметка снята и повтор идёт.
    if (metaChannel === "INSTAGRAM" && row.accountId && await stillLostAfterProbe(row.accountId)) {
      await noteInstagramWorkHeld(row.accountId, "повтор ответа бота");
      return "channel-paused";
    }
    const customerTransport = await loadCustomerTransportForConversation(row.id);
    if (!customerTransport) { traceNoReply("no_transport"); return "no-reply"; }
    if (metaChannel && await legacyMetaDmSourceAlreadyAttempted(customerTransport.endpointScopeId, originalMid)) {
      // Ответ на эту реплику уже уходил (или его исход неизвестен): повтора не будет никогда. Отметка снимает переписку
      // с выборки «зависших» — без неё она выбиралась каждые полчаса до «3 пустых повтора» (прод 09–18.12, 23.12.2026).
      await stampQuietDecision(row.id, "reply_attempted", originalMid ? { mid: originalMid } : { content: row.lastText });
      traceNoReply("already_attempted"); return "no-reply";
    }
    deliveryTransport = customerTransport;
    /**
     * META НЕ ПРОПУСКАЕТ ОТПРАВКУ АККАУНТА (18.11.2026, lib/metaSendBlock.ts). Реплика
     * клиента ждала, пока действовал запрет (он идёт сейчас или снят уже после неё), —
     * повтор её НЕ досылает и модель не зовёт: 17.11 этот путь готовил до 46 попыток
     * с новым текстом каждый раз. Переписка уже у человека («клиент ждёт ответа» с
     * настоящей причиной); здесь только убеждаемся, что сигнал был, и завершаем задание.
     */
    if (metaChannel) {
      const block = await metaSendBlockCoveringMessage({ accountId: customerTransport.accountId ?? row.accountId, channel: metaChannel }, originalAt);
      if (block) {
        await handOverBlockedConversation(row.id, block).catch((err) =>
          void logSystemError("meta", `Повтор зависшего ${row.id}: переписку не удалось передать человеку: ${describeError(err)}`));
        traceOutcome("blocked", "meta_send_block");
        return "no-reply";
      }
      // На этот ход Meta уже предупредила о навязчивой отправке (613/2018338): тому же получателю не повторяем.
      if (await metaSendWarnedTurn(row.id)) { traceOutcome("blocked", "meta_send_warned"); return "no-reply"; }
    }
    const account =
      metaChannel && row.accountId ? (await listAccounts(metaChannel)).find((a) => a.id === row.accountId) : null;
    traceBindAccount(account?.externalId, row.id);
    const result = await processMessengerTurn({
      channel: row.channel,
      subscriberId: row.subscriberId,
      text: row.lastText,
      name: row.name ?? undefined,
      accountExternalId: customerTransport.accountExternalId,
      customerTransport,
      skipSaveIncoming: true,
      // Повтор оплаченного хода: суточный бюджет ИИ не списывается второй раз.
      retryOfPaidTurn: true,
      ...(attempt ? { retryAttempt: attempt } : {}),
    });
    // «Модель всё ещё лежит» и «отвечать не нужно по правилам» — разные исходы:
    // первый ретраит задание ai-reply-retry, второй завершает его как успех.
    if (result.aiUnavailable) return "ai-down";
    if (result.shouldReply === false || !result.reply) { traceNoReply("bot_silent"); return "no-reply"; }

    // Чат на сайте: реплика уже в переписке, сети здесь нет — ход завершён.
    if (!metaChannel) return "sent";

    const token = (await accountTokenById(row.accountId, metaChannel)).token;
    if (result.customerPropertyReply) {
      const outcome = await sendManagedCustomerPropertyReply(result.customerPropertyReply,
        () => sendMetaMessage(metaChannel, row.subscriberId, result.reply, token, { transport: customerTransport }));
      if (outcome === "accepted") return "sent";
      // Карточка не ушла, потому что доступ к аккаунту Instagram потерян (отметку поставил соседний вызов посреди хода):
      // это не «пустой повтор» — к потолку повторов не считаем, ждём замены ключа (ревью #432).
      if (metaChannel === "INSTAGRAM" && row.accountId && await lostInstagramAccount({ accountId: row.accountId })) return "channel-paused";
      return "no-reply";
    }
    await stampOutgoingMid(
      metaChannel,
      row.subscriberId,
      await sendMetaMessage(metaChannel, row.subscriberId, result.reply, token, { transport: customerTransport }), customerTransport
    );
    if (result.reply2) {
      await sleep(1500);
      await stampOutgoingMid(
        metaChannel,
        row.subscriberId,
        await sendMetaMessage(metaChannel, row.subscriberId, result.reply2, token, { transport: customerTransport }), customerTransport
      );
    }
    if (result.replyVoiceWav) {
      traceDeferUntil(deliverBotVoiceReply(metaChannel, row.subscriberId, result.replyVoiceWav, { clientId: null, clientName: null }, customerTransport).catch((err) =>
        console.error("[голосовой ответ] повтор зависшего:", err instanceof Error ? err.message : err)
      ));
    }
    return "sent";
  } catch (err) {
    /**
     * ЩИТ ИСХОДЯЩИХ НЕ ВЫПУСТИЛ — ЭТО НЕ СБОЙ ПОВТОРА (17.09.2026).
     *
     * «failed» заставило бы очередь пробовать снова до четырёх часов — ровно то
     * поведение, которое щит и остановил. Завершаем задание как «отвечать не
     * нужно»: причина уже записана в журнал самим щитом, диалог на паузе, и
     * первое же сообщение живого человека снимет её само.
     */
    if (isOutboundBlockedError(err)) { traceOutcome("blocked", "outbound_shield"); return "no-reply"; }
    // Meta не пропускает отправку по правилам — повторять нечего: очередь иначе пробовала бы
    // ещё часами с новым текстом. Ответ помечен «не дошло», человек уже позван (lib/metaSendBlock.ts).
    if (isMetaSendBlockError(err)) {
      if (metaChannel) await markLastReplyUndelivered(metaChannel, row.subscriberId, deliveryTransport ?? row.accountId);
      traceOutcome("blocked", "meta_send_block");
      return "no-reply";
    }
    /**
     * КЛЮЧ КАНАЛА МЁРТВ (разбор прода 24.11.2026: Instagram отвечал HTTP 401, код 190). Повтор через 30 секунд, час или
     * 13 часов упрётся в тот же ключ, а каждая попытка заново зовёт ИИ. Ответ помечаем «не дошло», тревогу о ключе
     * руководству уже поставил транспорт (messengers/meta.ts → channelKeyAlarm.ts), а задание решает, что дальше
     * (jobs/aiReplyRetryCap.ts: стоп повторов этого сообщения и сигнал ответственному).
     */
    // Отметку «доступ потерян» поставил соседний вызов, пока шёл этот ход: в Meta не ходили, писать нечего.
    if (metaChannel && isInstagramAccessLostError(err)) {
      await markLastReplyUndelivered(metaChannel, row.subscriberId, deliveryTransport ?? row.accountId);
      if (row.accountId) await noteInstagramWorkHeld(row.accountId, "повтор ответа бота");
      return "channel-paused";
    }
    const keyDeath = metaChannel ? channelKeyDeathOf(err) : null;
    if (metaChannel && keyDeath) {
      await markLastReplyUndelivered(metaChannel, row.subscriberId, deliveryTransport ?? row.accountId);
      if (observed) observed.channelKeyFingerprint = keyDeath.fingerprint;
      return "channel-dead";
    }
    /**
     * ОТВЕТ, КОТОРЫЙ НЕ УШЁЛ, НЕ ДОЛЖЕН ВЫГЛЯДЕТЬ ОТПРАВЛЕННЫМ — И В ПОВТОРЕ ТОЖЕ
     * (24.09.2026, ночная проверка).
     *
     * Реплика бота дописана в историю внутри processMessengerTurn ещё ДО отправки.
     * Вебхук Meta (routes/webhooks.ts) и оба пути Telegram при отказе отправки
     * ставят отметку «не дошло»; повтор зависшего был единственным путём без неё.
     * Без отметки задание ai-reply-retry на следующей попытке видело «последняя
     * реплика — бот» и закрывалось как «уже отвечено», а findStuckConversations
     * диалог больше не поднимал: клиент без ответа, в CRM ответ выглядит
     * отправленным. Отметка ставится только на реплику без mid — если ход упал
     * раньше отправки (последняя реплика клиентская) или первый пузырь уже дошёл,
     * запрос ничего не меняет. Для чата на сайте сети нет, метить нечего.
     */
    if (metaChannel) await markLastReplyUndelivered(metaChannel, row.subscriberId, deliveryTransport ?? row.accountId);
    void logSystemError("ai", `Повтор зависшего диалога (${row.channel}, ${row.id}) не удался: ${describeError(err)}`);
    return "failed";
  }
}

/**
 * Последовательный прогон всех зависших диалогов с паузой между отправками.
 *
 * ⚠️ С 27.08.2026 БОЕВЫЕ ПУТИ ЕЮ НЕ ПОЛЬЗУЮТСЯ (аудит №4): и кнопка «Повторить
 * зависшим», и ночная автоматика здоровья ставят задания ai-reply-retry —
 * очередь дедуплицирует по диалогу и остаётся единственным исполнителем.
 * Раньше трое исполнителей могли проигрывать один диалог одновременно, и после
 * простоя ИИ клиент получал два разных ответа на одно сообщение. Функция
 * оставлена для тестов и ручной отладки; новых вызывающих не добавлять.
 */
export async function retryAllStuckConversations(rows: StuckRow[]): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i++) {
    const result = await retryStuckConversation(rows[i]);
    if (result === "sent") sent++;
    // «ИИ лежит» для нажавшего кнопку — тоже неуспех: ответа клиент не получил.
    // Сам диалог при этом уже стоит в очереди ai-reply-retry и догонит позже.
    else if (result === "failed" || result === "ai-down" || result === "channel-dead" || result === "channel-paused") failed++;
    if (i < rows.length - 1) await sleep(1200);
  }
  return { sent, failed };
}
