/**
 * ОПЕРАТОР ПРИЁМА ЗАЯВОК В ЖИВОМ ПУТИ — ОДНО МЕСТО, ГДЕ СОБИРАЕТСЯ КОНТЕКСТ И ГДЕ ДЕЙСТВИЕ СТАНОВИТСЯ ЧЕРНОВИКОМ ЗАЯВКИ
 * (PLAN.md, этап 1.2). Оба маршрута бота — ядро (lib/customerLeadOnlyCore.ts) и старый путь (messengers/conversation.ts) —
 * берут контекст и черновик отсюда, чтобы оператор в обоих видел одно и то же: объект разговора (одна дверь
 * lib/conversationProperty.ts: объект хода, иначе прежний, иначе живая реклама; неузнанная ссылка клиента — вопрос, а не
 * объект рекламы), тему рекламы, «когда позвонит» из рабочих часов Настроек, открытые вакансии, имя бренда аккаунта,
 * номер офиса, комиссию продавца.
 *
 * Объект вне Душанбе сервер по объекту не определяет: в наших карточках только зона работы, а «вне зоны» приходит словами
 * клиента (понимание оператора). Поэтому `ctx.outOfArea` здесь всегда false.
 */
import { automationSwitchOn } from "./automationSwitches.js";
import { RECRUITMENT_CONTACT, type RecruitmentPosition } from "@royal-home/shared";
import { prisma } from "../db.js";
import { AGENCY_FACTS } from "../ai/agencyFacts.js";
import type { LeadDraft } from "../ai/leadDraft.js";
import type { LeadOnlyConfig } from "../ai/leadOnlyMode.js";
import { operatorPriceText, operatorWhenText } from "../ai/operator/phrases.js";
import { botWelcomeDelivered, readOperatorState } from "../ai/operator/state.js";
import type { OperatorAction, OperatorChannel, OperatorContext, OperatorPropertyFocus, OperatorState } from "../ai/operator/types.js";
import { PUBLIC_AGENCY_CONTACT } from "./publicAgencyContact.js";
import { readCustomerPropertyFacts } from "./customerPropertyFacts.js";
import { readCustomerOpenVacancies } from "./recruitmentPositions.js";
import { leadOnlyWhen } from "./leadOnlySettings.js";
import { leadOnlyCardAgentActive } from "./leadOnlyHandover.js";
import { contactWhenWithoutAgent } from "./handoffPromise.js";
import { isReviewerConversation } from "./botReviewers.js";
import { contactPromiseUnkept } from "./contactPromiseUnkept.js";
import { mustReachPromiseOverdue } from "./mustReach.js";
import { resolveConversationProperty } from "./conversationProperty.js";
import { operatorCatalogFacts } from "./operatorCatalogAnswer.js";


const AD_TOPICS = new Set(["property", "seller", "job"]);
/** Фоновое задание приёма заявки режима (lib/customerLeadOnlyCore.ts вывозит его оттуда же; здесь — без круга импортов). */
export const CUSTOMER_LEAD_ONLY_INTAKE_JOB = "customer-lead-only-intake";

export interface OperatorTurnSetup {
  ctx: OperatorContext;
  /** Сырая память из `BotConversation.leadOnlyPending` — runOperatorTurn читает её сам. */
  stored: unknown;
  /** Прочитанная память (для решения, какой объект в фокусе, и для тестов). */
  state: OperatorState;
  clientId: string | null;
  /** Каталог для «есть что-нибудь за 400 000?» (lib/operatorCatalogAnswer.ts): runOperatorTurn спросит, только если рубильник ВКЛ. */
  catalog: typeof operatorCatalogFacts;
}

async function focusOf(propertyId: string | null, channel: string): Promise<OperatorPropertyFocus | null> {
  if (!propertyId) return null;
  const facts = await readCustomerPropertyFacts(propertyId, channel).catch(() => null);
  if (!facts) return null;
  const sold = facts.availability === "SOLD";
  // Характеристики карточки — для «конкретней / сколько комнат?»; адрес — только район и город (district_city_only).
  return { propertyId, shortId: facts.shortId, priceText: facts.price ? operatorPriceText(facts.price, facts.currency) : null,
    sold, place: sold ? null : facts.publicAddress ?? null, characteristics: sold ? null : facts.characteristics ?? null };
}

/** Открытые вакансии и включён ли приём вакансий (Настройки: botCanHandleVacancies → путь рекрутёра). */
async function vacancies(): Promise<{ open: readonly RecruitmentPosition[]; collecting: boolean }> {
  try { const read = await readCustomerOpenVacancies(); return { open: read.positions, collecting: read.collecting }; }
  catch { return { open: [], collecting: true }; }
}

/** Заявка этого разговора ещё оформляется: задание приёма (не пометка) ждёт или работает. */
async function leadIntakePending(conversationId: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT 1 AS "n" FROM "BackgroundJob"
      WHERE "type"=${CUSTOMER_LEAD_ONLY_INTAKE_JOB} AND "status" IN ('PENDING','RUNNING')
        AND "payload"->>'conversationId'=${conversationId} AND COALESCE("payload"->>'scenario','') <> 'note' LIMIT 1`;
    return rows.length > 0;
  } catch { return true; }
}

/** Клиент дописывает подряд: прошлый ход оператора был не дольше этого назад («передал агенту» — один раз на серию). */
export const OPERATOR_BURST_MS = 3 * 60_000;

/**
 * Сотрудник сам писал в этой переписке за последние `minutes` минут (агент из CRM, ответ из приложения Meta): после заявки
 * бот уступает человеку (владелец 20.11.2026). Сбой чтения — «нет»: молчание без причины хуже короткого ответа.
 */
export async function staffWroteRecently(conversationId: string, minutes: number, now: Date): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - Math.max(1, minutes) * 60_000).toISOString();
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT 1 AS "n" FROM "BotConversation" c,
        jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages") = 'array' THEN c."messages" ELSE '[]'::jsonb END) e
      WHERE c."id"=${conversationId} AND e->>'role'='assistant' AND e->'by'->>'kind' IN ('agent','manual') AND e->>'at' >= ${since} LIMIT 1`;
    return rows.length > 0;
  } catch { return false; }
}

/** В переписке хоть раз писал сотрудник (из CRM или из приложения Meta). Сбой чтения — «нет». */
export async function staffWroteEver(conversationId: string): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT 1 AS "n" FROM "BotConversation" c,
        jsonb_array_elements(CASE WHEN jsonb_typeof(c."messages") = 'array' THEN c."messages" ELSE '[]'::jsonb END) e
      WHERE c."id"=${conversationId} AND e->>'role'='assistant' AND e->'by'->>'kind' IN ('agent','manual') LIMIT 1`;
    return rows.length > 0;
  } catch { return false; }
}

/** Контекст хода оператора из базы и Настроек. Сбой чтения необязательного (вакансии, объект) — без него, не отказ хода. */
export async function loadOperatorTurnSetup(input: {
  channel: string; conversationId: string; config: LeadOnlyConfig;
  /** Объект, определённый сервером в этом или прошлых ходах (ссылка, пост, реклама, картинка). */
  focusPropertyId: string | null;
  /** Объект определён именно этим сообщением клиента (ссылка, номер, пост), а не остался с прошлых ходов. */
  focusFresh?: boolean;
  /** Ключ события этого хода (фокус ядра): неузнанный признак ЭТОГО сообщения — вопрос «номер или ссылка». */
  turnEventKey?: string | null;
  /** Номер для звонка известен по каналу (WhatsApp и рубильник «номер WhatsApp»). */
  phoneKnownByChannel: boolean;
  /** Номер отправителя в WhatsApp (для проверяющего из Настроек). */
  peerPhone?: string | null;
  now?: Date;
  /** Время сообщения клиента этого хода: срок рекламы меряется на него (lib/conversationProperty.ts). */
  adAt?: Date;
}): Promise<OperatorTurnSetup> {
  const now = input.now ?? new Date();
  const row = await prisma.botConversation.findUnique({ where: { id: input.conversationId }, select: {
    clientId: true, leadOnlyPending: true, account: { select: { brandName: true } },
    messages: true, client: { select: { lastAgentAttemptAt: true } } } });
  const state = readOperatorState(row?.leadOnlyPending ?? null, now);
  // Объект разговора — одна дверь (lib/conversationProperty.ts): этого хода, иначе тот, о котором уже говорили, иначе
  // живая реклама. Клиент указал на объект, которого мы не узнали, — ни памяти, ни рекламы: оператор спросит номер или ссылку.
  const choice = await resolveConversationProperty({ conversationId: input.conversationId, turnPropertyId: input.focusPropertyId,
    rememberedPropertyId: state.propertyId, turnEventKey: input.turnEventKey ?? null, now, ...(input.adAt ? { adAt: input.adAt } : {}) });
  const propertyId = choice.propertyId;
  const clientId = row?.clientId ?? null;
  const [focus, jobs, leadPending, cardAgentActive, noAgentWhen, staffActive] = await Promise.all([focusOf(propertyId, input.channel), vacancies(),
    clientId ? Promise.resolve(false) : leadIntakePending(input.conversationId),
    // Карточки ещё нет: заявка в очереди приёма — агента назначит приём через секунды (пометки ждут карточку и уходят ему,
    // lib/customerLeadOnlyCore.ts «card_pending»); заявки нет вовсе — живого агента нет (ревью #333).
    clientId ? leadOnlyCardAgentActive(clientId).catch(() => true) : leadIntakePending(input.conversationId),
    contactWhenWithoutAgent(now).catch(() => ({ ru: "в рабочее время", tg: "дар вақти корӣ" })),
    // Рубильник «Ответ сотрудника останавливает бота» (владелец 27.11.2026, «убрать и его»): выключен (по умолчанию) —
    // бот отвечает всегда, ответ сотрудника его не глушит; включён — прежнее молчание на staffQuietMinutes.
    automationSwitchOn("botPauseOnStaffReplyEnabled")
      .then((on) => on && staffWroteRecently(input.conversationId, input.config.staffQuietMinutes ?? 180, now))
      .catch(() => false)]);
  // Рубильник отказа вне Душанбе (28.11.2026): сбой чтения — ВЫКЛ, то есть решение владельца 19.11 (не отказываем).
  const outOfAreaRefusal = await automationSwitchOn("botOutOfAreaRefusalEnabled").catch(() => false);
  // Рубильник «Бот отвечает, что есть в продаже» (24.12.2026): сбой чтения — ВЫКЛ, честное «скажет специалист», а не выдумка.
  const catalogAnswers = await automationSwitchOn("botCatalogAnswerEnabled").catch(() => false);
  // Прогрев индекса рынка (ревью #653, п.7): к вопросу «есть за 400 000?» проверка цен уже не ждёт холодного расчёта. Не ждём.
  if (catalogAnswers) void import("./market/segments.js").then(({ marketIndexForBot }) => marketIndexForBot("Душанбе", 0)).catch(() => undefined);
  const reviewer = await isReviewerConversation(input.conversationId, input.peerPhone ?? null);
  const staffThread = await staffWroteEver(input.conversationId);
  const previousAt = Date.parse(String((row?.leadOnlyPending as { updatedAt?: unknown } | null)?.updatedAt ?? ""));
  const topic = choice.adTopic && AD_TOPICS.has(choice.adTopic) ? choice.adTopic as "property" | "seller" | "job" : null;
  const ctx: OperatorContext = {
    channel: input.channel as OperatorChannel,
    phoneKnown: input.phoneKnownByChannel,
    // У проверяющего заявка карточкой не становится (lib/botReviewers.ts): «заявка принята» держит его память, а не карточка.
    leadExists: !!clientId || (reviewer && state.leadAccepted),
    leadPending,
    cardAgentActive,
    noAgentWhen,
    recruiterPath: jobs.collecting,
    ad: { topic: topic ?? (choice.adProperty ? "property" : null), propertyId: choice.adProperty },
    focus,
    ...(choice.referenceUnknown ? { propertyRefUnknown: true } : {}),
    ...(choice.memoryVoid ? { propertyMemoryVoid: true } : {}),
    ...(input.focusFresh && focus && focus.propertyId === input.focusPropertyId ? { focusFresh: true } : {}),
    callbackWhen: operatorWhenText(leadOnlyWhen(input.config, now)),
    maxPhoneAsks: input.config.maxPhoneAsks,
    vacancies: { open: jobs.open, contactPhone: RECRUITMENT_CONTACT.phone },
    brandName: row?.account?.brandName?.trim() || AGENCY_FACTS.name,
    // Номер или страница отдельного бренда («Арван»): первое слово бота — от его имени (27.11.2026).
    ...(row?.account?.brandName?.trim() && row.account.brandName.trim() !== AGENCY_FACTS.name ? { ownBrand: true } : {}),
    officePhone: PUBLIC_AGENCY_CONTACT.phone,
    sellerCommissionPercent: AGENCY_FACTS.commission.sellerPercent,
    outOfArea: false,
    ...(outOfAreaRefusal ? { outOfAreaRefusal: true } : {}),
    ...(catalogAnswers ? { catalogAnswers: true } : {}),
    afterLeadReplies: input.config.repliesAfterLead !== false,
    staffActive,
    recentTurn: Number.isFinite(previousAt) && now.getTime() - previousAt >= 0 && now.getTime() - previousAt <= OPERATOR_BURST_MS,
    workHours: { from: input.config.workHoursStart, to: input.config.workHoursEnd },
    reviewer,
    staffThread,
    // Бот уже поздоровался и спросил «купить или продать?» до первого слова человека (приветствие WhatsApp, 27.11.2026).
    ...(botWelcomeDelivered(row?.messages) ? { botWelcomed: true } : {}),
    // Только у клиента с карточкой: обещание связаться уже звучало, звонка и ответа сотрудника после него не было.
    ...(clientId && contactPromiseUnkept(row?.messages, row?.client?.lastAgentAttemptAt ?? null, now,
      { start: input.config.workHoursStart, end: input.config.workHoursEnd }) ? { promiseUnkept: true } : {}),
    // Задача «Дозвониться» просрочена (lib/mustReach.ts): бот второй раз звонок не обещает; сигнал — только на напоминание
    // клиента, один на обязанность (24.12.2026, поток P, пункт E; ревью 24.12, п.4).
    ...(clientId && (await mustReachPromiseOverdue(clientId, now).catch(() => false)) ? { reachOverdue: true } : {}),
  };
  return { ctx, stored: row?.leadOnlyPending ?? null, state, clientId, catalog: operatorCatalogFacts };
}

/**
 * Действие «принять заявку» → черновик для штатного приёма (messengers/conversation.ts::acceptLead): намерение по роли,
 * заметка оператора агенту, объект (агенту-хозяину объекта). Роль не ясна — намерение решает классификатор приёма.
 */
export function operatorLeadDraft(action: Extract<OperatorAction, { type: "accept_lead" }>, prior: LeadDraft | Record<string, unknown> | null): LeadDraft {
  const base = (prior ?? { stage: "chatting" }) as Record<string, unknown>;
  return { ...base, stage: base.stage === "awaiting_phone" ? "awaiting_phone" : "chatting",
    ...(action.role ? { intent: action.role === "seller" ? "sell" : "buy", confident: true } : {}),
    callbackTopic: action.note,
    ...(action.outOfArea ? { outOfArea: true } : {}),
    ...(action.propertyId ? { requestedPropertyId: action.propertyId } : {}) } as LeadDraft;
}
