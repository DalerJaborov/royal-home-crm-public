import { randomUUID } from "node:crypto";
import { cronSkipped } from "./cronTickContext.js";
import { createNotificationsStrict, shouldAlert } from "./notifications.js";
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { TG_PREFIX, TG_DIRECT_PREFIX } from "./conversationId.js";
import { silentTurnReason } from "../messengers/silentTurn.js";
import type { ChatMessage } from "../ai/client.js";
import { sendPushToAgent } from "../push.js";
import { customerSpamMuteActive, customerSpamMuteFrom } from "../ai/customerSpamMute.js";
import { CUSTOMER_TURN_INTENDED_SILENCE } from "./customerIntendedSilence.js";
import { enqueueDirectorAlert } from "./directorAlertQueue.js";
import { fetchLastCallContactByClient, loadBotPauseWatchSettings } from "./botPauseWatch.js";
import { isWithinWorkingHours } from "./workingHours.js";
import { logSystemError } from "./systemError.js";
import { reportCronRowError } from "./cronHeartbeat.js";
import { leadOnlyQuietBeforeLead } from "./leadOnlyConfig.js";
import { loadBotAnswersItself, staffSignalAllowed, type StaffSignalKind } from "./botAnswersItself.js";
import type { OperatorStaffReason } from "../ai/operator/types.js";
import { OPERATOR_PHRASES } from "../ai/operator/phrases.js";
import { CLIENT_WAITING_LONG_LOOKBACK_HOURS, CLIENT_WAITING_REARM_MS } from "./clientWaitingPolicy.js";
import { chatNameForStaff } from "./clientOrigin.js";

/**
 * «КЛИЕНТ НАПИСАЛ — ЕМУ НИКТО НЕ ОТВЕТИЛ» (14.11.2026, аудит скрытых механизмов №4).
 *
 * ЗАЧЕМ. Новое ядро бота держит часть сообщений без ответа (HELD) — по делу
 * (эхо своих сообщений, склейка подряд идущих) и не по делу: модель решила
 * «передать сотруднику», а передача не оформлена (`staff_or_supported_reply_required`),
 * сломался контекст, кончились круги. Клиенту в этих случаях — тишина, сотруднику —
 * ни сигнала: был только журнал трассировки. ФАКТ (прод, 7 дней до 14.11): 41 диалог
 * без ответа бота дольше 6 часов. Тот же исход у диалогов, где бот на паузе, а агент
 * не ответил (87 «вечных» пауз, где клиент написал последним).
 *
 * ОДНА ДВЕРЬ — `alertClientWaiting`. Её зовут два места:
 *   1. ядро бота сразу, когда модель выбрала «передать сотруднику», а ответа нет
 *      (lib/customerDmAgentTurn.ts, причины STAFF_NEEDED_NOW_REASONS);
 *   2. сторож `runClientSilenceSweep` (cron.ts, раз в 10 минут, только в часы
 *      раздачи): реплика клиента без ответа бота или человека дольше 30 минут —
 *      ловит ВСЕ остальные причины молчания, не перечисляя их.
 *
 * КОМУ. Закреплённому агенту (действующему) — пушем «Сообщения клиентов». Агента нет —
 * руководству через очередь тревог как СРОЧНОЕ (мимо часов алармов): без агента
 * отвечать должен бот, и раз он молчит, это сбой, а не чья-то медлительность.
 *
 * НЕ ЧАЩЕ ОДНОГО РАЗА НА ЭПИЗОД МОЛЧАНИЯ. Эпизод — от первой неотвеченной реплики
 * клиента до ответа. Клиент дописал ещё — эпизод тот же, второго сигнала нет; ему
 * ответили, а потом он снова остался без ответа — новый эпизод. Метка эпизода —
 * `BotConversation.silenceAlertFor`, ставится атомарно ДО отправки (двое не пройдут).
 *
 * ЧЕГО СТОРОЖ НЕ ТРОГАЕТ: молчание, выбранное намеренно (чужой ролик без вопроса,
 * спам, повтор вложения после нашего вопроса), отписавшихся, клиентов в корзине,
 * и случай, когда агент после реплики ПОЗВОНИЛ клиенту — разговор состоялся.
 */

/** Сколько клиент ждёт ответа, прежде чем сторож скажет человеку. */
export const CLIENT_WAITING_MINUTES = 30;
/** Глубже суток не смотрим: старое молчание — дело утреннего отчёта и сторожа пауз, а не пуша. С рубильником
 *  `clientWaitingLongWatchEnabled` (28.11.2026, Б1) — трое суток: ночь и выходные длиннее суток, и такие клиенты терялись. */
const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const LONG_LOOKBACK_MS = CLIENT_WAITING_LONG_LOOKBACK_HOURS * 60 * 60 * 1000;
/** Предел выборки за тик (правило «у любой выборки есть предел»). */
const SWEEP_LIMIT = 300;

/** Ядро промолчало НАМЕРЕННО — это решение, а не сбой, человека не зовём. Список один
 *  на оба сторожа (lib/customerIntendedSilence.ts): мгновенный после хода и этот. */
export const INTENTIONAL_SILENCE_REASONS: ReadonlySet<string> = new Set(CUSTOMER_TURN_INTENDED_SILENCE);

/** Модель сама решила, что нужен сотрудник, а ответа клиенту нет — звать сразу, не ждать 30 минут. */
export const STAFF_NEEDED_NOW_REASONS: ReadonlySet<string> = new Set(["staff_or_supported_reply_required"]);

type StoredMessage = {
  role?: unknown;
  at?: unknown;
  silentCapture?: unknown;
  deliveryStatus?: unknown;
  quietDecision?: unknown;
  customerPropertyAdmission?: { eventKey?: unknown } | null;
};

export interface WaitingEpisode {
  /** Первая неотвеченная реплика клиента — начало эпизода и его ключ. */
  since: Date;
  /** eventKey тикетов ядра у неотвеченных реплик (у старого бота их нет). */
  eventKeys: string[];
  /** Сколько неотвеченных реплик без тикета ядра (их намеренность не доказать). */
  untracked: number;
}

/**
 * Хвост неотвеченных реплик клиента. Чистая функция — проверяется без базы.
 *
 * Ответом считается любая ДОСТАВЛЕННАЯ реплика с нашей стороны — бот, агент из CRM,
 * сотрудник из приложения мессенджера. Реплика бота с `deliveryStatus: "failed"`
 * клиенту не дошла — молчание продолжается. Реплику клиента, записанную самим кодом
 * (`silentCapture`, тихий приём номера), клиент не писал — она не начинает эпизод.
 * Реплика без отметки времени (до 01.08.2026) начало доказать не может — нет эпизода.
 */
export function waitingEpisodeOf(messages: unknown): WaitingEpisode | null {
  if (!Array.isArray(messages)) return null;
  // Старый путь промолчал НАРОЧНО на повтор «не пишите мне» / «ок» после нашей фразы (quietTurn("opt_out") ставит
  // quietDecision на реплику клиента): никто не ждёт. Одна дверь для «клиент ждёт» и сторожа молчания бота.
  const lastOwn = [...messages].reverse().find((m) => (m as StoredMessage | null)?.role === "user") as StoredMessage | undefined;
  if (lastOwn?.quietDecision === "opt_out") return null;
  let since: Date | null = null;
  const eventKeys: string[] = [];
  let untracked = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as StoredMessage | null;
    if (!m || typeof m !== "object") continue;
    if (m.role === "assistant") {
      if (m.deliveryStatus === "failed") continue;
      break;
    }
    if (m.role !== "user" || m.silentCapture === true) continue;
    const at = typeof m.at === "string" ? new Date(m.at) : null;
    if (!at || Number.isNaN(at.getTime())) return null;
    since = at;
    const key = m.customerPropertyAdmission?.eventKey;
    if (typeof key === "string") eventKeys.push(key);
    else untracked++;
  }
  return since ? { since, eventKeys, untracked } : null;
}

/**
 * ЭПИЗОД УЖЕ СИГНАЛИЛИ, А КЛИЕНТ ПИШЕТ СНОВА (28.11.2026, Б1; прод 4d0fb76f: клиент писал 24.11, 26.11 и 28.11 без ответа,
 * сигнал был один — 24.11). Новый эпизод начинается с первой реплики клиента не раньше `rearmMs` после прошлого сигнала
 * (`signalledFor`, отметка эпизода). Реплика того же хвоста раньше этого срока — тот же эпизод, второго сигнала нет.
 * Чистая функция; null — повода сигналить ещё раз нет.
 */
export function rearmedEpisodeOf(messages: unknown, signalledFor: Date, rearmMs: number): (WaitingEpisode & { last: Date }) | null {
  const episode = waitingEpisodeOf(messages);
  if (!episode || !Array.isArray(messages)) return null;
  const from = signalledFor.getTime() + rearmMs;
  let since: Date | null = null, last: Date | null = null;
  const eventKeys: string[] = [];
  let untracked = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as StoredMessage | null;
    if (!m || typeof m !== "object") continue;
    if (m.role === "assistant") {
      if (m.deliveryStatus === "failed") continue;
      break;
    }
    if (m.role !== "user" || m.silentCapture === true || typeof m.at !== "string") continue;
    const at = new Date(m.at);
    if (Number.isNaN(at.getTime()) || at.getTime() < from) continue;
    since = at;
    last ??= at;
    const key = m.customerPropertyAdmission?.eventKey;
    if (typeof key === "string") eventKeys.push(key);
    else untracked++;
  }
  // `last` — ключ отметки нового сигнала: последняя реплика клиента на момент сигнала. Следующий повтор — только на реплику
  // ещё через срок после неё, а не после начала ожидания (иначе каждый тик находил бы «новую» реплику).
  return since && last ? { since, eventKeys, untracked, last } : null;
}

/** Сколько ждёт клиент — словами для сотрудника: до двух часов минутами, дальше часами. */
export function waitedText(minutes: number): string {
  return minutes < 120 ? `${minutes} мин` : `${Math.round(minutes / 60)} ч`;
}

/**
 * Все неотвеченные реплики эпизода ядро удержало НАМЕРЕННО (по тикетам ядра; реплика без тикета намеренность не доказывает).
 * Одно правило на обе выборки сторожа молчания (первый сигнал и повтор). Чистая функция.
 */
export function episodeAllIntentional(episode: WaitingEpisode, intentionalKeys: ReadonlySet<string>): boolean {
  return episode.untracked === 0 && episode.eventKeys.every((k) => intentionalKeys.has(k));
}

/** escalate — модель сама решила «нужен сотрудник»; failed — ход бота сломался (лимит шагов,
 *  сбой, очередь сдалась); silence — сторож увидел молчание через 30 минут. */
/** follow_up — бот ответил клиенту «это скажет агент» / «агент позвонит» (15.11.2026): обещание правдиво, только
 *  если ответственный узнал. Эпизод — эта реплика клиента (`since`), а не окно в 6 ч: каждое обещание доходит. */
/** handover — канал без своего ядра (сайт): бот не ответил по существу и сказал клиенту, что передал сообщение
 *  сотруднику (lib/channelStaffAlert.ts); `why` — готовая фраза с причиной. */
export type ClientWaitingTrigger = "escalate" | "failed" | "silence" | "follow_up" | "handover";

/** A person (an agent in the CRM or staff from the messenger app) answered in the chat after `since`. Pure. */
/** Действующий сотрудник или null (уволенному пуш не шлём — следующий по лесенке). */
async function activeAgentOrNull(agentId: string | null): Promise<string | null> {
  if (!agentId) return null;
  const row = await prisma.agent.findUnique({ where: { id: agentId }, select: { isActive: true } }).catch(() => null);
  return row?.isActive ? agentId : null;
}

/** Действующие РОП, директор и админ — для строки в колокольчике без пуша. */
async function leadershipAgentIds(): Promise<string[]> {
  const rows = await prisma.agent.findMany({ where: { isActive: true, role: { in: [...CLIENT_WAITING_LEADERSHIP] } }, select: { id: true } });
  return rows.map(row => row.id);
}

/** Кто из сотрудников последним писал в этой переписке из CRM (ответ из приложения Meta сотрудника не называет). */
/**
 * Кому из руководства доходит сигнал «клиент ждёт» (владелец 20.11.2026: «лучше такие уведомления отправлять ропу тоже»):
 * РОП (роль HEAD_OF_SALES), директор и админ — одной очередью. Нет действующего РОПа — директор и админ, как раньше.
 */
export const CLIENT_WAITING_LEADERSHIP = ["HEAD_OF_SALES", "DIRECTOR", "ADMIN"] as const;

export function lastStaffWriterId(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const by = (messages[i] as { role?: string; by?: { kind?: string; agentId?: string } } | null)?.by;
    if (by?.kind === "agent" && typeof by.agentId === "string") return by.agentId;
  }
  return null;
}

export function humanRepliedSince(messages: unknown, since: Date): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some(raw => {
    const m = raw as { role?: unknown; at?: unknown; by?: { kind?: unknown } | null } | null;
    if (!m || m.role !== "assistant" || typeof m.at !== "string") return false;
    const kind = m.by && typeof m.by === "object" ? m.by.kind : undefined;
    return (kind === "agent" || kind === "manual") && new Date(m.at).getTime() > since.getTime();
  });
}
/**
 * `already` — this silence episode was claimed before (the watchdog, the core, an earlier tick): a person has been told, and a
 * caller that answers the customer with «передал сотруднику» may do so (review #223 R1-2). If that earlier sender then fails,
 * IT writes the per-chat error log below (review 0e463b02 N4). `skipped` — nobody was told. `excluded` — this chat gets no
 * staff signal by design: the customer opted out, the client is in the trash, or the chat is gone (review 0e463b02 N5).
 */
/** `self` — «Бот отвечает сам» (lib/botAnswersItself.ts): руководство не зовём, клиенту отвечает бот (без «передал сотруднику»). */
export type ClientWaitingOutcome = "agent" | "director" | "already" | "skipped" | "excluded" | "self";

/**
 * Вид сигнала для двери «Бот отвечает сам». follow_up/handover — клиент уже услышал «это скажет агент / передал»;
 * escalate/silence — клиент не получил НИЧЕГО; failed — ход сломался (техсбой). `alwaysTell` — аварийный рубильник канала.
 */
export function clientWaitingSignalKind(trigger: ClientWaitingTrigger, alwaysTell = false): StaffSignalKind {
  if (alwaysTell || trigger === "failed") return "technical";
  return trigger === "follow_up" || trigger === "handover" ? "answered_handover" : "unanswered";
}

const CHANNEL_NAME: Record<string, string> = {
  INSTAGRAM: "Instagram",
  FACEBOOK: "Facebook",
  WHATSAPP: "WhatsApp",
  TELEGRAM: "Telegram",
  WEBSITE: "чат сайта",
};

/**
 * Откуда переписка. Клиентский бот Meta и чат сайта — `BotConversation`; Telegram-бот
 * и Telegram Direct живут в своих таблицах (15.11.2026, В4 владельца: «никого не
 * пропускать» — до этого их молчание не видел ни один сторож).
 */
export type WaitingChatSource = "bot" | "telegram" | "telegramDirect";

/** Канал отметок эпизода для Telegram-таблиц: у них нет `silenceAlertFor`, а миграция ради отметки не нужна. */
const TELEGRAM_EPISODE_CLAIM = "client-waiting-telegram";

interface WaitingChat {
  /** Как переписку открывает инбокс (`/messages?open=`): у Telegram свой префикс. */
  openId: string;
  name: string;
  messages: unknown;
  agentId: string | null;
  /** Атомарно занять эпизод ДО отправки: true — этот вызов первый. */
  claim(since: Date): Promise<boolean>;
  /** Сигнал не ушёл — снять отметку, следующий тик попробует снова. */
  release(since: Date): Promise<void>;
  /** Ответить из CRM нельзя (Telegram Direct) — подсказка, где отвечать. */
  replyHint: string;
  /** Последний сигнал «клиент ждёт» по этой переписке (только BotConversation; у Telegram-таблиц нет). */
  lastAlertAt: Date | null;
  /** Клиент CRM — чтобы звонок после сигнала считался ответом (ревью #205, С-4). */
  clientId: string | null;
  /** У чата есть карточка (заявка уже есть) — для двери «Бот отвечает сам». */
  hasCard: boolean;
}

type WaitingClient = { id: string; assignedAgent: { id: string; isActive: boolean } | null;
  lastAgent: { id: string; isActive: boolean } | null } | null | undefined;
/** Поводы, где клиенту уже обещан человек: без закреплённого агента зовём и того, кто вёл клиента последним. */
const PERSON_PROMISED: ReadonlySet<OperatorStaffReason> = new Set(["complaint", "promise_unkept"]);

/**
 * ЧЕЙ ЭТО КЛИЕНТ (разбор суток 23.11.2026, C6: жалоба собственника «Апи Сурае не отвечает» ушла только руководству — у
 * карточки продавца нет закреплённого агента, хотя его объект ведёт агент). Действующий: закреплённый агент карточки → агент
 * объекта, который этот клиент продаёт (Property.sellerClientId, свежий) → для жалобы и невыполненного обещания — агент,
 * который вёл клиента последним (Client.lastAgentId). Никого — null (руководство).
 */
async function responsibleAgent(client: WaitingClient, staffReason: OperatorStaffReason | null): Promise<string | null> {
  if (!client) return null;
  if (client.assignedAgent?.isActive) return client.assignedAgent.id;
  const property = await prisma.property.findFirst({ where: { sellerClientId: client.id, deletedAt: null, assignedAgent: { isActive: true } },
    orderBy: { updatedAt: "desc" }, select: { assignedAgentId: true } }).catch(() => null);
  if (property?.assignedAgentId) return property.assignedAgentId;
  return staffReason && PERSON_PROMISED.has(staffReason) && client.lastAgent?.isActive ? client.lastAgent.id : null;
}

/**
 * Opting out means «the bot does not write first» (messengers/conversation.ts): it silences the bot's own nudges (`silence`,
 * `follow_up`), never a person when the customer is the one waiting (`handover`, `failed`, `escalate`; review N2–N5 #2).
 */
// 24.12.2026 (поток O, ревью): «клиент ждёт» (silence) по собственному новому сообщению отмеченного идёт; глушится только
// «напомнить» (follow_up и повтор repeatClientWaiting).
const OPT_OUT_SILENCES: ReadonlySet<ClientWaitingTrigger> = new Set(["follow_up"]);
/**
 * Lead-only mode (owner 13.11.2026: «никаких уведомлений не надо никому высылать пока он не станет лидом»): before a card
 * the bot's own «the agent will tell» / «a person is needed» signals are not sent. The mode answers such turns itself (a phone
 * ask, or a lead on a WhatsApp number). Failures (`failed`) and the 30-minute watchdog (`silence`) stay: those are faults, not
 * leads. A vacancy chat keeps the recruiter's path (`jobTopic`).
 *
 * Решение оператора приёма заявок «звать человека» (`staffReason`: жалоба, грубость — SPEC, случаи 22 и 26) это правило
 * НЕ глушит: клиенту уже сказано «Ваше сообщение увидит руководитель» / «продолжит наш сотрудник», и это обещание
 * правдиво, только если человек правда узнал (20.11.2026, живой диалог 19.11: жалоба до заявки, сигнала не было никому).
 */
const LEAD_ONLY_QUIET: ReadonlySet<ClientWaitingTrigger> = new Set(["follow_up", "escalate"]);


async function loadWaitingChat(source: WaitingChatSource, id: string, trigger: ClientWaitingTrigger, jobTopic = false,
  staffReason: OperatorStaffReason | null = null): Promise<WaitingChat | null> {
  const client = { select: { id: true, fullName: true, deletedAt: true, assignedAgent: { select: { id: true, isActive: true } },
    lastAgent: { select: { id: true, isActive: true } } } } as const;
  if (source === "bot") {
    const chat = await prisma.botConversation.findUnique({
      where: { id },
      select: { id: true, name: true, channel: true, messages: true, optedOutAt: true, silenceAlertFor: true, clientId: true, client },
    });
    if (!chat || chat.optedOutAt && OPT_OUT_SILENCES.has(trigger) || chat.client?.deletedAt) return null;
    if (!chat.clientId && !jobTopic && !staffReason && LEAD_ONLY_QUIET.has(trigger) && await leadOnlyQuietBeforeLead(chat.channel)) return null;
    const previous = chat.silenceAlertFor;
    return {
      openId: chat.id,
      name: chat.client?.fullName?.trim() || chatNameForStaff(chat.name) || `клиент из ${CHANNEL_NAME[chat.channel] ?? chat.channel}`,
      messages: chat.messages,
      agentId: await responsibleAgent(chat.client, staffReason),
      replyHint: "Ответьте клиенту.",
      lastAlertAt: previous,
      clientId: chat.clientId,
      hasCard: !!chat.clientId,
      async claim(since) {
        if (previous && previous.getTime() >= since.getTime()) return false;
        const claimed = await prisma.botConversation.updateMany({
          where: { id: chat.id, OR: [{ silenceAlertFor: null }, { silenceAlertFor: { lt: since } }] },
          data: { silenceAlertFor: since },
        });
        return claimed.count === 1;
      },
      async release(since) {
        await prisma.botConversation.updateMany({ where: { id: chat.id, silenceAlertFor: since }, data: { silenceAlertFor: previous } });
      },
    };
  }
  const chat = source === "telegram"
    ? await prisma.telegramConversation.findUnique({ where: { id }, select: { id: true, username: true, messages: true, client } })
    : await prisma.telegramDirectConversation.findUnique({ where: { id }, select: { id: true, username: true, messages: true, client } });
  if (!chat || chat.client?.deletedAt) return null;
  const key = (since: Date) => `${source}:${chat.id}:${since.toISOString()}`;
  return {
    openId: `${source === "telegram" ? TG_PREFIX : TG_DIRECT_PREFIX}${chat.id}`,
    name: chat.client?.fullName?.trim() || (chat.username ? `@${chat.username}` : "клиент из Telegram"),
    messages: chat.messages,
    agentId: await responsibleAgent(chat.client, staffReason),
    // Telegram Direct из CRM не отвечает (инбокс: canReply=false) — честно говорим, где отвечать.
    replyHint: source === "telegram" ? "Ответьте клиенту." : "Ответьте клиенту в Telegram — из CRM в эту переписку ответить нельзя.",
    lastAlertAt: null,
    // follow_up по звонку проверяется только при lastAlertAt — у Telegram-таблиц его нет.
    clientId: null,
    hasCard: !!chat.client,
    async claim(since) {
      const claimed = await prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt","completedAt")
        VALUES (${randomUUID()},${TELEGRAM_EPISODE_CLAIM},${key(since)},now(),now()) ON CONFLICT ("channel","messageId") DO NOTHING`;
      return claimed === 1;
    },
    async release(since) {
      await prisma.processedMessage.deleteMany({ where: { channel: TELEGRAM_EPISODE_CLAIM, messageId: key(since) } });
    },
  };
}

/**
 * ОДНА ДВЕРЬ: сказать ответственному, что клиент ждёт ответа. Идемпотентна по
 * эпизоду молчания: второй вызов на тот же эпизод (ядро + сторож, два тика)
 * ничего не шлёт. Одна и та же для всех таблиц переписок (`source`).
 */
export async function alertClientWaiting(input: {
  conversationId: string;
  /** По умолчанию — `BotConversation` (Meta и чат сайта). */
  source?: WaitingChatSource;
  trigger: ClientWaitingTrigger;
  /** Для failed и handover: почему бот не ответил, простыми словами (без служебных кодов). */
  why?: string;
  /** Для follow_up: время реплики клиента, на которую бот пообещал агента (ключ эпизода). */
  since?: Date;
  /** Разговор о вакансии: режим «только заявки» его сигналы не глушит (ведёт рекрутер). */
  jobTopic?: boolean;
  /** Аварийный рубильник канала (CUSTOMER_AGENT_CHANNEL_OFF): бот молчит, человек обязан узнать при любой настройке. */
  alwaysTell?: boolean;
  /**
   * Человека звать обязательно при любом положении «Бот отвечает сам»: решение оператора приёма заявок (грубость, жалоба —
   * docs/bot-operator/SPEC.md, случаи 22 и 26; оператор — один хозяин разговора) или ответ, который обещал агента и не был
   * заменён (в нём факты или подтверждение действия). Сведение #283 с #311, 19.11.2026.
   */
  staffRequired?: boolean;
  /**
   * Оператор приёма заявок зовёт человека по делу (SPEC, случаи 22 и 26). Сигнал идёт и до заявки в режиме «только заявки»,
   * и повторно по тому же чату; текст называет причину. Жалобу видит руководство (клиенту обещано «увидит руководитель»):
   * агенту карточки (если он есть) и копией руководству; без агента — руководству. Срочность обычная (ночью не будит).
   * Подразумевает `staffRequired`.
   */
  staffReason?: OperatorStaffReason;
  /** Номер клиента известен, а заявки нет: при «бот отвечает сам» человек всё равно узнаёт (lib/botAnswersItself.ts). */
  phoneKnown?: boolean;
  /** Повторный сигнал по долгому ожиданию (28.11.2026): с какого момента клиент ждёт на самом деле — для слов «ждёт N ч»,
   *  ключ эпизода при этом — `since` (новая реплика клиента). */
  waitingSince?: Date;
  now?: Date;
}): Promise<ClientWaitingOutcome> {
  const now = input.now ?? new Date();
  const staffReason = input.staffReason ?? null;
  const chat = await loadWaitingChat(input.source ?? "bot", input.conversationId, input.trigger, input.jobTopic === true, staffReason);
  if (!chat) return "excluded";
  /**
   * «БОТ ОТВЕЧАЕТ САМ» (владелец 18.11.2026): руководство про чат без карточки и без своего агента не зовём — ни «агент
   * уточнит», ни «передал сотруднику» (клиенту бот уже ответил). Клиент совсем без ответа (escalate/silence) — сбой, сигнал
   * как раньше, один на эпизод. Агент своего клиента, карточка без агента, техсбой, аварийный рубильник и вакансия — как раньше.
   */
  const signal = { kind: clientWaitingSignalKind(input.trigger, input.alwaysTell === true || input.staffRequired === true || !!staffReason), ownAgent: !!chat.agentId, hasCard: chat.hasCard,
    phoneKnown: input.phoneKnown === true };
  // Настройку читаем, только когда она может что-то решить (техсбой, свой агент и карточка проходят при любом положении).
  const selfAnswer = !input.jobTopic && staffSignalAllowed({ on: true, ...signal }) === false &&
    !staffSignalAllowed({ on: await loadBotAnswersItself(), ...signal });
  if (selfAnswer) return "self";
  const episode = waitingEpisodeOf(chat.messages);
  // Ядро держит ход ДО записи ответа, но реплика клиента к этому моменту уже в
  // истории; нет её (или нет времени) — для эскалации начало эпизода «сейчас».
  // Сигнал оператора (жалоба, «не понял», переписка сотрудника…) — ключ эпизода = начало неотвеченной серии сообщений
  // клиента, а не время этого сообщения: пять сообщений подряд — один сигнал (ревью #333, второй круг).
  const since = (staffReason ? episode?.since : null) ?? input.since ?? episode?.since ?? (input.trigger !== "silence" ? now : null);
  if (!since) return "skipped";
  // «Агент уточнит» — one CRITICAL per chat until a person answers in the chat (re-review #201, Н-нов-3; owner: rarely
  // disturb people): three empty searches in a row are one signal, not three.
  // A completed CALL after the previous signal is an answer too (review #205, С-4): the agent who phoned the customer learns
  // about the NEXT promise "the agent will tell", instead of never hearing of this chat again.
  // Жалоба и грубость — новый повод, а не повтор «агент уточнит»: прошлый неотвеченный сигнал их не глушит.
  if (input.trigger === "follow_up" && !staffReason && chat.lastAlertAt && !humanRepliedSince(chat.messages, chat.lastAlertAt)) {
    const called = chat.clientId ? (await fetchLastCallContactByClient([chat.clientId])).get(chat.clientId) : undefined;
    if (!called || called.getTime() <= chat.lastAlertAt.getTime()) return "skipped";
  }

  // Выключатель «Клиент молчит 30 минут» (19.11.2026) гасит ТОЛЬКО напоминание сторожа молчания.
  // Сигналы о поломке бота и передаче сотруднику (escalate, failed, handover) и «агент уточнит»
  // (follow_up) идут всегда: клиенту уже сказали «передал сотруднику» или ответ не ушёл, это не напоминание.
  if (input.trigger === "silence" && !(await automationSwitchOn("notifyClientWaitingEnabled"))) return "skipped";

  // Атомарная метка эпизода ДО отправки: два одновременных вызова не пройдут оба. Проигравший — «уже сказали» (R1-2).
  if (!(await chat.claim(since))) return "already";

  const name = chat.name;
  const waitedMin = Math.max(0, Math.round((now.getTime() - (input.waitingSince ?? since).getTime()) / 60_000));
  const answerHint = chat.replyHint === "Ответьте клиенту." ? "Ответьте клиенту или позвоните." : chat.replyHint;
  const body =
    // Фраза клиенту — из того же набора, откуда её берёт оператор (ai/operator/phrases.ts): разговор закрыт после неё,
    // поэтому звучал первый вариант.
    staffReason === "complaint"
      ? `${name}: клиент жалуется. Бот ответил «${OPERATOR_PHRASES.complaint_ack.ru[0]}» и дальше молчит. ${answerHint}`
      : staffReason === "rude"
      ? `${name}: клиент написал грубо. Бот ответил «${OPERATOR_PHRASES.rude_calm.ru[0]}» и дальше молчит. ${answerHint}`
      : staffReason === "staff_thread"
      ? `${name}: клиент написал в переписку, которую вы ведёте. Бот не вмешивается, ответьте клиенту.`
      : staffReason === "unclear"
      ? `${name}: бот дважды не понял, что нужно клиенту, и замолчал. ${answerHint}`
      : staffReason === "attachments"
      ? `${name}: клиент присылает вложения без слов, бот ответил один раз и дальше молчит. ${answerHint}`
      : staffReason === "closed_followup"
      ? `${name}: клиент снова пишет после жалобы или грубости; бот молчит. ${answerHint}`
      : staffReason === "repeat_question"
      ? `${name}: клиент повторяет тот же вопрос (где работаем, часы, кто мы); бот второй раз отвечать не стал. ${answerHint}`
      : staffReason === "repeat_shield"
      ? `${name}: клиент пишет снова, а все формулировки ответа уже звучали сегодня, поэтому бот молчит. ${answerHint}`
      : staffReason === "promise_unkept"
      ? `${name}: клиенту обещали связаться, ни звонка, ни ответа в переписке так и не было, а он снова пишет. Бот второй раз не обещает. ${answerHint}`
      : staffReason === "no_phone"
      ? `${name}: клиент пишет, но номер не оставил; бот дал номер офиса и больше не просит. ${answerHint}`
      : input.trigger === "follow_up"
      // Подсказка, где отвечать (Telegram Direct: из CRM нельзя), потерялась при своде #201 с #198 — возвращена 16.11.
      ? `${name}: бот ответил клиенту, что это уточнит агент. ${chat.replyHint === "Ответьте клиенту." ? "Ответьте клиенту или позвоните." : chat.replyHint}`
      : input.trigger === "escalate"
      ? `${name}: бот решил, что нужен сотрудник, и не ответил. ${chat.replyHint}`
      : input.trigger === "handover"
      // Клиент уже услышал «передал сотруднику» (ревью #223 N8): не «бот не ответил», а «ответьте вы».
      ? `${name}: ${input.why ?? "бот передал разговор сотруднику: ответьте клиенту сами."}` +
        (chat.replyHint === "Ответьте клиенту." ? "" : ` ${chat.replyHint}`)
      : input.trigger === "failed"
        // Правда о причине (ревью 193-3, 15.11): бот сломался, а не «решил».
        ? `${name}: ${input.why ?? "бот не смог подготовить ответ"} — клиент без ответа. ${chat.replyHint}`
        : `${name}: ждёт ответа в переписке ${waitedText(waitedMin)}.` +
          (input.waitingSince ? " Клиент написал снова, а ответа так и нет." : " Ни бот, ни сотрудник не ответили.") +
          (chat.replyHint === "Ответьте клиенту." ? "" : ` ${chat.replyHint}`);
  const url = `/messages?open=${chat.openId}`;
  const tag = `client-waiting-${chat.openId}`;
  const agent = chat.agentId;
  // «Клиенту обещали связаться» — отдельная поправка 23.11.2026 (слепое ревью, В2): прежний ход засчитывал звонок только
  // закреплённого агента карточки (Client.lastAgentAttemptAt), а не любой звонок по номеру; эпизод к тому же кончается
  // после каждого ответа бота, так что следующее сообщение клиента открывает новый — и сигнал мог уходить на КАЖДОЕ
  // сообщение клиента все 90 дней (разбор суток, C6). Пока первопричину не поправили, сигнал этого вида — не чаще раза в
  // сутки на переписку (shouldAlert по тому же tag, которым этот же ход помечает уже созданные записи ниже).
  if (staffReason === "promise_unkept" && !(await shouldAlert(tag, 24 * 60 * 60_000, now))) return "skipped";
  // Просрочена задача «Дозвониться» (lib/mustReach.ts): один сигнал на обязанность, следующий — только если прошёл ещё
  // рабочий день и клиент снова напомнил (ревью 24.12, п.4). Нет такой задачи — прежнее правило выше.
  if (staffReason === "promise_unkept" && chat.clientId) {
    const { claimMustReachSignal } = await import("./mustReach.js");
    if ((await claimMustReachSignal(chat.clientId, now).catch(() => "none" as const)) === "already") return "skipped";
  }

  try {
    if (staffReason) {
      // ЛЕСЕНКА СИГНАЛОВ (владелец 20.11.2026: «бот полностью со всеми сам справлялся и руководителя просто так не дергал»;
      // «лучше такие уведомления отправлять ропу тоже»). ИНВАРИАНТ: клиент никогда не остаётся без ответа бота И без сигнала
      // живому человеку. Первым — действующий агент: сотрудник, который сам ведёт эту переписку, иначе агент карточки. Нет
      // агента — руководство (РОП, директор, админ): жалоба и грубость (клиенту обещан сотрудник/руководитель) — очередью
      // тревог, несрочно (`info`, ночью не будит); «не понял», вложения, «клиент пишет в переписку сотрудника» — только строкой
      // в колокольчике, без пуша (общий список «ждут человека»; дневная сводка — ветка Б). Жалоба — ещё и копией руководству.
      const writer = staffReason === "staff_thread" ? await activeAgentOrNull(lastStaffWriterId(chat.messages)) : null;
      const target = writer ?? agent;
      const promisedPerson = staffReason === "complaint" || staffReason === "rude" || staffReason === "promise_unkept";
      // Жалоба и невыполненное обещание связаться — агенту И копией руководству (РОП, директор, админ): агент уже не справился.
      const toLeadership = staffReason === "complaint" || staffReason === "promise_unkept" || (!target && promisedPerson);
      if (!target && !toLeadership) {
        const leaders = await leadershipAgentIds();
        if (!leaders.length) throw new Error("нет ни агента, ни руководства для сигнала");
        await createNotificationsStrict(leaders, { kind: "message", title: "💬 Клиент ждёт человека", body, url, tag });
        return "director";
      }
      const leadershipTitle = staffReason === "complaint" ? "💬 Жалоба клиента"
        : staffReason === "promise_unkept" ? "💬 Клиенту обещали связаться, никто не связался" : "💬 Клиент ждёт ответа, агента нет";
      const queued = toLeadership ? await enqueueDirectorAlert({ title: leadershipTitle,
        body, url, kind: "message", level: "CRITICAL", severity: "info", tag, recipientRoles: [...CLIENT_WAITING_LEADERSHIP],
        ...(target ? { excludeAgentId: target } : {}) }) : false;
      let agentTold = false;
      if (target) {
        try {
          await sendPushToAgent(target, { kind: "message", level: "CRITICAL", title: staffReason === "complaint" ? "💬 Жалоба клиента"
            : staffReason === "promise_unkept" ? "💬 Клиенту обещали связаться" : "💬 Клиент ждёт ответа",
            body, url, tag });
          agentTold = true;
        } catch (err) {
          // Руководство уже в очереди — эпизод не снимаем (повтор продублировал бы копию); без копии — общий путь сбоя ниже.
          if (!queued) throw err;
        }
      }
      if (!queued && !agentTold) throw new Error("очередь тревог руководству недоступна");
      if (staffReason === "complaint" && !queued) {
        // Агент узнал, а копия руководству не встала: обещание «увидит руководитель» под угрозой — запись в журнал.
        void logSystemError("api", `Жалоба клиента: копия руководству не встала в очередь (переписка ${chat.openId}).`,
          { dedupKey: `client-complaint-copy-failed:${chat.openId}`, url });
      }
      return agentTold ? "agent" : "director";
    }
    if (agent) {
      await sendPushToAgent(agent, { kind: "message", level: "CRITICAL", title: "💬 Клиент ждёт ответа", body, url, tag });
      return "agent";
    }
    const queued = await enqueueDirectorAlert({
      title: "💬 Клиент ждёт ответа, агента нет",
      body,
      url,
      kind: "message",
      level: "CRITICAL",
      severity: "critical",
      tag,
      recipientRoles: [...CLIENT_WAITING_LEADERSHIP],
    });
    if (!queued) throw new Error("очередь тревог руководству недоступна");
    return "director";
  } catch (err) {
    // Сигнал не ушёл — снимаем метку эпизода, следующий тик попробует снова.
    await chat.release(since).catch(() => {});
    // A caller that lost the mark to this send was told `already` and may have answered the customer «передал сотруднику»;
    // that line closes the episode, so no later tick retries (review 0e463b02 N4). This entry is then the only signal: one
    // per chat: its own key, so every such chat is a «new problem» push, not a quiet repeat of one channel-wide entry.
    void logSystemError(
      "api",
      `Сигнал «клиент ждёт ответа» не отправлен (переписка ${chat.openId}): ${err instanceof Error ? err.message : String(err)}. ` +
        `Клиенту могли уже ответить «передал сотруднику» — откройте переписку и ответьте сами.`,
      { dedupKey: `client-waiting-alert-failed:${chat.openId}`, url }
    );
    return "skipped";
  }
}

export interface ClientSilenceSweepResult {
  checked: number;
  alerted: number;
  skippedOffHours: boolean;
}

/**
 * СТОРОЖ МОЛЧАНИЯ — тик крона. Только в часы раздачи (то же окно, что у круга
 * лидов и у тихих часов пушей, lib/workingHours.ts): ночью отвечать некому, а
 * утренний первый тик подберёт ночные эпизоды.
 */
export async function runClientSilenceSweep(now: Date = new Date()): Promise<ClientSilenceSweepResult> {
  if (!(await isWithinWorkingHours(now))) return cronSkipped("hours", "нерабочее время", { checked: 0, alerted: 0, skippedOffHours: true });
  // Выключатель «Клиент ждёт ответа» (19.11.2026): выключено — сторож молчания (и повтор) не ходит.
  if (!(await automationSwitchOn("notifyClientWaitingEnabled"))) return cronSkipped("off", "выключатель", { checked: 0, alerted: 0, skippedOffHours: false });
  const bot = await sweepBotConversations(now);
  // Telegram-бот и Telegram Direct — тот же сторож и та же дверь (15.11.2026, В4); свой рубильник.
  const telegram = await sweepTelegramConversations(now);
  return { checked: bot.checked + telegram.checked, alerted: bot.alerted + telegram.alerted, skippedOffHours: false };
}

/** Рубильник «Telegram: клиент без ответа — сказать человеку» (Settings.telegramSilenceWatchEnabled). */
export async function isTelegramSilenceWatchEnabled(): Promise<boolean> {
  const s = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { telegramSilenceWatchEnabled: true } });
  return s?.telegramSilenceWatchEnabled ?? true;
}

/**
 * Telegram-бот (TelegramConversation) и Telegram Direct (TelegramDirectConversation).
 * Тикетов ядра у них нет, поэтому намеренное молчание ядра здесь не различается: любой
 * хвост реплик клиента без ответа дольше CLIENT_WAITING_MINUTES — сигнал. Спам, звонок
 * агента после реплики и клиент в корзине — как у основной выборки.
 */
async function sweepTelegramConversations(now: Date): Promise<{ checked: number; alerted: number }> {
  if (!(await isTelegramSilenceWatchEnabled())) return { checked: 0, alerted: 0 };
  // Окно то же, что у остальных каналов: с рубильником «следить трое суток» (29.11.2026; #531 расширил только основную выборку,
  // а Telegram остался на сутках без причины: сигнал на эпизод ставится один раз и навсегда — `claim`, ProcessedMessage, —
  // повторов от длинного окна не будет).
  const since = new Date(now.getTime() - ((await automationSwitchOn("clientWaitingLongWatchEnabled")) ? LONG_LOOKBACK_MS : LOOKBACK_MS));
  type Row = { id: string; messages: unknown; leadDraft: unknown; clientId: string | null };
  const [bots, direct] = await Promise.all([
    prisma.$queryRaw<Row[]>`
      SELECT t.id, t.messages, t."leadDraft", t."clientId"
      FROM "TelegramConversation" t LEFT JOIN "Client" c ON c.id = t."clientId"
      WHERE t."lastMessageAt" >= ${since} AND c."deletedAt" IS NULL
        AND jsonb_typeof(t.messages) = 'array' AND jsonb_array_length(t.messages) > 0
        AND (t.messages -> -1 ->> 'role' = 'user'
          OR (t.messages -> -1 ->> 'role' = 'assistant' AND t.messages -> -1 ->> 'deliveryStatus' = 'failed'))
      ORDER BY t."lastMessageAt" ASC LIMIT ${SWEEP_LIMIT}`,
    prisma.$queryRaw<Row[]>`
      SELECT t.id, t.messages, t."leadDraft", t."clientId"
      FROM "TelegramDirectConversation" t LEFT JOIN "Client" c ON c.id = t."clientId"
      WHERE t."lastMessageAt" >= ${since} AND c."deletedAt" IS NULL
        AND jsonb_typeof(t.messages) = 'array' AND jsonb_array_length(t.messages) > 0
        AND (t.messages -> -1 ->> 'role' = 'user'
          OR (t.messages -> -1 ->> 'role' = 'assistant' AND t.messages -> -1 ->> 'deliveryStatus' = 'failed'))
      ORDER BY t."lastMessageAt" ASC LIMIT ${SWEEP_LIMIT}`,
  ]);
  const threshold = now.getTime() - CLIENT_WAITING_MINUTES * 60_000;
  const due: Array<{ id: string; source: WaitingChatSource; clientId: string | null; since: Date }> = [];
  for (const [source, rows] of [["telegram", bots], ["telegramDirect", direct]] as const) {
    for (const row of rows) {
      const episode = waitingEpisodeOf(row.messages);
      if (!episode || episode.since.getTime() > threshold) continue;
      const draft = row.leadDraft;
      const spam = draft && typeof draft === "object" && !Array.isArray(draft) ? (draft as Record<string, unknown>).spamMute : undefined;
      if (customerSpamMuteActive(customerSpamMuteFrom(spam), now)) continue;
      // Бот Telegram промолчал НАМЕРЕННО («ок, спасибо» без нашего вопроса, повтор чужого поста, повтор фото) —
      // тот же признак, по которому молчит сам бот (messengers/replyChain.ts::silentTurnReason), не второй список.
      if (telegramSilenceIntended(row.messages, episode.since)) continue;
      due.push({ id: row.id, source, clientId: row.clientId, since: episode.since });
    }
  }
  if (!due.length) return { checked: bots.length + direct.length, alerted: 0 };
  const lastCall = await fetchLastCallContactByClient([...new Set(due.map((d) => d.clientId).filter((id): id is string => !!id))]);
  let alerted = 0;
  for (const d of due) {
    try {
      const called = d.clientId ? lastCall.get(d.clientId) : undefined;
      if (called && called.getTime() > d.since.getTime()) continue;
      const outcome = await alertClientWaiting({ conversationId: d.id, source: d.source, trigger: "silence", now });
      if (outcome === "agent" || outcome === "director") alerted++;
    } catch (err) {
      reportCronRowError("Сторож «клиент ждёт ответа» (Telegram)", d.id, err, due.length);
    }
  }
  return { checked: bots.length + direct.length, alerted };
}

/** Хвост реплик клиента — то, на что бот Telegram молчит по своему же правилу. Чистая функция. */
export function telegramSilenceIntended(messages: unknown, since: Date): boolean {
  if (!Array.isArray(messages)) return false;
  const start = messages.findIndex((m) => {
    const at = (m as { at?: unknown } | null)?.at;
    return (m as { role?: unknown } | null)?.role === "user" && typeof at === "string" && new Date(at).getTime() === since.getTime();
  });
  if (start < 0) return false;
  const tail = messages.slice(start) as Array<Record<string, unknown>>;
  const text = tail.filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n").trim();
  const hasMedia = tail.some((m) => m.role === "user" && (m.attachments !== undefined || m.media !== undefined || m.photo !== undefined));
  return silentTurnReason({ text, hasMedia, history: messages.slice(0, start) as ChatMessage[] }) !== null;
}

async function sweepBotConversations(now: Date): Promise<{ checked: number; alerted: number }> {
  // Рубильник «Клиент без ответа: следить трое суток» (28.11.2026, Б1): окно трое суток и повторный сигнал, когда клиент
  // снова пишет через CLIENT_WAITING_REARM_HOURS после прошлого сигнала. Выключен — как раньше.
  const longWatch = await automationSwitchOn("clientWaitingLongWatchEnabled");

  // Предвыборка в базе: последняя реплика — клиента (или недоставленный ответ бота),
  // переписка свежая, не отписан. Хвост и эпизод считает waitingEpisodeOf.
  const rows = await prisma.$queryRaw<
    Array<{ id: string; messages: unknown; leadDraft: unknown; silenceAlertFor: Date | null; clientId: string | null; pausedUntil: Date | null }>
  >`
    SELECT bc.id, bc.messages, bc."leadDraft", bc."silenceAlertFor", bc."clientId", bc."pausedUntil"
    FROM "BotConversation" bc
    LEFT JOIN "Client" c ON c.id = bc."clientId"
    WHERE bc."lastMessageAt" >= ${new Date(now.getTime() - (longWatch ? LONG_LOOKBACK_MS : LOOKBACK_MS))}
      -- «не пишите мне» (optedOutAt) — запрет НАШЕЙ инициативы, не ответа на сообщение человека (поток O, ревью 24.12.2026): отмеченный, который сам ждёт, — сигнал; тихий ход на повтор отказа отсекает waitingEpisodeOf.
      AND c."deletedAt" IS NULL
      AND jsonb_typeof(bc.messages) = 'array'
      AND jsonb_array_length(bc.messages) > 0
      AND (
        bc.messages -> -1 ->> 'role' = 'user'
        OR (bc.messages -> -1 ->> 'role' = 'assistant' AND bc.messages -> -1 ->> 'deliveryStatus' = 'failed')
      )
    -- Ещё ни разу не сигналившие — первыми: уже сказанное о прошлом эпизоде не должно
    -- вытеснить из предела новое молчание.
    ORDER BY (bc."silenceAlertFor" IS NOT NULL) ASC, bc."lastMessageAt" ASC
    LIMIT ${SWEEP_LIMIT}
  `;

  const threshold = now.getTime() - CLIENT_WAITING_MINUTES * 60_000;
  /** Повторный сигнал по долгому ожиданию: эпизод — новые реплики, `waitingSince` — с какого момента клиент ждёт на самом
   *  деле, `mark` — ключ отметки (последняя реплика клиента сейчас). */
  const due: Array<{ id: string; clientId: string | null; episode: WaitingEpisode; waitingSince?: Date; mark?: Date }> = [];
  const repeat: Array<{ id: string; clientId: string | null; episode: WaitingEpisode }> = [];
  for (const row of rows) {
    const episode = waitingEpisodeOf(row.messages);
    if (!episode || episode.since.getTime() > threshold) continue;
    const draft = row.leadDraft;
    const spam = draft && typeof draft === "object" && !Array.isArray(draft) ? (draft as Record<string, unknown>).spamMute : undefined;
    if (customerSpamMuteActive(customerSpamMuteFrom(spam), now)) continue;
    if (row.silenceAlertFor && row.silenceAlertFor.getTime() >= episode.since.getTime()) {
      // Сигнал по этому ожиданию уже был, а клиент написал снова через 6+ часов и ждёт 30+ минут: ещё один сигнал (Б1).
      const again = longWatch ? rearmedEpisodeOf(row.messages, row.silenceAlertFor, CLIENT_WAITING_REARM_MS) : null;
      if (again && again.since.getTime() <= threshold) {
        due.push({ id: row.id, clientId: row.clientId, episode: again, waitingSince: episode.since, mark: again.last });
        continue;
      }
      // Already signalled once. A person TOOK this chat (the bot is paused) and the customer is still unanswered:
      // the second, last signal (repeatClientWaiting). The bot stays paused (owner decision on the pause unchanged).
      if (row.pausedUntil && row.pausedUntil.getTime() > now.getTime() && personTookChat(row.messages) &&
          now.getTime() - episode.since.getTime() <= REPEAT_EPISODE_MAX_AGE_MS) {
        repeat.push({ id: row.id, clientId: row.clientId, episode });
      }
      continue;
    }
    due.push({ id: row.id, clientId: row.clientId, episode });
  }
  if (due.length === 0 && repeat.length === 0) return { checked: rows.length, alerted: 0 };

  // Намеренное молчание ядра: эпизод пропускаем, только если ВСЕ его реплики
  // удержаны намеренно. Одним запросом на пачку, не в цикле.
  const keys = [...new Set([...due, ...repeat].flatMap((d) => d.episode.eventKeys))];
  const tickets = keys.length
    ? await prisma.customerPropertyIngressTicket.findMany({ where: { eventKey: { in: keys } }, select: { eventKey: true, errorCode: true } })
    : [];
  const intentional = new Set(tickets.filter((t) => t.errorCode && INTENTIONAL_SILENCE_REASONS.has(t.errorCode)).map((t) => t.eventKey));
  // Звонок агента после первой неотвеченной реплики — разговор был, тоже одним запросом.
  const lastCall = await fetchLastCallContactByClient([...new Set([...due, ...repeat].map((d) => d.clientId).filter((id): id is string => !!id))]);

  let alerted = 0;
  for (const d of due) {
    try {
      const allIntentional = episodeAllIntentional(d.episode, intentional);
      if (allIntentional) continue;
      const called = d.clientId ? lastCall.get(d.clientId) : undefined;
      if (called && called.getTime() > d.episode.since.getTime()) continue;
      const outcome = await alertClientWaiting({ conversationId: d.id, trigger: "silence", now,
        ...(d.waitingSince && d.mark ? { since: d.mark, waitingSince: d.waitingSince } : {}) });
      if (outcome === "agent" || outcome === "director") alerted++;
    } catch (err) {
      reportCronRowError("Сторож «клиент ждёт ответа»", d.id, err, due.length);
    }
  }
  const repeatOn = repeat.length > 0 && (await loadBotPauseWatchSettings()).enabled;
  for (const d of repeatOn ? repeat : []) {
    try {
      const allIntentional = episodeAllIntentional(d.episode, intentional);
      if (allIntentional) continue;
      const called = d.clientId ? lastCall.get(d.clientId) : undefined;
      if (called && called.getTime() > d.episode.since.getTime()) continue;
      if ((await repeatClientWaiting({ conversationId: d.id, since: d.episode.since, now })) === "sent") alerted++;
    } catch (err) {
      reportCronRowError("Сторож «клиент ждёт ответа» (повтор)", d.id, err, repeat.length);
    }
  }
  return { checked: rows.length, alerted };
}

/**
 * ВЗЯЛ ЧАТ И НЕ ОТВЕТИЛ — ВТОРОЙ И ПОСЛЕДНИЙ СИГНАЛ (16.11.2026, аудит молчания: 3 горячие переписки, напр.
 * Arvan: клиентка ответила агенту про бюджет 15.11 13:48 и ждала 19 часов; бот на «вечной» паузе, первый пуш
 * ушёл один раз — и всё).
 *
 * Только для переписок, где бот на паузе (человек взял разговор), эпизод уже сигналили (silenceAlertFor), а
 * ответа всё нет CLIENT_WAITING_REPEAT_MINUTES с момента, когда сторож впервые увидел этот сигнал (сторож ходит
 * только в рабочие часы). Тогда — ответственному (если есть) И руководству, один раз на эпизод. Паузу не трогает:
 * решение владельца про паузу (botPauseWatch 24/72 ч) прежнее. Метки в «ProcessedMessage», без миграции:
 * `client-waiting-repeat-armed` (сторож впервые увидел сигнал) и `client-waiting-repeat` (повтор ушёл).
 */
export const CLIENT_WAITING_REPEAT_MINUTES = 120;
/** Only a fresh episode is repeated (review #205, С-2/М-3): no wake-up for old pauses right after a deploy (ФАКТ prod
 *  16.11: 2 such chats in the last 24 h), and the ProcessedMessage marks (cleaned after 3 days) never re-arm it. */
const REPEAT_EPISODE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * A PERSON took the chat (review #205, С-1): the last message from our side before the customer's unanswered tail is a
 * human's (an agent in the CRM or staff from the messenger app). A pause the bot set itself (repeat shield, off-topic
 * hand-over) is not "an employee took the chat" — that silence is the 30-minute sweep's, with its own words. Pure.
 */
export function personTookChat(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; by?: { kind?: unknown } | null } | null;
    if (!m || m.role !== "assistant") continue;
    const kind = m.by && typeof m.by === "object" ? m.by.kind : undefined;
    return kind === "agent" || kind === "manual";
  }
  return false;
}
const REPEAT_ARMED = "client-waiting-repeat-armed";
const REPEAT_SENT = "client-waiting-repeat";

export async function repeatClientWaiting(input: { conversationId: string; since: Date; now?: Date }): Promise<"sent" | "armed" | "skipped"> {
  const now = input.now ?? new Date();
  if (!(await automationSwitchOn("notifyClientWaitingEnabled"))) return "skipped";
  const key = `${input.conversationId}:${input.since.toISOString()}`;
  // Armed once: the timer starts when the sweep first sees the signalled episode, so a night message signalled at the
  // first morning tick is not repeated ten minutes later.
  await prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt","completedAt")
    VALUES (${randomUUID()},${REPEAT_ARMED},${key},${now},${now}) ON CONFLICT ("channel","messageId") DO NOTHING`;
  const armed = await prisma.processedMessage.findFirst({ where: { channel: REPEAT_ARMED, messageId: key }, select: { createdAt: true } });
  if (!armed || now.getTime() - armed.createdAt.getTime() < CLIENT_WAITING_REPEAT_MINUTES * 60_000) return "armed";
  const chat = await prisma.botConversation.findUnique({
    where: { id: input.conversationId },
    select: { id: true, name: true, channel: true, messages: true, optedOutAt: true, pausedUntil: true,
      client: { select: { fullName: true, deletedAt: true, assignedAgent: { select: { id: true, isActive: true } } } } },
  });
  if (!chat || chat.optedOutAt || chat.client?.deletedAt || !chat.pausedUntil || chat.pausedUntil <= now || !personTookChat(chat.messages)) return "skipped";
  if (now.getTime() - input.since.getTime() > REPEAT_EPISODE_MAX_AGE_MS) return "skipped";
  const episode = waitingEpisodeOf(chat.messages);
  if (!episode || episode.since.getTime() !== input.since.getTime()) return "skipped"; // answered meanwhile
  // Atomic: two ticks or two instances never both send.
  const claimed = await prisma.$executeRaw`INSERT INTO "ProcessedMessage" ("id","channel","messageId","createdAt","completedAt")
    VALUES (${randomUUID()},${REPEAT_SENT},${key},${now},${now}) ON CONFLICT ("channel","messageId") DO NOTHING`;
  if (claimed !== 1) return "skipped";
  const name = chat.client?.fullName?.trim() || chatNameForStaff(chat.name) || `клиент из ${CHANNEL_NAME[chat.channel] ?? chat.channel}`;
  const hours = Math.max(1, Math.round((now.getTime() - input.since.getTime()) / 3_600_000));
  const body = `${name}: переписку взял сотрудник, а клиент ждёт ответа уже ${hours} ч. Ответьте клиенту.`;
  const url = `/messages?open=${chat.id}`;
  const tag = `client-waiting-repeat-${chat.id}`;
  const agent = chat.client?.assignedAgent?.isActive ? chat.client.assignedAgent.id : null;
  let agentPushed = false;
  try {
    if (agent) { await sendPushToAgent(agent, { kind: "message", level: "CRITICAL", title: "💬 Клиент всё ещё ждёт ответа", body, url, tag }); agentPushed = true; }
    const queued = await enqueueDirectorAlert({ title: "💬 Клиент ждёт ответа после передачи сотруднику", body, url, kind: "message",
      level: "CRITICAL", severity: "critical", tag, recipientRoles: [...CLIENT_WAITING_LEADERSHIP], ...(agent ? { excludeAgentId: agent } : {}) });
    if (!queued && !agent) throw new Error("очередь тревог руководству недоступна");
    return "sent";
  } catch (err) {
    // Release only when NOBODY was told (review #205, М-5): a pushed agent must not get the same push again in 10 minutes.
    if (!agentPushed) await prisma.processedMessage.deleteMany({ where: { channel: REPEAT_SENT, messageId: key } }).catch(() => {});
    void logSystemError("api", `Повторный сигнал «клиент ждёт ответа» не отправлен: ${err instanceof Error ? err.message : String(err)}`,
      { dedupKey: "client-waiting-repeat-failed" });
    return "skipped";
  }
}
