import { z } from "zod";
import { prisma } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { readOperatorState, type OperatorRole } from "../ai/operator/index.js";
import { loadBotAnswerSwitches } from "../messengers/botChannels.js";
import { humanRepliedSince } from "./clientWaitingAlert.js";
import { maskPhonesInFreeText } from "./clientPhone.js";
import { dushanbeDateTimeString } from "./dushanbeTime.js";
import { NEWER_INPUT_PENDING, NEWER_INPUT_RESUMED } from "./customerNewerInboxInput.js";
import { CUSTOMER_NON_INPUT_TICKET_CODES } from "./customerIngressNonInput.js";
import { DIRECTOR_STEP_LABELS, isDirectorRuleStepKey, recognizeBotLine } from "./botDirectorRules.js";

/**
 * РАЗБОР ПЕРЕПИСКИ БОТА ДЛЯ ДИРЕКТОРА (28.11.2026, docs/bot-director-control.md).
 *
 * Директор присылает Шабнам скриншот «здесь ответили неправильно» или спрашивает «почему тут не ответили». Здесь —
 * только чтение: найти переписку по словам со скриншота (имени, номеру переписки), показать хвост (кто писал: клиент,
 * бот, сотрудник), какие шаги оператора стоят за словами бота, память оператора и, если бот молчал, причину простыми
 * словами. Решение «поправка или ошибка в коде» принимает Шабнам с директором, данные для него — отсюда.
 *
 * Телефоны в тексте маскируются, если у спросившего нет права видеть номер целиком.
 */

const LOOKBACK_DAYS = 30;
const MAX_FOUND = 5;
const TAIL = 12;

export interface FoundConversation { id: string; channel: string; name: string | null; lastMessageAt: string | null }

const uuidSchema = z.string().uuid();

/** Слова со скриншота в шаблон поиска: без кавычек и спецзнаков JSON, от 5 до 200 знаков. */
export function quoteForSearch(raw: string): string | null {
  const text = raw.normalize("NFC").replace(/["\\«»“”„]/gu, " ").replace(/\s+/gu, " ").trim();
  if (text.length < 5) return null;
  return text.slice(0, 200).replace(/[%_\\]/gu, ch => `\\${ch}`);
}

/**
 * ТЕКСТ СООБЩЕНИЙ ПЕРЕПИСКИ ДЛЯ ПОИСКА (ревью #525, п.7; 29.11.2026). Раньше искали `"messages"::text ILIKE` — полным
 * перебором всех переписок за 30 дней, до четырёх раз за вызов (замер прода 29.11: 884 переписки, 3,6 МБ JSON, 148 мс на
 * фразу; рост в десять раз — секунды). Теперь ищем только в словах сообщений (`content`, на проде 0,7 МБ из 3,6), и под
 * ровно ЭТО выражение построен триграммный индекс "BotConversation_message_content_trgm_idx" (миграция
 * 20261129120000_director_rules_tail): ILIKE '%…%' идёт по индексу, а не перебором.
 *
 * Выражение менять только вместе с индексом: планировщик берёт индекс, лишь когда выражение в запросе совпадает с
 * выражением индекса буква в букву (путь jsonpath — литералом, не параметром). Совпадение сторожит
 * tests/bot-director-rules-tail.test.ts (EXPLAIN запроса этой функции обязан назвать индекс).
 */
export const MESSAGE_CONTENT_SEARCH_EXPR = Prisma.sql`jsonb_path_query_array("messages", '$[*].content')::text`;

/** Запрос поиска одной фразы — отдельно, чтобы тест проверял планом ровно его. */
export function conversationQuoteSearchSql(quote: string, since: Date): Prisma.Sql {
  return Prisma.sql`SELECT "id", "channel", "name", "lastMessageAt" FROM "BotConversation"
      WHERE "lastMessageAt" >= ${since} AND ${MESSAGE_CONTENT_SEARCH_EXPR} ILIKE ${`%${quote}%`}
      ORDER BY "lastMessageAt" DESC LIMIT ${MAX_FOUND}`;
}

/** Переписки по словам из скриншота, имени собеседника или прямому номеру. Только последние 30 дней, не больше пяти. */
export async function findBotConversations(input: { quotes?: readonly string[]; name?: string | null; conversationId?: string | null }): Promise<FoundConversation[]> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60_000);
  const found = new Map<string, FoundConversation>();
  const push = (rows: Array<{ id: string; channel: string; name: string | null; lastMessageAt: Date | null }>) => {
    for (const row of rows) if (!found.has(row.id)) found.set(row.id, { id: row.id, channel: row.channel, name: row.name, lastMessageAt: row.lastMessageAt?.toISOString() ?? null });
  };
  if (input.conversationId && uuidSchema.safeParse(input.conversationId).success) {
    push(await prisma.botConversation.findMany({ where: { id: input.conversationId }, select: { id: true, channel: true, name: true, lastMessageAt: true } }));
  }
  for (const raw of (input.quotes ?? []).slice(0, 4)) {
    const quote = quoteForSearch(raw);
    if (!quote) continue;
    push(await prisma.$queryRaw<Array<{ id: string; channel: string; name: string | null; lastMessageAt: Date | null }>>(conversationQuoteSearchSql(quote, since)));
    if (found.size >= MAX_FOUND) break;
  }
  const name = input.name?.trim();
  if (name && name.length >= 2 && found.size < MAX_FOUND) {
    push(await prisma.botConversation.findMany({ where: { lastMessageAt: { gte: since }, name: { contains: name.slice(0, 80), mode: "insensitive" } },
      orderBy: { lastMessageAt: "desc" }, take: MAX_FOUND, select: { id: true, channel: true, name: true, lastMessageAt: true } }));
  }
  return [...found.values()].slice(0, MAX_FOUND);
}

const CHANNEL_WORDS: Readonly<Record<string, string>> = {
  WHATSAPP: "WhatsApp", INSTAGRAM: "Instagram", FACEBOOK: "Facebook Messenger", WEBSITE: "чат сайта", TELEGRAM: "Telegram",
};
const ROLE_WORDS: Readonly<Record<OperatorRole, string>> = {
  unknown: "ещё не понятно, покупатель или продавец", buyer: "покупатель", buyer_property: "покупатель конкретного объекта",
  seller: "продавец", job: "ищет работу", rent: "про аренду",
};

/** Причина тишины по коду хода ядра — простыми словами; `kind` подсказывает, лечится ли это поправкой. */
type SilenceKind = "decision" | "staff" | "bug" | "wait";
const SILENCE_WORDS: Readonly<Record<string, { words: string; kind: SilenceKind }>> = {
  provider_echo: { words: "это было наше собственное сообщение, вернувшееся от площадки", kind: "decision" },
  referral_only: { words: "человек только нажал на рекламу, своих слов не написал", kind: "decision" },
  bare_template: { words: "человек отправил готовый шаблон кнопки без своих слов", kind: "decision" },
  own_account: { words: "сообщение пришло с нашего собственного аккаунта", kind: "decision" },
  spam_muted_no_reply: { words: "бот счёл сообщение спамом (рубильник «Спам — без ответа»)", kind: "decision" },
  spam_filtered_no_reply: { words: "бот счёл сообщение спамом (рубильник «Спам — без ответа»)", kind: "decision" },
  foreign_share_no_reply: { words: "человек переслал чужой пост без вопроса", kind: "decision" },
  attachment_question_repeat_no_reply: { words: "тот же вопрос про вложение бот второй раз не задаёт", kind: "decision" },
  [NEWER_INPUT_PENDING]: { words: "человек сразу дописал ещё сообщение, бот отвечает на последнее", kind: "decision" },
  [NEWER_INPUT_RESUMED]: { words: "человек сразу дописал ещё сообщение, бот отвечает на последнее", kind: "decision" },
  already_planned: { words: "ответ на это сообщение уже был собран раньше", kind: "decision" },
  staff_sender: { words: "это написал наш сотрудник", kind: "decision" },
  outgoing_mid: { words: "это наше же сообщение", kind: "decision" },
  turn_already_owned: { words: "этот ход уже вёл другой процесс", kind: "decision" },
  lead_only_operator_silent: { words: "бот решил промолчать: после принятой заявки сказать было нечего, или нужная фраза уже звучала в двух последних ответах, или вопрос «купить или продать?» уже задан дважды", kind: "decision" },
  // Б2, 28.11.2026 (ревью #531): без своей строки код шёл сюда как «техническая причина …», вид «сбой» — директору
  // показывался служебный код и совет заводить ошибку на решение бота.
  lead_only_operator_silent_content: { words: "заявка уже принята, клиент написал по делу, а бот промолчал: агенту оставлена пометка в карточке, ответить клиенту должен сотрудник", kind: "staff" },
  ack_only_reaction: { words: "человек написал «ок / спасибо», бот ответил реакцией вместо текста", kind: "decision" },
  lead_only_operator_yields: { words: "переписку ведёт сотрудник, бот уступил и позвал его", kind: "staff" },
  lead_only_operator_unavailable: { words: "бот не смог собрать ответ (сбой)", kind: "bug" },
  customer_core_unavailable: { words: "ход бота упал с ошибкой", kind: "bug" },
  repeat_shield: { words: "этот ответ уже звучал трижды за сутки, щит повторов его не выпустил", kind: "decision" },
};
for (const code of CUSTOMER_NON_INPUT_TICKET_CODES) if (!SILENCE_WORDS[code]) throw new Error(`Нет слов для причины тишины ${code}`);

export function silenceReasonWords(code: string): { words: string; kind: SilenceKind } {
  return SILENCE_WORDS[code] ?? { words: `техническая причина «${code}»`, kind: "bug" };
}

type Stored = { role?: unknown; content?: unknown; at?: unknown; by?: { kind?: unknown; agentName?: unknown } | null };

function who(message: Stored): string {
  if (message.role === "user") return "клиент";
  const kind = message.by && typeof message.by === "object" ? message.by.kind : undefined;
  if (kind === "agent") return `сотрудник ${typeof message.by?.agentName === "string" ? message.by.agentName : ""}`.trim();
  if (kind === "manual") return "сотрудник прямо из телефона";
  if (kind === "system") return "CRM (автоматическое сообщение)";
  return "бот";
}

export interface BotLineExplained {
  sentence: string;
  step: string | null;
  stepLabel: string | null;
  ruleNumber?: number;
  /** false — строку сказала поправка, которая с тех пор выключена или заменена (ревью #525, п.9). */
  ruleActive?: boolean;
}

/** Поправка для узнавания строк: действующая или выключенная/заменённая за 30 дней (lib/botDirectorRules.ts::loadSpokenDirectorRules). */
export interface ExplainDirectorRule { number: number; stepKey: string; status?: string; textRu: string | null; textTg: string | null }

export interface ConversationExplanation {
  conversationId: string;
  channel: string;
  name: string | null;
  tail: Array<{ who: string; at: string | null; text: string; botSteps?: BotLineExplained[]; fromOperatorPhrases?: boolean; matchesQuote?: boolean }>;
  operatorMemory: { role: string; leadAccepted: boolean; language: string | null; roleQuestionsAsked: number; phoneAsks: number } | null;
  unanswered: null | {
    clientMessages: number;
    since: string | null;
    reasons: Array<{ words: string; kind: SilenceKind }>;
  };
  hint: string;
}

/** Разбор одной переписки. `canViewPhone` — право спросившего видеть номер целиком. */
export async function explainBotConversation(conversationId: string, opts: { canViewPhone: boolean; quotes?: readonly string[];
  rules?: ReadonlyArray<ExplainDirectorRule>; now?: Date }): Promise<ConversationExplanation | null> {
  const now = opts.now ?? new Date();
  const row = await prisma.botConversation.findUnique({ where: { id: conversationId }, select: {
    id: true, channel: true, name: true, messages: true, leadOnlyPending: true, optedOutAt: true, pausedUntil: true, botPausedAt: true,
    spamFlaggedAt: true, clientId: true, account: { select: { enabled: true, accessLostAt: true } },
  } });
  if (!row) return null;
  const safe = (text: string) => (opts.canViewPhone ? text : maskPhonesInFreeText(text));
  const all = (Array.isArray(row.messages) ? row.messages : []) as Stored[];
  // Шаг, которого больше нет в коде, узнать нельзя; действующие — первыми (одинаковый текст называет действующую).
  const rules = (opts.rules ?? []).flatMap(rule => (isDirectorRuleStepKey(rule.stepKey) ? [{ ...rule, stepKey: rule.stepKey }] : []))
    .sort((a, b) => ((a.status ?? "ACTIVE") === "ACTIVE" ? 0 : 1) - ((b.status ?? "ACTIVE") === "ACTIVE" ? 0 : 1));
  const statusOf = new Map(rules.map(rule => [rule.number, rule.status ?? "ACTIVE"]));
  const quotes = (opts.quotes ?? []).map(q => q.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase()).filter(q => q.length >= 5);
  const tail = all.slice(-TAIL).map(message => {
    const text = typeof message.content === "string" ? message.content : "";
    const entry: ConversationExplanation["tail"][number] = {
      who: who(message), at: typeof message.at === "string" ? dushanbeDateTimeString(new Date(message.at)) : null, text: safe(text).slice(0, 500),
    };
    if (quotes.some(q => text.normalize("NFC").replace(/\s+/gu, " ").toLowerCase().includes(q))) entry.matchesQuote = true;
    if (entry.who === "бот" && text.trim()) {
      const recognized = recognizeBotLine(text, rules);
      entry.fromOperatorPhrases = recognized.covered;
      entry.botSteps = recognized.lines.map(line => ({ sentence: safe(line.sentence).slice(0, 300), step: line.key,
        stepLabel: line.key ? DIRECTOR_STEP_LABELS[line.key] : null,
        ...(line.ruleNumber ? { ruleNumber: line.ruleNumber, ruleActive: statusOf.get(line.ruleNumber) === "ACTIVE" } : {}) }));
    }
    return entry;
  });

  const state = row.leadOnlyPending ? readOperatorState(row.leadOnlyPending, now) : null;
  const operatorMemory = state ? { role: ROLE_WORDS[state.role], leadAccepted: state.leadAccepted, language: state.language,
    roleQuestionsAsked: state.asked.role, phoneAsks: state.asked.phone } : null;

  // Хвост реплик клиента без ответа (любой ответ: бот, сотрудник, CRM).
  let lastAnswer = -1;
  for (let i = all.length - 1; i >= 0; i--) if (all[i]?.role === "assistant") { lastAnswer = i; break; }
  const waiting = all.slice(lastAnswer + 1).filter(message => message.role === "user");
  let unanswered: ConversationExplanation["unanswered"] = null;
  if (waiting.length) {
    const firstAt = typeof waiting[0]?.at === "string" ? new Date(waiting[0].at) : null;
    const reasons: Array<{ words: string; kind: SilenceKind }> = [];
    const switches = await loadBotAnswerSwitches().catch(() => null);
    const channelOn = switches ? (switches as Record<string, boolean>)[row.channel] : undefined;
    if (channelOn === false) reasons.push({ words: `бот в канале ${CHANNEL_WORDS[row.channel] ?? row.channel} выключен в Настройках`, kind: "decision" });
    if (row.account && !row.account.enabled) reasons.push({ words: "этот наш аккаунт или номер выключен в Настройках", kind: "decision" });
    if (row.account?.accessLostAt) reasons.push({ words: "Meta отозвала доступ к этому аккаунту, ключ надо переподключить", kind: "bug" });
    if (row.optedOutAt) reasons.push({ words: "клиент просил ему не писать", kind: "decision" });
    if (row.pausedUntil && row.pausedUntil > now) reasons.push({ words: `бот на паузе после ответа сотрудника до ${dushanbeDateTimeString(row.pausedUntil)}`, kind: "staff" });
    else if (row.botPausedAt) reasons.push({ words: "бот в этой переписке поставлен на паузу вручную", kind: "staff" });
    if (humanRepliedSince(all, new Date(now.getTime() - 24 * 60 * 60_000))) reasons.push({ words: "за последние сутки здесь отвечал сотрудник, бот уступает человеку", kind: "staff" });
    if (row.spamFlaggedAt) reasons.push({ words: "переписка помечена как спам", kind: "decision" });
    const since = firstAt ? new Date(firstAt.getTime() - 60_000) : new Date(now.getTime() - 24 * 60 * 60_000);
    const tickets = await prisma.customerPropertyIngressTicket.findMany({ where: { conversationId: row.id, receivedAt: { gte: since } },
      orderBy: { receivedAt: "desc" }, take: 10, select: { eventKey: true, processingState: true, errorCode: true } });
    for (const ticket of tickets) {
      if (ticket.errorCode) {
        const reason = silenceReasonWords(ticket.errorCode);
        // Тишина оператора после принятой заявки — понятнее словами памяти.
        const words = ticket.errorCode === "lead_only_operator_silent" && state?.leadAccepted
          ? "заявка уже принята, а на это сообщение бот решил промолчать (сказать было нечего или фраза уже звучала)" : reason.words;
        if (!reasons.some(r => r.words === words)) reasons.push({ ...reason, words });
      }
    }
    if (tickets.length) {
      const parts = await prisma.customerOutboxPart.groupBy({ by: ["status"], where: { ticketEventKey: { in: tickets.map(t => t.eventKey) } }, _count: true });
      const failed = parts.filter(p => !["READY", "IN_FLIGHT", "ACCEPTED", "AVAILABLE_WIDGET"].includes(p.status)).reduce((n, p) => n + p._count, 0);
      const queued = parts.filter(p => p.status === "READY" || p.status === "IN_FLIGHT").reduce((n, p) => n + p._count, 0);
      if (failed) reasons.push({ words: "ответ был собран, но площадка (Meta) его не приняла", kind: "bug" });
      if (queued) reasons.push({ words: "ответ собран и ещё ждёт отправки", kind: "wait" });
    }
    if (!reasons.length) {
      const fresh = firstAt && now.getTime() - firstAt.getTime() < 3 * 60_000;
      reasons.push(fresh ? { words: "сообщение пришло меньше трёх минут назад, бот мог ещё не успеть", kind: "wait" }
        : { words: "явной причины в записях нет, похоже на сбой", kind: "bug" });
    }
    unanswered = { clientMessages: waiting.length, since: firstAt ? dushanbeDateTimeString(firstAt) : null, reasons };
  }

  const lastBot = [...tail].reverse().find(entry => entry.who === "бот" && entry.botSteps);
  const hint = unanswered
    ? unanswered.reasons.some(r => r.kind === "bug")
      ? "Похоже на сбой или ошибку в коде: правилом не лечится, заведи ошибку (report_bot_problem) со словами директора."
      : "Это решение бота или сотрудника. Объясни директору простыми словами; если он хочет иначе, это правка кода (report_bot_problem)."
    : lastBot?.fromOperatorPhrases
      ? "Слова бота — готовые фразы шагов (botSteps). Если неправильны слова, предложи поправку шага (preview_bot_rule). Если бот выбрал не тот шаг (например, ответил «спасибо за фото» на лайк), это ошибка в коде: report_bot_problem."
      : "Ответ собран не фразами приёма заявок (другая часть бота или сотрудник): поправкой не исправить, заведи ошибку (report_bot_problem).";
  return { conversationId: row.id, channel: CHANNEL_WORDS[row.channel] ?? row.channel, name: row.name ? safe(row.name) : null, tail, operatorMemory, unanswered, hint };
}
