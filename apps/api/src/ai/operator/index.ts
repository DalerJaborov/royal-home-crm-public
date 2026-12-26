/**
 * ОПЕРАТОР ПРИЁМА ЗАЯВОК — ОДНА ДВЕРЬ ХОДА (docs/bot-operator/SPEC.md, PLAN.md этап 1.1).
 *
 * `runOperatorTurn`: память разговора (jsonb) → понять ход (understand.ts, модель или запасные правила) → решить шаг
 * (decide.ts, чистая функция) → текст (phrases.ts). Возвращает и готовый текст, и ключи шагов с переменными-фактами:
 * слой «бот пишет своими словами» (`compose`, этап 1.4 плана) встанет МЕЖДУ решением и текстом — получит `steps` и
 * `facts`, напишет свой вариант, пройдёт проверку, а при провале останется `text` отсюда. Пока его нет, `text` — ответ.
 *
 * К живому пути НЕ подключено (этап 1.2): ни базы, ни отправки, ни заявок здесь нет. Действия (`accept_lead`,
 * `append_note`, `call_staff`) исполняет вызывающий в той же транзакции, что и ответ (приём `customer-lead-only-intake`).
 */
import { decide, initialOperatorState, markOperatorContentSilence, operatorQuestionTurn, operatorThirdPartyPhone, THIRD_PARTY_NOTE } from "./decide.js";
import { OPERATOR_PHRASES, renderOperatorReply, renderOperatorStep } from "./phrases.js";
import { readOperatorState, seedStateFromBotWelcome, serializeOperatorState, type StoredOperatorState } from "./state.js";
import { logSystemError } from "../../lib/systemError.js";
import { districtsAsked, districtsTurn, pricesAsked, pricesTurn, understandFallback, understandTurn, type OperatorTurnInput } from "./understand.js";
import { REVIEWER_RESET } from "../../lib/botReviewers.js";
import { composeOperatorReply } from "./compose.js";
import { clientOwnWords } from "../untrustedContent.js";
import type { LeadOnlyIntentModel } from "../leadOnlyIntent.js";
import type { OperatorAction, OperatorCatalogFacts, OperatorCatalogQuery, OperatorContext, OperatorDecision, OperatorLanguage, OperatorState,
  OperatorStepOut, PhraseKey, Understanding } from "./types.js";

export * from "./types.js";
export { decide, initialOperatorState, operatorLeadNote } from "./decide.js";
export { OPERATOR_PHRASES, operatorWhenText, renderOperatorReply, renderOperatorStep } from "./phrases.js";
export { botWelcomeDelivered, readOperatorState, saveOperatorStateTx, seedStateFromBotWelcome, serializeOperatorState } from "./state.js";
export { understandFallback, understandTurn, type OperatorTurnInput } from "./understand.js";
export { checkComposedReply, composeOperatorReply } from "./compose.js";

export interface OperatorTurnRequest {
  /** Содержимое `BotConversation.leadOnlyPending` как есть (версия 1, 2, пусто или мусор). */
  storedState: unknown;
  input: OperatorTurnInput;
  ctx: OperatorContext;
  now?: Date;
  /** Только для тестов: подмена модели понимания. */
  model?: LeadOnlyIntentModel;
  timeoutMs?: number;
  /** «Бот пишет своими словами» (Настройки, botOwnWords): модель пишет ответ под выбранный шаг (compose.ts). */
  ownWords?: { enabled: boolean; model?: LeadOnlyIntentModel };
  /**
   * Каталог для «есть что-нибудь за 400 000?» (lib/operatorCatalogAnswer.ts; спрашивается, только когда включён рубильник
   * `ctx.catalogAnswers`). Нет — честное «что есть, скажет специалист». Тесты подставляют свой.
   */
  catalog?: (query: OperatorCatalogQuery) => Promise<OperatorCatalogFacts>;
}

/** Живой ход разговора: каталог ждём не дольше этого, иначе честный ответ без каталога. */
export const OPERATOR_CATALOG_TIMEOUT_MS = 3_000;

async function catalogFactsFor(request: OperatorTurnRequest, query: OperatorCatalogQuery | undefined): Promise<OperatorCatalogFacts> {
  if (!request.ctx.catalogAnswers || !request.catalog || !query || query.budgetUnclear) return { status: "unavailable" };
  // Холодный кэш рынка не ждём здесь: каталог сам отвечает без медиан сегмента, пока индекс строится (lib/market/segments.ts).
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request.catalog(query), new Promise<OperatorCatalogFacts>(resolve => {
      timer = setTimeout(() => resolve({ status: "unavailable" }), OPERATOR_CATALOG_TIMEOUT_MS);
    })]);
  } catch (error) {
    void logSystemError("ai", `Оператор заявок: каталог не ответил на вопрос клиента: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      { dedupKey: "operator-catalog-failed" });
    return { status: "unavailable" };
  } finally { if (timer) clearTimeout(timer); }
}

export interface OperatorTurnResult {
  /** Готовый ответ клиенту; null — тишина. */
  text: string | null;
  /** Ответ по шагам (каждый — одно предложение). */
  parts: string[];
  language: OperatorLanguage;
  /** Ключи шагов с переменными — вход будущего слоя `compose` (этап 1.4). */
  steps: OperatorStepOut[];
  /** Факты, которые слою `compose` можно называть (номер объекта, цена, время, комиссия): только из базы и Настроек. */
  facts: Readonly<Record<string, string | number | readonly string[]>>;
  actions: OperatorAction[];
  state: OperatorState;
  /** Значение для записи в `BotConversation.leadOnlyPending` (state.ts::saveOperatorStateTx делает то же). */
  stored: StoredOperatorState;
  understanding: Understanding;
  /** Ход отдан прежнему пути рекрутёра (вакансия): ответа оператора нет, маршрут идёт дальше своим путём. */
  handoff?: "recruiter";
  /** Ход собран запасным путём после сбоя (ошибка в журнале). */
  degraded?: true;
  /** Бот молчит, потому что переписку ведёт сотрудник (не намеренная тишина для сторожа молчания). */
  yielded?: true;
  /** После заявки клиент написал по делу, а бот промолчал: агенту пометка, сторож «клиент ждёт» эту тишину видит (Б2, 28.11.2026). */
  contentSilence?: true;
}

/**
 * ЗАПАСНОЙ ХОД ПОСЛЕ СБОЯ (ревью 19.11, Р9): решение или текст не собрались — клиент не остаётся без ответа. Шаг «контакт»:
 * номер известен и роль понятна — заявка всё равно ставится и звучит строка заявки; номера нет — просьба номера; номер
 * есть, роль не ясна — вопрос о роли; заявка уже есть — тишина. Тексты — первые варианты фраз, без подстановки шаблона.
 */
function fallbackTurn(previous: OperatorState, understanding: Understanding, ctx: OperatorContext, now: Date): OperatorTurnResult {
  const language: OperatorLanguage = previous.language ?? understanding.language ?? understanding.contextLanguage ?? understanding.languageHint ?? "ru";
  const role = previous.role === "seller" || understanding.role === "seller" ? "seller"
    : previous.role === "buyer" || previous.role === "buyer_property" || understanding.role === "buyer" ? "buyer" : null;
  const phoneKnown = ctx.phoneKnown || !!understanding.phone;
  const state: OperatorState = { ...previous };
  const actions: OperatorAction[] = [];
  let text: string | null = null;
  if (operatorThirdPartyPhone(previous, understanding)) {
    // Номер знакомого и в запасном ходе — его отдельная карточка, не заявка этой переписки (ревью #653, п.2).
    actions.push({ type: "refer_lead", phone: understanding.phone!, name: understanding.otherPersonName ?? null, role: null,
      note: `${THIRD_PARTY_NOTE}. Слова клиента: «${understanding.quote}»`.slice(0, 600) });
    state.flags = { ...previous.flags };
    delete state.flags.thirdPartyPending; delete state.flags.thirdPartyWords;
    text = OPERATOR_PHRASES.third_party_received[language][0];
  } else if (previous.leadAccepted || ctx.leadExists) text = null;
  // Номер в словах клиента — заявка всегда, даже когда роль не ясна (решит классификатор приёма; владелец 20.11.2026).
  // Соискатель и аренда заявкой не становятся (SPEC, таблица ролей) — и в запасном ходе тоже (ревью #333).
  else if (((phoneKnown && role) || understanding.phone) && !["job", "rent"].includes(previous.role) &&
    understanding.role !== "job" && understanding.role !== "rent") {
    actions.push({ type: "accept_lead", role, propertyId: role === "buyer" && previous.role === "buyer_property" ? previous.propertyId : null,
      phone: understanding.phone, note: `Бот не смог собрать ответ, заявка запасным путём. Слова клиента: «${understanding.quote}»`,
      outOfArea: previous.outOfArea, callbackWhen: null, textOnly: false, noCall: previous.noCall });
    state.leadAccepted = true; state.step = "done";
    // Срок звонка не называем (владелец 22.11.2026); номер в словах — «номер получил», иначе номер WhatsApp.
    text = (understanding.phone ? OPERATOR_PHRASES.phone_received : OPERATOR_PHRASES.lead_known_phone)[language][0];
  } else if (!phoneKnown) text = OPERATOR_PHRASES.ask_phone[language][0];
  else text = OPERATOR_PHRASES.ask_role[language][0];
  let stored: StoredOperatorState;
  try { stored = serializeOperatorState(state, now); } catch { stored = serializeOperatorState(initialOperatorState(), now); }
  return { text, parts: text ? [text] : [], language, steps: [], facts: {}, actions, state, stored, understanding, degraded: true };
}

/**
 * СЧЁТЧИК ВОПРОСА О РОЛИ — ПО ТОМУ, ЧТО КЛИЕНТ ПРАВДА ВИДЕЛ (прод ea3fecb5, 20.11.2026: в памяти «спросили дважды», в переписке
 * один вопрос — решение первого хода записалось, а его ответ вытеснило следующее сообщение серии; вариант отправленной фразы
 * был вторым). Вопрос о роли — единственная фраза оператора со знаком «?» (phrases.ts), поэтому вопросы бота в недавних
 * репликах и есть вопросы о роли. Счётчик только уменьшается и только когда разговор виден целиком (короткий): длинная история,
 * где вопрос ушёл за окно, счётчик не трогает.
 */
const RECONCILE_WINDOW = 8;
/**
 * `sent` — что бот этого разговора правда отправил ИЛИ уже отправляет (очередь READY / IN_FLIGHT, lib/customerLeadOnlyCore.ts::
 * readCustomerLeadOnlySentTexts). Память ядра (`recent`) видит только доставленное: пост Б через секунду после поста А, пока
 * вопрос на А ещё в очереди, иначе сбрасывал счётчик в 0, и вопрос уходил второй раз (слепое ревью #371). Вытесненный ответ
 * (supersededAt / отмена) в `sent` не попадает — случай ea3fecb5 закрыт по-прежнему.
 */
export function reconcileAskedRole(state: OperatorState, recent: OperatorTurnRequest["input"]["recent"], sent: readonly string[] = []): void {
  if (!recent || recent.length >= RECONCILE_WINDOW || state.asked.role === 0 || state.leadAccepted) return;
  const questions = (texts: readonly string[]) => texts.filter(text => /[?？]/u.test(text)).length;
  const seen = Math.max(questions(recent.filter(turn => turn.role === "assistant").map(turn => turn.text)), questions(sent));
  if (seen < state.asked.role) state.asked.role = seen;
}

/**
 * СТОРОЖ ПОВТОРА СВОЕЙ РЕПЛИКИ (прод 18.11.2026, 9d656fe1: на три голосовых подряд — одна и та же фраза о комиссии; находка 13
 * от 24.11). Шаг, чей текст уже прозвучал в двух последних ответах бота, не повторяется: берётся другой вариант той же фразы, а
 * если и он уже звучал — шаг выпадает. Выпало всё — тишина и сигнал человеку («повтор»), а не пластинка клиенту.
 * Вопрос о роли не трогаем: его пределы держит decide.ts (два раза, второй — другими словами).
 */
const REPEAT_WINDOW = 2;
/** Фразы, чей смысл — факт (объект, цена, место, характеристики, время клиента): повтор факта не прячется за другим вариантом. */
export const OPERATOR_FACT_KEYS: ReadonlySet<OperatorStepOut["key"]> = new Set(["property_price", "property_no_price", "property_sold",
  "property_place", "property_place_price", "property_details", "property_details_price", "property_details_other", "callback_time_noted",
  "catalog_match", "catalog_nearest", "catalog_districts", "catalog_prices", "catalog_prices_from"]);
/** Фразы, которые несут цену объекта. */
const PRICE_LINE_KEYS: ReadonlySet<OperatorStepOut["key"]> = new Set(["property_price", "property_place_price", "property_details_price"]);
/** Ответ каталога: клиент спросил снова («сначала скажите, есть ли за 400 000») — тот же факт другими словами, а не тишина. */
const CATALOG_LINE_KEYS: ReadonlySet<OperatorStepOut["key"]> = new Set(["catalog_match", "catalog_nearest", "catalog_districts", "catalog_prices", "catalog_prices_from"]);
const sameLine = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
export function withoutOwnRepeats(decision: { steps: OperatorStepOut[]; language: OperatorLanguage; actions: OperatorAction[]; silent: boolean },
  recent: OperatorTurnRequest["input"]["recent"], sent: readonly string[] = [], opts: { priceAsked?: boolean; catalogAsked?: boolean } = {}): void {
  // Два прошлых ответа, каждый — по целым предложениям (ревью #418: не подстрока, иначе «Понял.» совпало бы внутри длинного ответа).
  const lastBot = [...(recent ?? []).filter(turn => turn.role === "assistant").map(turn => turn.text), ...sent].slice(-REPEAT_WINDOW);
  const sentences = new Set(lastBot.flatMap(text => [sameLine(text), ...text.split(/(?<=[.!?])\s+|\n+/u).map(sameLine)]).filter(Boolean));
  // Ход с заявкой не глушим: строка заявки звучит один раз, и клиент должен узнать, что заявка принята.
  if (!lastBot.length || !decision.steps.length || decision.actions.some(action => action.type === "accept_lead" || action.type === "refer_lead")) return;
  const seen = (step: OperatorStepOut) => sentences.has(sameLine(renderOperatorStep(step, decision.language)));
  // Фраза с фактом (номер и цена объекта, факты карточки, время клиента): другой вариант — тот же факт другими словами, это тоже
  // повтор (живая находка 33, 25.11.2026: «Нархи объекти №217 235 000 USD аст.», следом «Ин объекти №217, нархаш 235 000 USD.»).
  // Тот же объект с той же ценой в недавнем ответе под другим ключом (место с ценой → цена) — тоже повтор.
  const factSeen = (step: OperatorStepOut) => {
    const variants = OPERATOR_PHRASES[step.key][decision.language].length;
    if (Array.from({ length: variants }, (_, i) => ({ ...step, variant: i })).some(seen)) return true;
    const id = step.vars.id, price = step.vars.price;
    if (id === undefined || typeof price !== "string") return false;
    const marker = sameLine(`№${String(id)}`), priceLine = sameLine(price);
    return lastBot.some(text => sameLine(text).includes(marker) && sameLine(text).includes(priceLine));
  };
  const kept: OperatorStepOut[] = [];
  for (const step of decision.steps) {
    // Прямой вопрос о цене («Сколько стоит?») — ответ ценой всегда, даже если она была в недавнем ответе (ревью #425: иначе тишина
    // и сигнал человеку на простой вопрос). Другой вариант той же фразы — чтобы не звучать пластинкой.
    if ((opts.priceAsked && PRICE_LINE_KEYS.has(step.key)) || (opts.catalogAsked && CATALOG_LINE_KEYS.has(step.key))) {
      const variants = OPERATOR_PHRASES[step.key][decision.language].length;
      kept.push(Array.from({ length: variants }, (_, i) => ({ ...step, variant: step.variant + i })).find(candidate => !seen(candidate)) ?? step);
      continue;
    }
    if (OPERATOR_FACT_KEYS.has(step.key)) { if (!factSeen(step)) kept.push(step); continue; }
    if (step.key === "ask_role" || step.key === "ask_role_brand" || step.key === "greet" || step.key === "greet_assalom" || !seen(step)) { kept.push(step); continue; }
    const variants = OPERATOR_PHRASES[step.key][decision.language].length;
    const other = Array.from({ length: variants - 1 }, (_, i) => ({ ...step, variant: step.variant + i + 1 })).find(candidate => !seen(candidate));
    if (other) kept.push(other);
  }
  const meaningful = kept.filter(step => step.key !== "greet" && step.key !== "greet_assalom");
  if (!meaningful.length) {
    decision.steps = [];
    decision.silent = true;
    if (!decision.actions.some(action => action.type === "call_staff")) decision.actions.push({ type: "call_staff", reason: "repeat_question" });
    return;
  }
  decision.steps = kept;
}

/**
 * ИНВАРИАНТ «НА ВОПРОС — СНАЧАЛА ОТВЕТ» (живые случаи 24.12.2026; аудит недели: 59 из 129 вопросов клиентов без ответа по сути).
 * ОДНО место на все ветки решения, после правки повторов: ход с вопросом или просьбой клиента (decide.ts::operatorQuestionTurn)
 * не уходит ответом из одних «понял», приветствия и наших вопросов (роль, номер, детали). Тогда первым идёт ответ: снятая как
 * повтор справка другими словами, иначе честное «на этот вопрос ответит специалист»; «понял» при этом не нужен. Фраза, которая
 * звучала в двух последних ответах бота, второй раз подряд не звучит. Намеренная тишина (человек ведёт, жалоба, рекрутёр) — не наша.
 */
const NOT_AN_ANSWER: ReadonlySet<PhraseKey> = new Set(["got_it", "greet", "greet_assalom", "greet_continue", "ask_role", "ask_role_brand",
  "ask_phone", "ask_phone_seller", "phone_where", "offer_call", "role_details_buyer", "role_details_seller", "role_details_missing"]);
const GREETING_KEYS: ReadonlySet<PhraseKey> = new Set(["greet", "greet_assalom"]);
const HONEST_KEYS: readonly PhraseKey[] = ["honest_by_specialist", "details_by_agent"];
/** «Нафахмидам», «не понял», «??» до заявки, а бот решил молчать (живой случай 23.12.2026): один раз за разговор честное
 *  «ответит специалист» вместо тишины. Закрытый жалобой разговор, вакансия и аренда идут своим путём. */
const CONFUSED = /^(?:[?？\s]+|(?:я\s+|ман\s+|ма\s+)?(?:не\s*понял[аи]?|не\s*понимаю|непонятно|нафа[ҳх]мидам|намефа[ҳх]мам)[\s.!?]*)$/iu;
function clientConfusedBeforeLead(decision: OperatorDecision, u: Understanding): boolean {
  const { state } = decision;
  // Переписку ведёт сотрудник, грубость или жалоба: говорит человек, бот не встревает.
  if (decision.actions.some(action => action.type === "call_staff" && ["staff_thread", "rude", "complaint", "closed_followup"].includes(action.reason))) return false;
  return !decision.steps.length && !state.leadAccepted && !state.closed && state.role !== "job" && state.role !== "rent" &&
    HONEST_KEYS.every(key => !state.spoken[key]) && CONFUSED.test(u.quote.trim());
}
export function answerQuestionFirst(decision: OperatorDecision, u: Understanding, recent: OperatorTurnRequest["input"]["recent"],
  sent: readonly string[] = []): void {
  if (decision.handoff || decision.yielded) return;
  const confused = clientConfusedBeforeLead(decision, u);
  if (!operatorQuestionTurn(u) && !confused) return;
  if (decision.steps.some(step => !NOT_AN_ANSWER.has(step.key))) return;
  const restoring = decision.repeatedAnswers ?? [];
  // Тишина остаётся тишиной (человек ведёт, вопрос о роли исчерпан, заявка и «ок»), кроме снятого повтора справки.
  if (!decision.steps.length && !restoring.length && !confused) return;
  const lastBot = [...(recent ?? []).filter(turn => turn.role === "assistant").map(turn => turn.text), ...sent].slice(-2);
  const heard = new Set(lastBot.flatMap(text => [sameLine(text), ...text.split(/(?<=[.!?])\s+|\n+/u).map(sameLine)]).filter(Boolean));
  const candidates = [...restoring, ...HONEST_KEYS.map(key => ({ key, vars: {} }))];
  let answer: OperatorStepOut | null = null;
  for (const candidate of candidates) {
    const variants = OPERATOR_PHRASES[candidate.key][decision.language].length;
    const from = decision.state.spoken[candidate.key] ?? 0;
    answer = Array.from({ length: variants }, (_, i) => ({ key: candidate.key, vars: candidate.vars, variant: from + i }))
      .find(step => !heard.has(sameLine(renderOperatorStep(step, decision.language)))) ?? null;
    if (answer) break;
  }
  if (!answer) return;
  decision.state.spoken[answer.key] = answer.variant + 1;
  const greeting = decision.steps.filter(step => GREETING_KEYS.has(step.key));
  // «Понял» рядом с ответом лишний; из наших вопросов остаётся последний (не больше двух шагов, decide.ts::compose).
  const asks = decision.steps.filter(step => !GREETING_KEYS.has(step.key) && step.key !== "got_it").slice(-1);
  decision.steps = [...greeting, answer, ...asks];
  decision.silent = false;
  decision.actions = decision.actions.filter(action => !(action.type === "call_staff" && action.reason === "repeat_question"));
}

export async function runOperatorTurn(request: OperatorTurnRequest): Promise<OperatorTurnResult> {
  const now = request.now ?? new Date();
  const previous = readOperatorState(request.storedState, now);
  // Проверяющий (lib/botReviewers.ts) пишет «сброс»: память разговора с нуля, модель не зовётся.
  if (request.ctx.reviewer && REVIEWER_RESET.test(clientOwnWords(request.input.current))) {
    const state = initialOperatorState();
    const language: OperatorLanguage = previous.language ?? "ru";
    const step: OperatorStepOut = { key: "reviewer_reset", vars: {}, variant: 0 };
    const text = renderOperatorStep(step, language);
    return { text, parts: [text], language, steps: [step], facts: {}, actions: [], state, stored: serializeOperatorState(state, now),
      understanding: understandFallback(request.input, state, request.ctx) };
  }
  reconcileAskedRole(previous, request.input.recent, request.input.sentBotTexts);
  // После сверки: приветствие до первого слова клиента — вопрос уже задан, второй раз не спрашиваем (27.11.2026).
  if (request.ctx.botWelcomed) seedStateFromBotWelcome(previous);
  let understanding = await understandTurn(request.input, previous, request.ctx, request.model, request.timeoutMs);
  // Вопрос к каталогу — каталог спрашиваем ДО решения: decide.ts остаётся чистой функцией и только читает ответ.
  // «В каких районах у вас есть?» — сначала районы; не назвал (пусто, выключен, сбой) — понимание прежнее, ответ прежний.
  // «Какие цены в Сино?» — тем же порядком: каталог назвал цены — ответ каталога, иначе всё как раньше.
  const districtsQuery = districtsAsked(understanding, previous);
  const pricesQuery = districtsQuery ? null : pricesAsked(understanding, previous, request.ctx);
  const cityQuery = districtsQuery ?? pricesQuery;
  const named = cityQuery ? await catalogFactsFor(request, cityQuery) : null;
  if (districtsQuery && named?.status === "districts") understanding = districtsTurn(understanding, districtsQuery);
  else if (pricesQuery && named?.status === "prices") understanding = pricesTurn(understanding, pricesQuery);
  const ctx: OperatorContext = named?.status === "districts" || named?.status === "prices" ? { ...request.ctx, catalog: named }
    : understanding.catalogQuestion ? { ...request.ctx, catalog: await catalogFactsFor(request, understanding.catalogQuery) } : request.ctx;
  try {
    const decision = decide(previous, understanding, ctx);
    withoutOwnRepeats(decision, request.input.recent, request.input.sentBotTexts, { priceAsked: understanding.priceAsked === true,
      catalogAsked: understanding.catalogQuestion === true });
    answerQuestionFirst(decision, understanding, request.input.recent, request.input.sentBotTexts);
    // После правки повторов: ход мог стать тишиной только сейчас (Б2, 28.11.2026).
    markOperatorContentSilence(decision, understanding, ctx);
    let parts = decision.steps.map(step => renderOperatorStep(step, decision.language));
    let text = renderOperatorReply(decision.steps, decision.language) || null;
    if (text && request.ownWords?.enabled) {
      const composed = await composeOperatorReply({ steps: decision.steps, template: text, language: decision.language, current: request.input.current,
        ...(request.input.recent ? { recent: request.input.recent } : {}), conversationId: request.input.conversationId ?? null,
        ...(request.ownWords.model ? { model: request.ownWords.model } : {}) });
      if (composed.source === "model") { text = composed.text; parts = [composed.text]; }
    }
    const facts = Object.assign({}, ...decision.steps.map(step => step.vars)) as OperatorTurnResult["facts"];
    return { text, parts, language: decision.language, steps: decision.steps, facts, actions: decision.actions, state: decision.state,
      stored: serializeOperatorState(decision.state, now), understanding, ...(decision.handoff ? { handoff: decision.handoff } : {}),
      ...(decision.yielded ? { yielded: true as const } : {}), ...(decision.contentSilence ? { contentSilence: true as const } : {}) };
  } catch (error) {
    // Ход не собрался (фраза, память): не молчим — запасной шаг «контакт», ошибка в журнал.
    void logSystemError("ai", `[alarm] Оператор заявок: ход не собран (диалог ${request.input.conversationId ?? "?"}): ` +
      `${error instanceof Error ? error.message : String(error)}`.slice(0, 500), { dedupKey: `operator-turn-failed:${request.input.conversationId ?? "?"}` });
    return fallbackTurn(previous, understanding, request.ctx, now);
  }
}
