/**
 * ОПЕРАТОР ПРИЁМА ЗАЯВОК — РЕШЕНИЕ ШАГА (docs/bot-operator/SPEC.md: «Роли и шаги», «Чего бот не делает никогда», «Тон»,
 * таблица случаев 1–26).
 *
 * ЧИСТАЯ синхронная функция: без базы, сети, времени и случайности. Вариант фразы — счётчик в состоянии
 * (`spoken`), поэтому один и тот же вход всегда даёт один и тот же выход, и второй раз звучит другой вариант.
 *
 * Модель шаг не выбирает: она только понимает ход (understand.ts). Здесь — роли, шаги, пределы и запреты:
 *  - вопрос о роли не больше двух раз (второй раз другими словами), потом тишина;
 *  - вопрос о деталях один раз на роль, только про недостающее; любой ответ принимается;
 *  - голая роль без сути («Мефрушем») — сначала один вопрос по сути, и в WhatsApp тоже (владелец 22.11.2026); роль и суть
 *    (или номер в словах клиента) и номер есть — заявка в этот же ход; номера нет — просьба номера до
 *    `maxPhoneAsks`, потом один раз номер офиса. Детали до заявки НЕ собираем (владелец 20.11.2026: «агент для чего тогда
 *    существует?»): один мягкий необязательный вопрос о деталях — в ответе с заявкой, ответ уходит агенту заметкой;
 *  - номер в словах клиента — заявка ВСЕГДА (любая роль, кроме вакансии и аренды), даже после грубости или жалобы;
 *  - комиссия продавцу — сама один раз, только если продавцом он назвался сам (не по теме рекламы), и на его прямой вопрос;
 *    покупателю — никогда;
 *  - после принятой заявки бот не молчит (владелец 20.11.2026): отвечает коротко по делу, вопрос и новую деталь передаёт
 *    агенту заметкой и говорит об этом; без подбора объектов, без вопросов о бюджете и районе, без повтора одной фразы.
 *    Молчит после заявки только на «ок» и смайлик, на повторное «спасибо», пока клиент дописывает подряд, и пока сотрудник
 *    сам ведёт переписку (`ctx.staffActive`);
 *  - роль не теряется между ходами, язык липкий (меняет только осмысленный текст клиента);
 *  - вне Душанбе — заявка с `outOfArea` (её решает директор), клиенту не отказываем;
 *  - грубость и жалоба — одна спокойная фраза, сотрудник, дальше молчим (сотрудника зовём ТОЛЬКО здесь).
 * Ответ — не больше двух шагов (в каждой фразе одно предложение), вопрос — только у вопроса о роли.
 */
import { budgetPhraseFromWords } from "../../lib/clientBudget.js";
import { clientPlaceAnswer } from "../../lib/clientPlace.js";
import { officeStreetAddress } from "../vacancyFacts.js";
import { operatorCallbackTimeText, operatorPropertyFactsText, operatorWhereVar } from "./phrases.js";
import {
  OPERATOR_DETAIL_FIELDS, type OperatorAction, type OperatorCatalogQuery, type OperatorContext, type OperatorDecision, type OperatorDetailField, type OperatorDetails,
  type OperatorLanguage, type OperatorRole, type OperatorState, type OperatorStepOut, type PhraseKey, type PhraseVars, type Understanding,
} from "./types.js";

/** Что спрашиваем у покупателя и у продавца (SPEC, таблица ролей). */
export const OPERATOR_BUYER_FIELDS: readonly OperatorDetailField[] = ["rooms", "district", "budget"];
/** Продавцу — три главных пункта, а не анкета: площадь, этаж, ремонт агент узнает сам (владелец 20.11.2026). */
export const OPERATOR_SELLER_FIELDS: readonly OperatorDetailField[] = ["district", "rooms", "price"];
/**
 * ЗВАЛ ЛИ КЛИЕНТ СТРОКУ «ЭТО ОБЪЕКТ №…, ЦЕНА …» (аудит личек 09.12.2026, класс 1: 42 из 49 таких строк ушли без вопроса о цене —
 * на «Ок», «Хозир», «Какая инфраструктура рядом?», «какие услуги?», «где офис?», вложение). Строка с ценой — ответ только на
 * вопрос о цене (код `priceAsked` или метка `property_price`), на общий интерес к объекту без своего вопроса («интересует»,
 * кнопка рекламы «подробнее», пересланный пост, «конкретней») или на объект, только что названный самим клиентом (`fresh`).
 * Другой вопрос об объекте (место, этажность, инфраструктура, документы) — свой ответ или «скажет агент», цену не прибавляем.
 */
export function operatorPropertyLineAsked(u: Understanding, fresh: boolean): boolean {
  if (u.priceAsked === true || u.question === "property_price") return true;
  if (u.ackOnly || u.thanksOnly || u.greetingOnly || u.officeQuestion || u.placeQuestion) return false;
  // «Квартира продаётся?», «Ин хонаро фурӯхтагиед?», «Ҳамин вариант ҳаст?» — в продаже ли объект: строка объекта и есть ответ.
  const availability = u.aboutThisProperty && AVAILABILITY_ASK.test(u.quote);
  // «Расскажите про эту квартиру», «дар бораи ин хона гӯед» — просьба о карточке целиком: строка объекта и есть ответ.
  const tellAbout = u.aboutThisProperty && TELL_ABOUT.test(u.quote);
  return fresh || availability || tellAbout || u.adOpener || u.attachments.ownPost || u.propertyFacts === "all" ||
    (u.aboutThisProperty && u.question === "none");
}
const AVAILABILITY_ASK = /(?<![\p{L}])(?:прода[её]тс\p{L}*|продан\p{L}*|актуальн\p{L}*|фур[уӯ]хта\p{L}*|ҳаст|хаст)(?![\p{L}])|в\s+продаже/iu;
const TELL_ABOUT = /(?<![\p{L}])(?:расскаж\p{L}*|дар\s+бора(?:и|ӣ)|ма[ъ]?лумот\s+(?:ди[ҳх]\p{L}*|г[ӯу]\p{L}*|навис\p{L}*))(?![\p{L}])/iu;
/** Пометка агенту: номер в заявке — не самого клиента, а человека, которого он советует (24.12.2026). */
export const THIRD_PARTY_NOTE = "Номер ДРУГОГО человека: клиент передал контакт знакомого, которому нужна недвижимость";
/**
 * Номер этого хода — номер другого человека: клиент явно сказал так в этом же сообщении («номер брата 93…») или бот только что
 * просил именно его. Своё слово («мой номер», «мне звоните», «рақами ман») — всегда номер самого клиента (ревью #653, п.1).
 */
export function operatorThirdPartyPhone(s: OperatorState, u: Understanding): boolean {
  if (!u.phone || u.ownNumber) return false;
  const asked = s.flags.thirdPartyPending;
  return !!u.otherPersonContact || (asked !== undefined && (s.flags.clientTurns ?? 0) - asked <= 2);
}

/**
 * ВОПРОС ИЛИ ПРОСЬБА КЛИЕНТА В ЭТОМ ХОДЕ (24.12.2026, инвариант «на вопрос — сначала ответ»): такой ход не может получить в
 * ответ только «понял», приветствие или наш вопрос (роль, номер). Проверяет одно место — index.ts::answerQuestionFirst.
 * «Позовите человека» и «когда позвоните?» сюда не входят: их ответ и есть просьба номера («специалист позвонит»).
 */
/** Клиент прислал нашу же приветственную строку («Здравствуйте! Чем мы можем вам помочь?» — шаблон Meta): это не вопрос к нам. */
const BUSINESS_GREETING_ECHO = /чем\s+(?:мы\s+)?(?:можем|могу)\s+(?:вам\s+)?помочь|чӣ\s+(?:хел\s+)?ёрӣ\s+(?:расонда\s+)?метавонем|ба\s+шумо\s+чӣ\s+ёрӣ/iu;
export function operatorQuestionTurn(u: Understanding): boolean {
  if (BUSINESS_GREETING_ECHO.test(u.quote)) return false;
  if (!u.hasText || u.ackOnly || u.thanksOnly || u.greetingOnly || u.adOpener || u.rude || u.complaint || u.offTopic) return false;
  if (u.role === "job" || u.role === "rent" || u.phone) return false;
  if (u.catalogQuestion || u.developerQuestion || u.otherPersonContact || u.answerFirst) return true;
  if (u.officeQuestion || u.agencyPhoneQuestion || u.installmentQuestion || u.stockQuestion || u.photoRequest || u.appointmentQuestion ||
    u.botQuestion || u.placeQuestion) return true;
  if (u.question === "none" || u.question === "staff" || u.question === "status") return false;
  return askedForReal(u);
}

/** Справочные ответы, которые в разговоре звучат один раз (повтор — не та же фраза, а сигнал человеку). */
export const ONCE_PER_CONVERSATION: ReadonlySet<PhraseKey> = new Set(["where_work", "work_hours", "identity", "bot_identity", "buyer_free",
  "no_installment", "stock_yes", "services_intro", "appointment_by_phone"]);
/** Отметки «передал агенту» после заявки: клиент дописывает подряд — отмечаем один раз на серию. */
const ACK_KEYS: ReadonlySet<PhraseKey> = new Set(["note_added", "question_noted", "lead_status", "no_agent_noted"]);
/** Фразы, после которых короткое «да» / «+» / «👍» — согласие на звонок (повторное ревью 23.11.2026). */
const OFFER_KEYS: ReadonlySet<PhraseKey> = new Set(["offer_call", "ask_phone", "ask_phone_seller", "phone_where", "ask_phone_whatsapp"]);
/** Вопросы, на которые у бота до заявки фактов нет: ответ «скажет агент», а не голая просьба номера (владелец 21.11.2026). */
const QUESTION_FOR_AGENT: ReadonlySet<Understanding["question"]> = new Set(["other", "property_other", "property_price"]);
/** Шагов в ответе не больше двух: одна мысль на сообщение, не больше двух предложений (SPEC, правило 10 и «Тон»). */
export const OPERATOR_MAX_STEPS = 2;

export function emptyOperatorDetails(): OperatorDetails {
  return Object.fromEntries(OPERATOR_DETAIL_FIELDS.map(field => [field, null])) as OperatorDetails;
}

export function initialOperatorState(): OperatorState {
  return { version: 2, role: "unknown", step: "start", language: null, asked: { role: 0, details: 0, phone: 0 }, spoken: {},
    propertyId: null, details: emptyOperatorDetails(), callback: { when: null, textOnly: false }, noCall: false,
    outOfArea: false, place: null, flags: { bargainAsked: false, adPriceAsked: false, propertyLineFor: null, lastAck: false, sellerByWords: false, bothRoles: false,
      roleChangedFrom: null, clientTurns: 0, phoneAskTurn: 0, agentTopicPending: false, signaled: [], closedBy: null }, leadAccepted: false,
    staffCalled: false, closed: false, jobAnswered: null };
}

interface Draft { key: PhraseKey; vars: PhraseVars }
const draft = (key: PhraseKey, vars: PhraseVars = {}): Draft => ({ key, vars });

const DETAIL_LABEL: Readonly<Record<OperatorDetailField, string>> = {
  rooms: "комнат", district: "район", budget: "сумма", area: "площадь", floor: "этаж", renovation: "ремонт", price: "цена", units: "объектов",
};

/**
 * Деталь словами клиента, проверенная до записи в память бота (25.12.2026): «кучо?» («где?»), «фарке надора» («всё равно»)
 * и «новостройка» районом не считаются. Правило места одно на CRM: lib/clientPlace.ts. null: клиент этого не назвал.
 */
function statedDetail(field: OperatorDetailField, value: string | null | undefined): string | null {
  return field === "district" ? clientPlaceAnswer(value)?.slice(0, 80) ?? null : value || null;
}

/** Деталь для заметки агенту. Место проверяем и здесь: в разговорах, начатых до правки, в памяти лежит «кучо». */
function noteDetail(field: OperatorDetailField, value: string | null): string | null {
  const stated = statedDetail(field, value);
  return stated && field === "budget" ? budgetPhraseFromWords(stated)?.text ?? stated : stated;
}

/** Голосовое не скачалось (26.12.2026): бот просит написать текстом один раз, а сотрудник должен знать, что оно было. */
const VOICE_FAILED_NOTE = "Присылал голосовое, оно не открылось: послушайте в переписке";

/** Заметка агенту (по-русски, это не текст клиенту): роль, детали, пожелания, слова клиента. */
export function operatorLeadNote(s: OperatorState, u: Understanding, ctx: OperatorContext): string {
  const parts: string[] = [];
  const shortId = ctx.focus && ctx.focus.propertyId === s.propertyId ? ctx.focus.shortId : null;
  if (s.role === "seller" && s.flags.bothRoles) parts.push("Хочет и продать своё, и купить другое (две роли): продажа — эта заявка, покупку уточнить");
  else if (s.role === "seller") parts.push("Хочет продать");
  else if (s.role === "buyer_property") parts.push(shortId ? `Интересует объект №${shortId}` : "Спрашивал объект с рекламы, объект не определён");
  else if (s.role === "buyer") parts.push("Ищет недвижимость");
  else parts.push("Цель не названа, уточнить: покупка или продажа");
  const details = OPERATOR_DETAIL_FIELDS.flatMap(field => {
    const value = noteDetail(field, s.details[field]);
    return value ? [`${DETAIL_LABEL[field]}: ${value}`] : [];
  });
  if (details.length) parts.push(details.join("; "));
  if (s.outOfArea) parts.push(`Объект не в Душанбе${s.place ? `: ${s.place}` : ""}`);
  if (s.flags.roleChangedFrom) parts.push(`Роль изменилась: сначала ${s.flags.roleChangedFrom === "seller" ? "продавал" : "покупал"}, теперь ${leadRole(s.role) === "seller" ? "продаёт" : "покупает"}`);
  if (s.flags.adPriceAsked) parts.push("Спрашивал цену объекта с рекламы");
  if (s.flags.bargainAsked) parts.push("Спрашивал про торг и скидку");
  if (s.callback.when) parts.push(`Когда звонить: «${s.callback.when}»`);
  if (s.callback.textOnly) parts.push(textOnlyNote(ctx));
  else if (s.noCall) parts.push("Просит не звонить");
  if (s.flags.whatsappCall) parts.push(WHATSAPP_CALL_NOTE);
  if (u.attachments.voice === "failed" || s.spoken.voice_failed) parts.push(VOICE_FAILED_NOTE);
  if (u.quote) parts.push(`Слова клиента: «${u.quote}»`);
  return parts.join(". ").slice(0, 600);
}

/** Фразы, которыми бот объявляет заявку принятой в ЭТОМ разговоре (decide.ts::leadMessage). */
const LEAD_ANNOUNCE_KEYS: readonly PhraseKey[] = ["lead_and_details_seller", "lead_and_details_buyer", "lead_and_details_missing",
  "lead_known_phone", "lead_callback", "lead_callback_time", "lead_text_only", "phone_received", "out_of_area_accepted"];

/** Вопросы, которые сами по себе — дело к агенту (цена, объект, условия, «когда позвонят», «позовите человека»). */
const BUSINESS_QUESTIONS: ReadonlySet<Understanding["question"]> = new Set(["fee", "property_price", "property_other", "status", "staff"]);

/**
 * Ход по делу: роль, номер, детали, объект, время звонка, вложение, вопрос к агенту (27.11.2026). «Кто вы?», «часы работы»,
 * «где работаете?» бот отвечает сам и делом не считает; отрицание просьбы («какой дархост, я ничего не сказал») — тоже не дело.
 */
function businessMove(u: Understanding): boolean {
  if (u.deniesRequest) return false;
  return !!(u.phone || u.role || u.hasDetails || u.outsidePlace || u.bargain || u.showing || u.callback.when || u.callback.textOnly ||
    u.callback.noCall || u.attachments.media || u.attachments.ownPost || u.attachments.voice !== "none" || u.aboutThisProperty ||
    u.placeQuestion || u.catalogQuestion || u.propertyFacts || u.priceAsked || u.stockQuestion || u.installmentQuestion || u.nextStepQuestion ||
    u.photoRequest || u.agentTopic || u.rude || u.complaint || BUSINESS_QUESTIONS.has(u.question) ||
    (u.question === "other" && u.hasText && /[?؟]/u.test(u.quote)));
}

/**
 * ПОСЛЕ ЗАЯВКИ КЛИЕНТ НАПИСАЛ ПО ДЕЛУ, А БОТ ПРОМОЛЧАЛ (28.11.2026, разбор 70 переписок без ответа, Б2).
 *
 * ФАКТ (прод 22–28.11): все решения «не отвечать» шли одним кодом `lead_only_operator_silent` из списка намеренной тишины,
 * и сторож «клиент ждёт» их не видел — под него попадали и «ок», и «пришлите адрес», «???», требования к дому, вопрос о
 * вакансии. Пометка агенту при этом уходила не всегда (из 11 таких ходов — у четырёх). Здесь — одно правило, по которому
 * тишина после заявки считается «по содержанию»: ход по делу, вопрос, «???», вложение, а не «ок / спасибо / смайлик /
 * приветствие / чужой пост / не по теме». Чистая функция.
 */
export function operatorContentMessage(u: Understanding): boolean {
  // Файл без слов (фото, видео, документ, голосовое) после заявки — тоже ход по делу (Б3, 29.11.2026); стикер и лайк — нет.
  if (!u.reaction && !u.attachments.foreignPost && operatorFileTotal(u.attachments.files) > 0 && !u.offTopic && !u.adOpener) return true;
  if (u.ackOnly || u.thanksOnly || u.reaction || u.greetingOnly || u.offTopic || u.adOpener) return false;
  if (u.attachments.foreignPost && !u.hasText) return false;
  if (businessMove(u)) return true;
  const quote = u.quote.trim();
  if (/^[?？]+$/u.test(quote)) return true; // «???» после заявки — клиент ждёт ответа (39032492: через пять часов)
  return u.hasText && quote.length >= 4 && (u.question !== "none" || quote.split(/\s+/u).length >= 2);
}

function operatorFileTotal(files: Understanding["attachments"]["files"]): number {
  return (files?.image ?? 0) + (files?.video ?? 0) + (files?.audio ?? 0) + (files?.document ?? 0);
}

/**
 * Пометка агенту о файлах без слов: «Клиент прислал 3 файла (фото: 2, видео: 1)». Число — на момент пометки: пачка, которая
 * ещё идёт, новой пометки не получает (одна пометка на серию, `recentTurn`). Без счётчика (старый путь) — прежний текст.
 */
export function operatorFilesNote(files: Understanding["attachments"]["files"]): string {
  const total = operatorFileTotal(files);
  if (!total) return "Клиент прислал вложение без слов";
  const mod10 = total % 10, mod100 = total % 100;
  const noun = mod10 === 1 && mod100 !== 11 ? "файл" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "файла" : "файлов";
  const parts = [["фото", files?.image], ["видео", files?.video], ["голосовых", files?.audio], ["документов", files?.document]]
    .filter((part): part is [string, number] => typeof part[1] === "number" && part[1] > 0).map(([name, n]) => `${name}: ${n}`);
  return `Клиент прислал ${total} ${noun} (${parts.join(", ")})`;
}

/**
 * Итог хода после всех правок ответа (повтор своей фразы мог убрать шаги, index.ts::withoutOwnRepeats): заявка уже есть,
 * бот молчит, сотрудник переписку сейчас не ведёт, а клиент написал по делу — тишина «по содержанию» (`contentSilence`) и
 * ОБЯЗАТЕЛЬНАЯ пометка агенту в карточку, если её ещё нет. Клиенту ничего не добавляет. Вложения без слов подряд — одна
 * пометка на серию (следующие в пределах серии — без пометки, код тот же). Меняет `decision` на месте.
 */
export function markOperatorContentSilence(decision: OperatorDecision, u: Understanding, ctx: Pick<OperatorContext, "recentTurn">): void {
  if (decision.steps.length || decision.handoff || decision.yielded || !decision.state.leadAccepted || !operatorContentMessage(u)) return;
  decision.contentSilence = true;
  if (decision.actions.some(action => action.type === "append_note")) return;
  const quote = u.quote.trim();
  if (!u.hasText && !quote) {
    if (ctx.recentTurn) return;
    decision.actions.push({ type: "append_note", note: `${operatorFilesNote(u.attachments.files)}, бот не ответил: посмотрите переписку`, phone: null });
    return;
  }
  decision.actions.push({ type: "append_note", note: `Клиент пишет, бот не ответил: «${quote.slice(0, 400)}»`, phone: u.phone });
}

/**
 * Пустой ход для заявки (27.11.2026): приветствие, одинокий «?», «кто вы?», «какой дархост, я ничего не сказал» — слова без дела.
 * «Ок», «спасибо», смайлик, вложение без слов сюда не входят: у них свой путь (тишина, «пожалуйста», реакция).
 */
function emptyMove(u: Understanding): boolean {
  if (businessMove(u)) return false;
  return (u.hasText && !u.ackOnly && !u.thanksOnly) || (/^[?？]+$/u.test(u.quote.trim()) && !u.attachments.foreignPost);
}

/**
 * У заявки есть суть В ЭТОЙ переписке: клиент здесь уже говорил по делу (флаг `leadHere`), бот здесь объявил заявку, роль
 * известна, или переписку ведёт сотрудник. Память до правки 27.11.2026 флага не знает — тогда по роли и объявленной заявке:
 * «заявка принята» с ролью «неизвестно» и без единой фразы о заявке — это карточка из другого места, а не просьба здесь.
 */
function leadSubjectHere(s: OperatorState, ctx: OperatorContext): boolean {
  if (ctx.staffThread) return true;
  if (!s.leadAccepted) return false;
  return s.flags.leadHere === true || s.role !== "unknown" || LEAD_ANNOUNCE_KEYS.some(key => (s.spoken[key] ?? 0) > 0);
}

function leadRole(role: OperatorRole): "buyer" | "seller" | null {
  return role === "seller" ? "seller" : role === "buyer" || role === "buyer_property" ? "buyer" : null;
}

export function decide(prev: OperatorState, u: Understanding, ctx: OperatorContext): OperatorDecision {
  const s: OperatorState = structuredClone(prev);
  const actions: OperatorAction[] = [];
  const answers: Draft[] = [];
  const flow: Draft[] = [];
  const said = (key: PhraseKey) => (s.spoken[key] ?? 0) > 0;
  if (u.bothRoles) s.flags.bothRoles = true;
  // Содержательный ход клиента (не «ок», не приветствие, не кнопка): по ним — пауза между просьбами номера (21.11.2026).
  // «Давайте», «майлаш» — согласие, а не новое содержание: паузу между просьбами номера не двигает (третий круг ревью #345).
  if (u.hasText && !u.ackOnly && !u.thanksOnly && !u.greetingOnly && !u.adOpener && !(u.agrees && !u.hasDetails && u.question === "none" && !u.phone)) {
    s.flags.clientTurns = (s.flags.clientTurns ?? 0) + 1;
  }
  // Продавцом клиент назвался сам (не только тема рекламы «для собственников»): комиссию сами называем только ему.
  if (u.role === "seller") s.flags.sellerByWords = true;
  else if (u.role === "buyer") s.flags.sellerByWords = false;
  const commissionSaid = () => said("seller_intro") || said("seller_commission") || answers.some(a => a.key === "seller_commission");
  const callStaff = (reason: Extract<OperatorAction, { type: "call_staff" }>["reason"]) => {
    if (s.staffCalled && reason !== "complaint") return;
    s.staffCalled = true;
    actions.push({ type: "call_staff", reason });
  };
  /**
   * Бот молчит по делу («не понял», вложения, номер не дали): сигнал на КАЖДОЕ такое молчание — дверь «клиент ждёт» держит
   * один сигнал на эпизод ожидания (ключ — начало неотвеченной серии). Так новый эпизод (после ответа человека) снова даёт
   * сигнал, а серия сообщений подряд — один (ревью #333, третий круг). «Ок» и «спасибо» сигнала не дают.
   */
  const signal = (reason: "unclear" | "attachments" | "no_phone") => {
    if (u.ackOnly || u.thanksOnly) return;
    actions.push({ type: "call_staff", reason });
  };
  /** Раз в сутки на переписку (после срока эстафеты бот отвечает сам, но сотруднику знать полезно — не на каждый ход). */
  const signalDaily = (reason: "staff_thread") => {
    if (s.flags.signaled.includes(reason)) return;
    s.flags.signaled = [...s.flags.signaled, reason];
    actions.push({ type: "call_staff", reason });
  };
  let handoff: OperatorDecision["handoff"];

  // ── язык: липкий, меняет только осмысленный текст ─────────────────────────
  // Переход на русский посреди таджикского разговора — только по русской фразе (служебные слова, без таджикских букв), а не по
  // перечню «этаж, комната, цена» (часовая сверка 21.11.2026, b16a44b4: «ш.Ваҳдат… квартира 8 этаж» → ответ по-русски).
  if (u.languagePreference) s.language = u.languagePreference;
  else if (u.language && (!s.language || u.language === s.language || u.language !== "ru" || u.languageSwitchOk !== false)) s.language = u.language;
  // Язык клиента ещё не известен, а он поздоровался («Ассалому алайкум», «Салом», «Здравствуйте»): язык — по его приветствию, а
  // не по прошлому ответу бота (прод 23.11.2026: на «😍» бот ответил по-русски по умолчанию, и этот же русский ответ потом
  // решил язык «Ассалому алайкум»). Известный язык приветствие не меняет: русский клиент с «Салом» остаётся на русском.
  else if (!s.language && u.greetingLanguage) s.language = u.greetingLanguage;
  // В сообщении языка нет (номер, «ок»): язык разговора — по последней реплике с ясным языком (клиента или сотрудника), а не
  // «русский по умолчанию» и не устаревшая память (20.11.2026: таджикский разговор, номер, ответ ушёл по-русски). Пока язык
  // клиента не известен, этот язык — только на ход, в память не ложится: им может оказаться прошлый ответ самого бота на языке
  // по умолчанию, и тогда «по умолчанию» стал бы «языком клиента» навсегда (23.11.2026).
  else if (u.contextLanguage && s.language) s.language = u.contextLanguage;
  else if (!s.language && !u.contextLanguage && u.languageHint) s.language = u.languageHint;
  // Чужой пост при неизвестном языке — таджикский (SPEC, случай 20); язык разговора от этого не меняется.
  const language: OperatorLanguage = s.language ?? u.contextLanguage ?? (u.attachments.foreignPost ? "tg" : "ru");
  let yielded = false;
  let reopenedAfterComplaint = false;
  const finish = () => {
    // После жалобы разговор ведёт человек: бот отвечает на вопрос по делу, но сам ничего не выспрашивает (22.12.2026).
    if (reopenedAfterComplaint) for (let i = flow.length - 1; i >= 0; i--) if (ASK_AFTER_COMPLAINT.has(flow[i]!.key)) flow.splice(i, 1);
    // Справочный ответ (где работаем, часы, «вы бот?», «для покупателя бесплатно», «кто вы») звучит в разговоре ОДИН раз:
    // повторять его — пластинка (живые диалоги 12–14.11: «работаем только в Душанбе» по три раза). Повтор вопроса — без
    // той же фразы; если сказать больше нечего — сигнал человеку (ревью #333, часовая сверка 20.11).
    const repeated = answers.filter(item => ONCE_PER_CONVERSATION.has(item.key) && said(item.key));
    // Снятый повтор справки помним: если ответ хода без него стал бы одним «понял» или нашим вопросом, index.ts вернёт его
    // другими словами (инвариант «на вопрос — сначала ответ», 24.12.2026; класс: «где работаете?» дважды → только вопрос о роли).
    const repeatedAnswers = repeated.map(item => ({ key: item.key, vars: item.vars }));
    if (repeated.length) {
      for (const item of repeated) answers.splice(answers.indexOf(item), 1);
      if (!answers.length && !flow.length && !u.ackOnly && !u.thanksOnly &&
        !actions.some(action => action.type === "call_staff" || action.type === "follow_up")) actions.push({ type: "call_staff", reason: "repeat_question" });
    }
    // «Мой номер …, а это номер брата …»: номер брата — отдельной заявкой ПЕРВЫМ действием (старый путь запоминает его до
    // приёма заявки клиента, и приём не кладёт его клиенту в запасные, lib/referralLead.ts::withoutReferralPhones).
    if (u.otherPhones?.length && !actions.some(action => action.type === "refer_lead")) {
      actions.unshift(...u.otherPhones.map(phone => referLead(s, { ...u, phone })));
    }
    const decision = compose(s, language, answers, flow, actions, ctx.focus?.propertyId ?? null);
    // Номер другого человека: следующий номер клиента — его (заявке пометка), пока номер не пришёл (24.12.2026).
    if (decision.steps.some(step => step.key === "other_person_ask")) {
      s.flags.thirdPartyPending = s.flags.clientTurns ?? 0;
      if (u.quote) s.flags.thirdPartyWords = u.quote.slice(0, 300);
    } else if (u.phone) { delete s.flags.thirdPartyPending; delete s.flags.thirdPartyWords; }
    // ИНВАРИАНТ (ревью #333): после заявки карточка без живого агента, бот молчит не на «ок» и человека в этом ходе не
    // звали — руководство узнаёт дверью «клиент ждёт». С живым агентом сигнал — его штатный пуш о каждом сообщении.
    if (decision.silent && !handoff && s.leadAccepted && !ctx.cardAgentActive && !u.ackOnly && !u.thanksOnly &&
      !decision.actions.some(action => action.type === "call_staff" || action.type === "follow_up")) decision.actions.push({ type: "follow_up" });
    // Заявка ещё в очереди приёма (карточки нет): слова клиента — пометкой, она дождётся карточки и уйдёт агенту.
    if (decision.silent && !handoff && s.leadAccepted && !ctx.leadExists && ctx.leadPending && !u.ackOnly && !u.thanksOnly &&
      !decision.actions.some(action => action.type === "append_note")) {
      decision.actions.push({ type: "append_note", note: u.quote ? `Клиент пишет: «${u.quote}»` : operatorFilesNote(u.attachments.files), phone: null });
    }
    return { ...decision, ...(handoff ? { handoff } : {}), ...(yielded ? { yielded: true as const } : {}),
      ...(repeatedAnswers.length ? { repeatedAnswers } : {}) };
  };

  // ── факты хода в память ────────────────────────────────────────────────────
  // КАРТОЧКА У ПЕРЕПИСКИ — ЕЩЁ НЕ ЗАЯВКА ЭТОГО РАЗГОВОРА (живой случай 27.11.2026, 1a59f7b1: первое «Салом алейкум» на второй
  // номер WhatsApp «Арван» получило «Дархостатон назди агент аст», клиент: «Какой дархост, я же ничего ещё не сказал»).
  // Карточку к переписке привязывают звонок, соседняя переписка того же номера (#480), другая страница, агент руками; память
  // «заявка принята» от этого ставилась на ПЕРВОМ же ходе, и голое приветствие получало «ваша заявка у агента». Теперь пустой
  // ход (приветствие, одинокий «?», «кто вы?», «какой дархост?») в переписке, где по сути ещё ничего не сказано, идёт обычным
  // путём: приветствие и «чем помочь: купить или продать?». Ход по делу — прежний путь карточки (пометка агенту, без второй
  // заявки). Одно место на все каналы и оба номера: контекст собирает lib/operatorTurn.ts для ядра и для старого пути.
  if (ctx.leadExists) {
    if (emptyMove(u) && !leadSubjectHere(s, ctx)) {
      if (s.leadAccepted) { s.leadAccepted = false; if (s.step === "done") s.step = "start"; }
    } else if (!s.leadAccepted) { s.leadAccepted = true; s.step = "done"; if (businessMove(u)) s.flags.leadHere = true; }
    else if (businessMove(u)) s.flags.leadHere = true;
  }
  // Карточку удалили (или заявка так и не завелась), а память говорит «заявка принята»: клиент — снова новый. Роль, язык
  // и детали остаются, шаг и счётчики вопросов — с начала (ревью 19.11, Р1). Пока задание приёма в очереди — не трогаем.
  if (!ctx.leadExists && !ctx.leadPending && s.leadAccepted) {
    s.leadAccepted = false; s.step = "start"; s.asked = { role: 0, details: 0, phone: 0 };
    delete s.spoken.note_added; delete s.spoken.no_agent_noted;
  }
  // Клиент указал на объект, которого мы не узнали (этим или прошлым сообщением), а заявки ещё нет: прежний объект в памяти
  // (обычно объект рекламы) больше не объект разговора, иначе следующий номер клиента увёл бы заявку его хозяину (ревью 05.12.2026).
  const memoryVoided = !!ctx.propertyMemoryVoid && !s.leadAccepted && !ctx.leadExists && !ctx.leadPending;
  if (memoryVoided) { s.propertyId = null; s.flags.propertyLineFor = null; }
  const newCallback = !!u.callback.when && u.callback.when !== s.callback.when;
  const newTextOnly = u.callback.textOnly && !s.callback.textOnly;
  if (u.callback.when) s.callback.when = u.callback.when;
  if (u.callback.textOnly) s.callback.textOnly = true;
  const newWhatsapp = !!u.whatsappContact && !s.flags.whatsappCall;
  if (u.whatsappContact) s.flags.whatsappCall = true;
  // Клиент сам дал номер — это согласие на звонок: прежнее «не звоните» снимается.
  if (u.phone) s.noCall = false;
  const newOutOfArea = !!u.outsidePlace && !s.outOfArea;
  if (u.outsidePlace) { s.outOfArea = true; s.place = u.outsidePlace; }
  if (ctx.outOfArea) s.outOfArea = true;
  if (u.bargain) s.flags.bargainAsked = true;

  // «Когда позвонят?» второй раз (уже звучало «напомнил специалисту» или была жалоба): это уже не вопрос, а жалоба (22.12.2026).
  const complaint = u.complaint || (u.question === "status" && s.leadAccepted && (said("lead_status") || said("complaint_ack")) && !u.deniesRequest);
  // После жалобы бот не молчит на новые сообщения по делу (владелец 20.11.2026: «бот не должен же молчать»): вопрос, детали,
  // приветствие идут обычным путём, сотрудник по-прежнему получает сигнал. Новая жалоба, «ок», «спасибо» — тишина, как была.
  if (s.closed && s.flags.closedBy === "complaint" && !complaint && !u.rude && !u.ackOnly && !u.thanksOnly && !u.reaction &&
    (u.hasText || u.attachments.media || u.attachments.ownPost || u.attachments.foreignPost || u.attachments.voice !== "none")) {
    s.closed = false; s.step = s.leadAccepted ? "done" : "start"; reopenedAfterComplaint = true;
    actions.push({ type: "call_staff", reason: "closed_followup" });
  }
  if (s.closed) {
    // Разговор ведёт человек (грубость; после жалобы — её повтор): бот молчит, но номер клиента — всегда заявка, а новая
    // деталь — заметка; человек узнаёт и о новом сообщении (один сигнал на эпизод, держит дверь).
    if (u.phone && !s.leadAccepted) acceptLeadSilently(s, u, ctx, actions);
    else if (s.leadAccepted && u.phone && operatorThirdPartyPhone(s, u)) actions.push(referLead(s, u));
    else if (s.leadAccepted && (u.phone || u.hasDetails)) actions.push({ type: "append_note", note: operatorLeadNote(s, u, ctx), phone: u.phone });
    // Повтор — не новая жалоба: агенту (копия руководству была один раз, при самой жалобе) (ревью #333, четвёртый круг).
    if (!u.ackOnly && !u.thanksOnly) actions.push({ type: "call_staff", reason: "closed_followup" });
    return finish();
  }
  // Грубость и жалоба — одна спокойная фраза и человек, дальше бот молчит (SPEC «Тон», случаи 22 и 26). Заявку не заводим.
  if (u.rude) {
    answers.push(draft("rude_calm")); callStaff("rude"); s.closed = true; s.flags.closedBy = "rude"; s.step = "handoff";
    return finish();
  }
  if (complaint) {
    answers.push(draft("complaint_ack")); callStaff("complaint"); s.closed = true; s.flags.closedBy = "complaint"; s.step = "handoff";
    return finish();
  }

  // ── переписку ведёт сотрудник, заявки ещё нет (эстафета 20.11.2026, запасной вариант): бот не спрашивает ни роль, ни номер,
  // клиенту не отвечает, сотрудник получает сигнал; номер клиента — всё равно заявка.
  // Сотрудник писал здесь НЕДАВНО (в пределах срока из Настроек): бот молчит и зовёт его (ревью #333, второй круг: не
  // навсегда — после срока ход обычный, без повторного приветствия, и сигнал). Номер в словах, или WhatsApp с ясной ролью —
  // заявка всё равно; вакансия — путь рекрутёра.
  if (!s.leadAccepted && ctx.staffThread && ctx.staffActive) {
    const wordsRole = u.role === "seller" || u.role === "buyer" ? u.role : s.role === "seller" || s.role === "buyer" || s.role === "buyer_property" ? s.role : null;
    if (u.role === "job" && ctx.recruiterPath) { s.role = "job"; handoff = "recruiter"; return finish(); }
    const notCandidate = s.role !== "job" && s.role !== "rent" && u.role !== "job" && u.role !== "rent";
    if (u.role === "seller") s.role = "seller"; else if (u.role === "buyer" && s.role === "unknown") s.role = "buyer";
    if (notCandidate && (u.phone || (ctx.phoneKnown && wordsRole))) acceptLeadSilently(s, u, ctx, actions);
    // Отдельного «клиент ждёт» нет: сотрудник сейчас сам переписывается (ему — штатный пуш о сообщении), а если он молчит
    // дольше нормы — сторож молчания (тишина помечена `yielded`, не намеренной) (ревью #333, третий круг).
    yielded = true;
    return finish();
  }
  // Сотрудник писал раньше срока: бот снова ведёт разговор, а сотруднику — «клиент пишет в вашу переписку» раз в сутки.
  if (!s.leadAccepted && ctx.staffThread) signalDaily("staff_thread");

  // ── клиент указал на объект (ссылка, номер, пост), а сервер его не узнал (05.12.2026, lib/conversationProperty.ts) ─────
  // ФАКТ (прод 03.12.2026): ссылка на ролик объекта другого агента не узналась, бот назвал объект старой рекламы и отдал
  // заявку его хозяину. Теперь ни реклама, ни память объект не подставляют (контекст уже пуст), а бот просит номер объекта
  // или ссылку: не больше двух раз за разговор. После заявки агенту уходит пометка, что клиент показывает на другой объект.
  // Чужой пост, продавец (говорит о своём), вакансия, аренда и «не по теме» идут своим путём.
  // Роль не меняем (ревью 05.12.2026): ссылка ещё не значит «покупатель». На рекламе для собственников и вакансии не спрашиваем.
  /** После заявки вопрос уже задан дважды: пометка агенту уходит обычной полкой ответа после заявки, а не тишиной. */
  let unknownRefAfterLead = false, unknownRefNoted = false;
  // Каталог уже ответил на вопрос хода о ценах района (26.12.2026): ответ важнее просьбы номера объекта.
  if (ctx.propertyRefUnknown && ctx.catalog?.status !== "prices" && !u.attachments.foreignPost && !u.offTopic && !u.rude && !u.complaint &&
    ctx.ad.topic !== "seller" && ctx.ad.topic !== "job" &&
    u.role !== "seller" && u.role !== "job" && u.role !== "rent" && s.role !== "seller" && s.role !== "job" && s.role !== "rent") {
    const canAsk = (s.spoken.ask_property_ref ?? 0) < 2 && !u.phone;
    if (s.leadAccepted) {
      if (canAsk && !ctx.staffActive) {
        actions.push({ type: "append_note", note: `Клиент указал на объект, который бот не узнал${u.quote ? `: «${u.quote}»` : ""}. Уточните объект`,
          phone: u.phone });
        answers.push(draft("ask_property_ref"));
        return finish();
      }
      unknownRefAfterLead = true;
    } else if (canAsk) {
      if (u.greeting && !said("greet") && !said("greet_assalom") && !ctx.staffThread) flow.push(draft(u.greeting === "assalom" ? "greet_assalom" : "greet"));
      answers.push(draft("ask_property_ref"));
      return finish();
    }
  }

  // ── реакция-эмодзи без слов и вложений (прод 23.11.2026: «😍» на ролик) ─────────────────────────────────────────────
  // Не вложение («Спасибо, получил» — неправда), не ответ на вопрос и не заявка. Первым словом разговора — короткое спасибо и
  // приглашение написать, без вопроса «купить или продать?» (вопрос — когда клиент заговорит). Посреди разговора и повтором —
  // тишина без сигнала людям: это «ок» смайликом (владелец 10.11: людей зря не беспокоить).
  // «+» / «👍» сразу после предложения звонка или просьбы номера — это «да» (слепое ревью 23.11): ход идёт обычным путём
  // согласия (просьба номера, «куда позвонить»), а не в ветку реакций и вложений.
  // Только на ПОСЛЕДНЮЮ фразу бота «предложение звонка / просьба номера»: «👍» после «Работаем по Душанбе» — не «звоните»
  // (повторное ревью: иначе в WhatsApp такой знак молча заводил заявку с обещанием звонка).
  const lastOffer = s.flags.lastOffer ?? (said("offer_call") || s.step === "contact");
  const agreeing = !!u.agreeSign && !s.leadAccepted && lastOffer;
  if (u.reaction && !agreeing) {
    const firstWord = !s.leadAccepted && s.role === "unknown" && s.asked.role === 0 && !ctx.staffThread &&
      Object.values(s.spoken).every(count => !count);
    if (firstWord) answers.push(draft("reaction_thanks"), draft("reaction_invite"));
    return finish();
  }
  // ── вложение без своих слов: один короткий ответ, повтор — тишина и один сигнал человеку (20.11.2026) ─────────
  if (!u.hasText && !u.attachments.ownPost && !agreeing) {
    const before = answers.length + flow.length;
    if (u.attachments.voice === "failed") {
      if (!said("voice_failed")) answers.push(draft("voice_failed"));
      // Заявка уже у сотрудника: он узнаёт о голосовом сразу, а не из переписки (26.12.2026).
      if (s.leadAccepted) actions.push({ type: "append_note", note: VOICE_FAILED_NOTE, phone: null });
    }
    // Один «?» — «ау, вы тут?» (прод 24.11.2026, f0de425b: «?» после пяти дней тишины остался без ответа). После заявки —
    // напоминание, что она у агента (раз в сутки); до заявки при неясной роли — вопрос о роли.
    else if (/^[?？]+$/u.test(u.quote.trim()) && !u.attachments.media && !u.attachments.foreignPost) {
      if (s.leadAccepted) {
        if (!said("lead_reminder") && !said("no_agent_noted")) flow.push(draft(ctx.cardAgentActive ? "lead_reminder" : "no_agent_noted"));
      } else if (s.role === "unknown" && s.asked.role < 2) { flow.push(draft("ask_role")); s.asked.role += 1; s.step = "role"; }
    }
    // Чужой пост без слов (владелец 21.11.2026: «спамерам не отвечать»): без ответа и без сигнала. Свой пост (наш аккаунт, наш
    // объект) сюда не попадает — это `ownPost`, вопрос об объекте. ОДНО исключение (прод 21.11.2026, 6a122f7a: новый клиент
    // первым и единственным сообщением переслал пост и остался без ответа): сервер чужим шумом его НЕ признал (`foreignQuiet`
    // нет: подпись о жилье, поиск не закончился, не CDN Meta), а бот в разговоре ещё ничего не спрашивал — как живой оператор,
    // один короткий вопрос «купить или продать?», без «Спасибо, получил» (это только на своё вложение, SPEC п. 5) и без
    // просьбы номера. Дальше такие посты подряд — тишина без сигнала, как прежде.
    else if (u.attachments.foreignPost) {
      if (!u.attachments.foreignQuiet && !s.leadAccepted && s.role === "unknown" && s.asked.role === 0) {
        flow.push(draft("ask_role")); s.asked.role += 1; s.step = "role";
      }
      return finish();
    }
    else if (u.attachments.media && s.role === "seller" && !said("photo_ack")) answers.push(draft("photo_ack"));
    else if (!s.leadAccepted && s.role === "unknown" && !said("media_received") && !said("photo_ack")) {
      answers.push(draft("media_received"));
      if (s.asked.role < 2) { flow.push(draft("ask_role")); s.asked.role += 1; s.step = "role"; }
    }
    if (answers.length + flow.length === before && !s.leadAccepted) signal("attachments");
    return finish();
  }
  if (u.attachments.foreignPost && !said("foreign_post")) answers.push(draft("foreign_post"));

  /** Ответ каталога (index.ts спросил каталог до решения): только то, что правда в продаже; иначе честно и без выдумки. */
  const catalogDraft = (): Draft => {
    // Рубильник «Бот отвечает, что есть в продаже» выключен — прежний ответ «в Душанбе у нас есть варианты» (ревью #653, п.4).
    if (!ctx.catalogAnswers) return draft("stock_yes");
    const found = ctx.catalog;
    if (found?.status === "match" || found?.status === "nearest") {
      return draft(found.status === "match" ? "catalog_match" : "catalog_nearest", { id: found.id, what: found.what[language], price: found.price[language] });
    }
    if (found?.status === "districts") return draft("catalog_districts", { districts: found.districts[language] });
    if (found?.status === "prices") {
      const what = found.what[language], from = found.from[language], to = found.to?.[language];
      // Валюта звучит один раз, в конце: «от 420 000 до 2 700 000 сомони».
      return to ? draft("catalog_prices", { what, from: from.replace(/ \p{L}+$/u, ""), to }) : draft("catalog_prices_from", { what, from });
    }
    if (found?.status === "any") return draft("stock_yes");
    if (found?.status === "none") return draft("catalog_none");
    if (found?.status === "none_budget") return draft("catalog_none_budget");
    return draft("catalog_unknown");
  };
  /**
   * «Сначала ответ, потом номер» и «дам номер другого человека» (живой случай 24.12.2026): в этом ходе номер клиента не
   * просим и вопросом о деталях не давим — ответ на его вопрос и есть весь ход. Номер в словах — заявка, как всегда.
   */
  const holdContact = !u.phone && (u.answerFirst === true || u.otherPersonContact === true);
  // ── ответы на прямые вопросы клиента (вопросов от бота здесь нет) ─────────
  const answerQuestions = () => {
    // «Какие у вас условия?» от продавца — тот же вопрос о комиссии (живой прогон 19.11, перенесено из неотправленной правки).
    // «Какие у вас услуги?» от покупателя ПОСЛЕ заявки — тоже вопрос об условиях: ответ знаем (прод 21.11.2026, b0c0290a: «Ин роял
    // ҳом шартҳояш чихел» получил «Саволатонро ба агент расондам»). До заявки при неизвестной роли ответ — сам вопрос о роли.
    if (u.question === "fee" || (u.question === "services" && (s.role === "seller" || (s.leadAccepted && leadRole(s.role) === "buyer")))) {
      if (s.role === "seller") answers.push(draft("seller_commission", { percent: ctx.sellerCommissionPercent }));
      // «Сколько стоят ваши услуги?» и на рекламе объекта — вопрос об услугах: «для покупателя бесплатно» (прод 24.11.2026,
      // 71178348: ответ ценой объекта №214; прежнее правило SPEC, случай 10, отменено находкой 17 вместе с п. 4 и 15).
      else answers.push(draft("buyer_free"));
    }
    // «Можно фото, видео?» — фото и видео объекта присылает агент (у бота отправки фото в режиме заявок нет), а не повтор цены.
    if (u.photoRequest && !s.leadAccepted && u.role !== "seller" && s.role !== "seller") answers.push(draft("photo_by_agent"));
    // «Какие услуги вы предлагаете?» при неясной роли — сначала ответ по сути, потом вопрос о роли (прод 24.11.2026, db061eef:
    // был один вопрос «купить или продать?»). Комиссию здесь не называем: роль ещё не ясна, покупателю — никогда.
    // На рекламе объекта (роль «покупатель объекта» по фокусу) — тот же ответ ПЕРВЫМ, строка объекта только после (аудит недели
    // 06.12.2026, К3: на «Какие услуги вы предлагаете?» 19 раз из 67 пришла одна строка объекта с ценой — ответа на вопрос не было).
    if (u.question === "services" && !s.leadAccepted && s.role !== "seller" && u.role !== "seller") answers.push(draft("services_intro"));
    // «Можно записаться на приём?» — тот же класс (К3): ответ на вопрос, а не цена объекта вместо него. Номер и заявка — обычным путём.
    if (u.appointmentQuestion && !s.leadAccepted && s.role !== "seller" && u.role !== "seller") answers.push(draft("appointment_by_phone"));
    // «Где ваш офис?», «Сурогаи офисатонро» — адрес офиса, а не «Мы работаем в Душанбе» (аудит личек 09.12.2026, класс 1).
    if (u.officeQuestion) answers.push(draft("office_address", { address: officeStreetAddress(language) }));
    else if (u.question === "area") answers.push(draft("where_work"));
    // «Дайте номер», «номерои увора бген», «номер скрыт» — номер компании, а не «передал специалисту» (владелец 10.12.2026).
    // И сразу просим номер клиента, в WhatsApp тоже; номер уже в словах клиента или две просьбы позади — только наш номер.
    // Кандидату на вакансию номер НЕ просим никогда и номер компании не даём: ему — контакт для кандидатов RECRUITMENT_CONTACT (jobAnswer::job_contact).
    const jobTurn = u.role === "job" || (u.role === null && !u.aboutThisProperty && (s.role === "job" || (s.role === "unknown" && ctx.ad.topic === "job")));
    // Повторная просьба («Номер дайте» ещё раз, проверка ветки 22.12.2026: был вопрос о роли, «понял» или тишина) — номер ещё раз,
    // без новой просьбы номера клиента; всего не больше двух раз за разговор.
    const ourPhoneGiven = (s.spoken.our_phone ?? 0) + (s.spoken.our_phone_ask ?? 0);
    if (u.agencyPhoneQuestion && !jobTurn && ourPhoneGiven === 1) answers.push(draft("our_phone", { phone: ctx.officePhone }));
    else if (u.agencyPhoneQuestion && !jobTurn && ourPhoneGiven === 0) {
      // «WhatsApp можно?» в том же сообщении — номер клиента попросит ask_phone_whatsapp: здесь только наш номер.
      const askToo = !u.phone && !s.noCall && !u.whatsappContact && s.asked.phone < Math.min(ctx.maxPhoneAsks, 2);
      answers.push(draft(askToo ? "our_phone_ask" : "our_phone", { phone: ctx.officePhone }));
      if (askToo) { s.asked.phone += 1; s.flags.phoneAskTurn = s.flags.clientTurns ?? 0; }
    }
    // Ответы, которые знаем сами (владелец 22.11.2026: «на простые вопросы отвечает сам»): ипотеки и рассрочки нет; в Душанбе
    // объекты есть (не продавцу: «есть квартира в Душанбе» от продавца — о своём); после заявки делать ничего не нужно.
    if (u.installmentQuestion && !u.offTopic && u.role !== "seller" && s.role !== "seller") answers.push(draft("no_installment"));
    // «Есть что-нибудь за 400 000?» (живые случаи 24.12.2026): ответ из живого каталога, а не «есть варианты» и не просьба номера.
    // Объект рекламы с фактами отвечает сам («есть 3 комнатные?» → «у объекта №214 комнат: 3, другие подберёт специалист», ревью #425).
    const catalogTurn = u.catalogQuestion && u.role !== "seller" && s.role !== "seller" && !propertyFactsWanted(s, u, ctx.focus);
    if (catalogTurn) answers.push(catalogDraft());
    else if (u.stockQuestion && u.role !== "seller" && s.role !== "seller") answers.push(draft("stock_yes"));
    // «Вы строите дома?», «Шумо.дом.созен» — кто мы (живой случай 24.12.2026: был тот же вопрос «купить или продать?»).
    if (u.developerQuestion && !u.catalogQuestion) answers.push(draft("developer_answer"));
    // «Дам номер другого человека» — его номер, не свой (живой случай 24.12.2026: бот повторил просьбу номера клиента).
    if (u.otherPersonContact && !u.phone) answers.push(draft("other_person_ask"));
    if (u.nextStepQuestion && s.leadAccepted) answers.push(draft("next_step"));
    // «Вы бот?» модель часто метит и как «кто вы»: «Нет, это агентство…» прозвучало бы отрицанием бота (живой прогон 19.11).
    if (u.question === "identity" && !u.botQuestion) answers.push(draft("identity", { brand: ctx.brandName }));
    if (u.question === "hours" && ctx.workHours) answers.push(draft("work_hours", { from: ctx.workHours.from, to: ctx.workHours.to }));
    if (u.botQuestion) answers.push(draft("bot_identity"));
    // Продавец сам собственник: «агент обсуждает с собственником» ему не подходит (ревью 19.11, Р8).
    if (u.bargain) answers.push(draft(s.role === "seller" ? "bargain_seller" : "bargain"));
  };

  // ── заявка уже принята: вопросов о бюджете и районе нет, подборок нет, но клиент не остаётся в тишине ─────────────
  // (владелец 20.11.2026: «если после передачи агенту клиент опять что-то написал, бот не должен же молчать»; август
  // 2026: «вторым голосом» продавать нельзя — поэтому только короткий ответ по делу и заметка агенту).
  if (s.leadAccepted) {
    // Вопрос о работе и после заявки ведёт путь рекрутёра, а не тишина (живой прогон 19.11, перенесено).
    if (u.role === "job" && ctx.recruiterPath) { answers.length = 0; flow.length = 0; handoff = "recruiter"; return finish(); }
    // «Какой дархост, я же ничего ещё не сказал» (27.11.2026): ни «напомнил агенту», ни «заявка у агента» — приглашение написать,
    // чем помочь; агенту — тихая пометка в карточку (без сигнала руководству), чтобы он не звонил вслепую.
    if (u.deniesRequest && !u.phone && !u.hasDetails && !u.role) {
      actions.push({ type: "append_note", note: `Клиент пишет, что ни о чём не просил: «${u.quote}»`, phone: null });
      if (ctx.staffActive) yielded = true;
      else if (!said("greet_continue")) flow.push(draft("greet_continue"));
      return finish();
    }
    const extra = ctx.afterLeadReplies !== false;
    answerQuestions();
    // Продавцу комиссию называем сами один раз — только если продавцом он назвался сам (не по рекламе «для собственников»).
    if (s.role === "seller" && s.flags.sellerByWords && !commissionSaid() && answers.length === 0) {
      answers.push(draft("seller_commission", { percent: ctx.sellerCommissionPercent }));
    }
    // Карточка без живого агента: «передал агенту» — неправда; честно «записали», руководство узнаёт (Р4).
    const noAgent = !ctx.cardAgentActive;
    // Обещание связаться уже звучало и не выполнено (ни звонка, ни ответа сотрудника): второй раз не обещаем — «записали,
    // увидит сотрудник» и сигнал агенту с копией руководству (разбор суток 23.11.2026, C6: «Записали, с вами свяжутся
    // сегодня» → «Вы не раз это говорили»).
    // Сотрудник сам сейчас пишет в переписке — обещание уже выполняется, сигнал не нужен.
    const unkept = ctx.promiseUnkept === true && !ctx.staffActive;
    const reachOverdue = ctx.reachOverdue === true && !ctx.staffActive;
    const noPromise = noAgent || unkept || reachOverdue;
    // Мимо callStaff (он зовёт один раз за разговор): «клиент ждёт» сама держит один сигнал на эпизод ожидания.
    if (unkept && !u.ackOnly && !u.thanksOnly) actions.push({ type: "call_staff", reason: "promise_unkept" });
    // Задача «Дозвониться» просрочена: зовём, только когда клиент сам спросил про звонок (жалоба — своим путём выше).
    else if (reachOverdue && u.question === "status" && !u.ackOnly && !u.thanksOnly) actions.push({ type: "call_staff", reason: "promise_unkept" });
    // Клиент дописывает подряд: «передал агенту» звучит один раз на серию, дальше — молча в заметку.
    const burst = !!ctx.recentTurn && s.flags.lastAck;
    const noted = (key: PhraseKey, vars: PhraseVars = {}, oncePerDay = true): void => {
      if (burst && (ACK_KEYS.has(key) || noPromise)) return;
      if (noPromise) { if (extra || !said("no_agent_noted")) flow.push(draft("no_agent_noted")); return; }
      // Новое поведение: каждая новая деталь отмечается (варианты по кругу), прежнее — один раз в сутки.
      if (extra || !oncePerDay || !said(key)) flow.push(draft(key, vars));
    };
    const note = (text: string, more: { phone?: string | null; outOfArea?: true } = {}) =>
      actions.push({ type: "append_note", note: text, phone: more.phone ?? null, ...(more.outOfArea ? { outOfArea: true as const } : {}) });
    // Роль, названная ЭТИМ ходом («хочу продать»), идёт в заметку как новая цель, память роли разговора не трогает.
    const goalRole = u.role === "seller" ? "seller" as const : u.role === "buyer" ? "buyer" as const : null;
    const newGoal = !!goalRole && leadRole(s.role) !== goalRole;
    const noteState = goalRole ? { ...s, role: goalRole } : s;
    // Объект, номер и цену которого уже назвали, второй раз не называем, пока клиент снова не спросит цену словами (живая находка 33,
    // 25.11.2026: «Пагоҳ ба соатои 13:00 занг зананд» и «Ҳамин вариантро» после заявки получили ту же цену дважды).
    const lineSaid = !!ctx.focus && s.flags.propertyLineFor === ctx.focus.propertyId;
    // Поправка после заявки (05.12.2026): этим сообщением клиент назвал ДРУГОЙ объект («#377» в ответ на «Это объект №519»).
    // Бот не молчит: называет новый объект, агенту пометка; переход заявки к хозяину — lib/leadPropertyCorrection.ts.
    const newObject = !!ctx.focusFresh && !!ctx.focus && ctx.focus.propertyId !== s.propertyId && s.role !== "seller" && u.role !== "seller";
    if (newObject && ctx.focus && s.role === "buyer_property") s.propertyId = ctx.focus.propertyId;
    // Другой вопрос об объекте после заявки («инфраструктура рядом?», «документы готовы?») строку с ценой не зовёт (класс 1, 09.12.2026).
    const askedProperty = !!ctx.focus && (newObject || u.attachments.ownPost || (u.aboutThisProperty && !u.adOpener && operatorPropertyLineAsked(u, false)) ||
      u.question === "property_price" || u.priceAsked === true || (u.adOpener && ctx.ad.topic === "property")) && (!lineSaid || u.priceAsked === true);
    // «Конкретней», «сколько комнат?» — факты карточки (живая находка 34); кнопка рекламы «поподробнее» — только после строки объекта.
    const factsStep = propertyFactsStep(s, u, ctx.focus, language, lineSaid);
    // Что-то по делу, что не легло ни в одну полку ниже: «адрес офиса?», «а документы нужны?», «звоните завтра днём».
    // Одно слово без вопроса («Ершп», «Мр») — не дело для агента: ни «передал», ни заметки (прод 20.11, 8598aef1).
    const substantive = u.hasText && !u.ackOnly && !u.thanksOnly && !u.greetingOnly && !u.adOpener && u.quote.trim().length >= 4 &&
      (u.question !== "none" || u.quote.trim().split(/\s+/u).length >= 2);
    // Ответ об объекте — ответ на вопрос (первым), а пожелание звонка, номер, детали в том же сообщении идут своей полкой ниже:
    // раньше строка объекта стояла первой полкой и глотала время звонка (живая находка 33).
    if (factsStep && ctx.focus) {
      answers.push(factsStep);
      note(`Спрашивает подробности объекта №${ctx.focus.shortId}${u.quote ? `: «${u.quote}»` : ""}`);
    } else if (u.placeQuestion && ctx.focus && !ctx.focus.sold && ctx.focus.place && !/р[уӯ]дак/iu.test(ctx.focus.place) &&
      s.role !== "seller" && u.role !== "seller" && !/офис|office/iu.test(u.quote)) {
      // «Сурога?», «где находится?» после заявки — место с сайта (район и город), а не «передал вопрос» (живая находка 34).
      answers.push(draft("property_place", { id: ctx.focus.shortId, place: ctx.focus.place }));
      note(`Спрашивает, где объект №${ctx.focus.shortId}${u.quote ? `: «${u.quote}»` : ""}`);
    } else if (askedProperty && ctx.focus) {
      const f = ctx.focus;
      answers.push(f.sold ? draft("property_sold", { id: f.shortId }) : f.priceText ? draft("property_price", { id: f.shortId, price: f.priceText[language] })
        : draft("property_no_price", { id: f.shortId }));
      note(`Спрашивает объект №${f.shortId}${u.quote ? `: «${u.quote}»` : ""}`);
    }
    // Цены района — тоже полный ответ: «передал агенту» следом лишнее, вопрос агент увидит пометкой ниже (26.12.2026).
    const answeredProperty = answers.some(item => item.key.startsWith("property_") || item.key.startsWith("catalog_prices"));
    if (newOutOfArea) {
      // Заявка уже ушла, а объект оказался не в Душанбе: пометка с признаком (этап 1.5 — решение директора), клиенту без отказа.
      note(operatorLeadNote(s, u, ctx), { outOfArea: true });
      if (noAgent) noted("out_of_area_accepted"); else flow.push(draft("out_of_area_accepted"));
    } else if (newTextOnly) {
      note(textOnlyNote(ctx));
      noted("text_only_noted", { where: operatorWhereVar(ctx.channel) }, false);
    } else if (newWhatsapp && !u.phone) {
      note(`${WHATSAPP_CALL_NOTE}${u.quote ? `. Слова клиента: «${u.quote}»` : ""}`);
      noted("note_added");
    } else if (newCallback) {
      note(`Когда звонить: «${s.callback.when}»${u.callback.time && u.quote ? `. Слова клиента: «${u.quote}»` : ""}`);
      // Время, разобранное кодом из слов клиента, повторяем как ЕГО пожелание (не наш срок); иначе — без времени, оно в заметке.
      // Вслух — только при уверенном совпадении (сообщение по сути целиком — пожелание времени, ревью #425).
      const wish = u.callback.time?.confident ? operatorCallbackTimeText(u.callback.time, language) : null;
      if (wish) noted("callback_time_noted", { wish }, false); else noted("callback_noted", {}, false);
    } else if (u.callback.noCall) {
      s.noCall = true;
      note("Просит не звонить");
      if (!said("no_call_ack")) flow.push(draft("no_call_ack"));
    } else if (u.phone && operatorThirdPartyPhone(s, u)) {
      // Номер ДРУГОГО человека после заявки — своя карточка знакомому, карточка клиента не меняется (ревью #653, п.2).
      actions.push(referLead(s, u));
      flow.push(draft("third_party_received"));
    } else if (u.phone) {
      note("Клиент написал номер для звонка", { phone: u.phone });
      noted("note_added");
    } else if (answeredProperty) {
      // Ответили об объекте — второй фразы «передал агенту» не нужно (заметка уже ушла).
    } else if (u.hasDetails || u.outsidePlace || u.bargain || newGoal) {
      note(operatorLeadNote(noteState, u, ctx));
      if (!u.bargain) noted("note_added");
    } else if (u.offTopic) {
      if (!said("off_topic")) flow.push(draft("off_topic"));
    } else if (extra && u.question === "status") {
      // «Когда позвонят?»: напоминание агенту — заметкой в карточку (агент получает пуш о сообщении клиента штатно).
      note(`Клиент спрашивает, когда с ним свяжутся${u.quote ? `: «${u.quote}»` : ""}`);
      noted("lead_status");
    } else if (extra && goalRole && !newGoal) {
      // Клиент повторил то, что уже в заявке («хочу продать»): напоминаем, что заявка у агента, один раз в сутки.
      if (!said("lead_reminder") && !said("no_agent_noted")) flow.push(noPromise ? draft("no_agent_noted") : draft("lead_reminder"));
    } else if (unknownRefAfterLead && answers.length === 0) {
      // Объект не узнан, а вопрос «номер или ссылку» уже звучал дважды: агенту пометка, клиенту — обычное «передал агенту».
      unknownRefNoted = true;
      note(`Клиент указал на объект, который бот не узнал${u.quote ? `: «${u.quote}»` : ""}. Уточните объект`);
      noted("note_added");
    } else if (extra && answers.length === 0 && substantive) {
      // Вопрос по делу — «передал ваш вопрос»; сообщение без вопроса — «передал агенту». Оба — заметкой в карточку.
      const asked = u.question !== "none" || /[?]/u.test(u.quote);
      note(`${asked ? "Вопрос клиента" : "Клиент пишет"}: «${u.quote}»`);
      noted(asked ? "question_noted" : "note_added");
    } else if (extra && u.greetingOnly && answers.length === 0) {
      if (!said("lead_reminder") && !said("no_agent_noted")) {
        flow.push(draft(u.greeting === "assalom" ? "greet_assalom" : "greet"));
        flow.push(noPromise ? draft("no_agent_noted") : draft("lead_reminder"));
      }
    } else if (u.thanksOnly && !said("welcome")) flow.push(draft("welcome"));
    // Ветка выше (номер, время звонка, «не звоните», детали) взяла ход, а в том же сообщении — ссылка на объект, которого
    // бот не узнал: агент узнаёт и о ней (повторное ревью 05.12.2026), иначе ссылка терялась за номером.
    if (unknownRefAfterLead && !unknownRefNoted) {
      note(`Клиент указал ещё на объект, который бот не узнал${u.quote ? `: «${u.quote}»` : ""}. Уточните объект`);
    }
    // Бот ответил сам (условия, ипотека, «что делать?»): вопрос всё равно уходит агенту заметкой, без второй фразы «передал».
    if (answers.length && substantive && !actions.some(action => action.type === "append_note")) note(`Вопрос клиента: «${u.quote}»`);
    if (noAgent && actions.some(action => action.type === "append_note")) actions.push({ type: "follow_up" });
    // «Записали, увидит сотрудник» без пометки (приветствие, напоминание): обещание «увидит» правдиво, только если сигнал ушёл.
    else if (noAgent && flow.some(item => item.key === "no_agent_noted")) actions.push({ type: "follow_up" });
    // Инвариант (ревью #333): карточка без живого агента, бот молчит не на «ок» — руководство узнаёт.
    else if (noAgent && !answers.length && !flow.length && !u.ackOnly && !u.thanksOnly) actions.push({ type: "follow_up" });
    // Сотрудник сам ведёт переписку прямо сейчас: бот молчит, заметки агенту остаются (агенту — штатный пуш о сообщении).
    if (ctx.staffActive) {
      answers.length = 0; flow.length = 0; yielded = true;
      // Карточка без живого агента: о сообщении клиента узнаёт руководство (дверь «клиент ждёт»).
      if (noAgent && !actions.some(action => action.type === "follow_up")) actions.push({ type: "follow_up" });
    }
    return finish();
  }

  // ── вне Душанбе, рубильник «отказ» ВКЛ (28.11.2026, жалоба директора: Messenger «у нас дом в Худжанде») ───────────────
  // Умолчание (ВЫКЛ) — решение владельца 19.11: не отказываем, заявка с пометкой (ниже, `out_of_area_accepted`). ВКЛ — один раз
  // существующая фраза `where_work`, номер не просим, заявку не заводим; повтор — тишина без сигнала людям. Номер в словах
  // клиента — заявка всегда (владелец 20.11.2026), вакансия — путь рекрутёра: оба мимо этой ветки. Покупатель НАШЕГО объекта
  // (реклама, ссылка — объект в Душанбе) тоже мимо: «я из Худжанда» у него о себе, а не об объекте (самоправка 28.11).
  if (ctx.outOfAreaRefusal && s.outOfArea && !u.phone && u.role !== "job" && s.role !== "job" && u.role !== "rent" &&
    s.role !== "buyer_property") {
    answers.length = 0; flow.length = 0;
    if (!said("where_work")) answers.push(draft("where_work"));
    return finish();
  }

  // ── не по теме: одна фраза, второй раз молчим (случай 24) ─────────────────
  // Номер в рекламе или рассылке (offTopicSure) — не заявка: роль не названа, речь не о жилье (проверка 22.12.2026).
  if (u.offTopic && !u.role && (!u.phone || u.offTopicSure)) {
    if (!said("off_topic")) answers.push(draft("off_topic"));
    return finish();
  }
  // ── аренда: отказ сразу (случай 17) ────────────────────────────────────────
  if (u.role === "rent" || (s.role === "rent" && u.role === null && !u.aboutThisProperty && !u.attachments.ownPost)) {
    s.role = "rent";
    if (!said("rent_refusal")) answers.push(draft("rent_refusal"));
    else if (u.thanksOnly && !said("welcome")) answers.push(draft("welcome"));
    return finish();
  }
  // ── вакансия: ровно по спрошенной должности (случаи 12, 13) ────────────────
  if (u.role === "job" || (u.role === null && !u.aboutThisProperty && (s.role === "job" || (s.role === "unknown" && ctx.ad.topic === "job")))) {
    s.role = "job";
    // Вакансии ведёт прежний путь рекрутёра (анкета кандидата, Ноза): оператор ход отдаёт и сам не отвечает (ревью 19.11,
    // Р6). Свои фразы о вакансиях — только запасной ответ, когда приём вакансий выключен в Настройках.
    if (ctx.recruiterPath) { answers.length = 0; flow.length = 0; handoff = "recruiter"; return finish(); }
    jobAnswer(s, u, ctx, language, answers, said);
    return finish();
  }

  // ── роль: явная новая роль меняет прежнюю, иначе прежняя остаётся ─────────
  const propertyRef = u.attachments.ownPost || (u.aboutThisProperty && !u.adOpener);
  let candidate: OperatorRole | null = null;
  if (u.role === "seller") candidate = "seller";
  else if (u.role === "buyer") candidate = propertyRef ? "buyer_property" : "buyer";
  // Модель и слабая находка кода назвали разные стороны (слепое ревью #345): роль не угадываем — вопрос «купить или продать?».
  else if (u.roleConflict && s.role === "unknown") candidate = null;
  else if (propertyRef) candidate = "buyer_property";
  // Объект назван этим сообщением («#377», ссылка), а роль ещё не ясна: это интерес к объекту (05.12.2026).
  else if (s.role === "unknown" && ctx.focusFresh && ctx.focus && !u.greetingOnly && !u.roleConflict) candidate = "buyer_property";
  // РОЛЬ — ПО СЛОВАМ КЛИЕНТА (владелец 20.11.2026: «чтобы покупатели не путались с продавцами»). Тема рекламы роль не
  // даёт: на рекламе «для собственников» пишут и покупатели (прод 20.11: «Салом» → заявка продавца; таджикская кнопка →
  // заявка покупателя). Без слов о роли — приветствие и вопрос «купить или продать?». Исключение одно: реклама КОНКРЕТНОГО
  // объекта, который сервер знает (фокус), и не голое приветствие — это интерес к объекту (SPEC, таблица ролей).
  else if (s.role === "unknown" && ctx.ad.topic === "property" && ctx.focus && !u.greetingOnly && !u.roleConflict) candidate = "buyer_property";
  // «Дома в Душанбе есть?» — ищет жильё: покупатель (ответ «есть» и вопрос, что нужно; прод 23.11.2026, 2cc65bc3).
  else if (s.role === "unknown" && (u.stockQuestion || u.catalogQuestion) && !u.roleConflict) candidate = "buyer";
  // «Хочу купить» у покупателя объекта — тот же покупатель объекта, а не общий поиск.
  if (candidate === "buyer" && s.role === "buyer_property") candidate = null;
  if (candidate && candidate !== s.role) {
    // Роль сменилась словами клиента («сначала покупал, теперь продаю»): агенту в заметке «роль изменилась» (21.11.2026).
    const from = leadRole(s.role), to = leadRole(candidate);
    if (from && to && from !== to) s.flags.roleChangedFrom = from;
    switchRole(s, candidate);
  }
  for (const field of OPERATOR_DETAIL_FIELDS) { const value = statedDetail(field, u.details[field]); if (value) s.details[field] = value; }
  // Названное в вопросе к каталогу («есть за 400 000?», «барои 400 000», «2-комнатная в Сино?») — тоже детали: второй раз не
  // спрашиваем (ревью #653, п.3: бот назвал вариант и тут же просил «район, сколько комнат и бюджет»).
  if (u.catalogQuery && u.role !== "seller" && s.role !== "seller") {
    for (const [field, value] of Object.entries(catalogQueryDetails(u.catalogQuery)) as Array<[OperatorDetailField, string]>) {
      if (!s.details[field]) s.details[field] = value;
    }
  }
  if (s.role === "buyer_property") {
    // Объект, названный ЭТИМ сообщением, сменяет прежний (реклама, память): клиент показал на другой (05.12.2026).
    if ((propertyRef || ctx.focusFresh) && ctx.focus) s.propertyId = ctx.focus.propertyId;
    s.propertyId ??= ctx.focus?.propertyId ?? ctx.ad.propertyId ?? null;
  }
  const facts = s.role === "buyer_property" && ctx.focus && ctx.focus.propertyId === s.propertyId ? ctx.focus : null;
  // Строка объекта с ценой — только когда клиент её звал (класс 1 аудита личек 09.12.2026), а не на первое же сообщение.
  const propertyLineComing = !!facts && (u.question === "property_price" || u.priceAsked === true ||
    (s.flags.propertyLineFor !== facts.propertyId && operatorPropertyLineAsked(u, !!ctx.focusFresh)));
  answerQuestions();
  const factsStep = facts ? propertyFactsStep(s, u, facts, language, !propertyLineComing) : null;

  // ── «не звоните, я просто смотрю» (случай 25): номер больше не просим ─────
  // Номер уже известен (WhatsApp) и человек сказал о деле («Хочу продать квартиру, 2 комнаты» + «Не звоните мне»): это
  // обычный ход с заявкой — агент НАПИШЕТ (lead_text_only ниже), звонка не обещаем и номер не просим (ревью 24.12.2026).
  if (u.callback.noCall && !u.phone && ctx.phoneKnown && (s.role === "buyer" || s.role === "seller")) s.noCall = true;
  else if (u.callback.noCall && !u.phone) {
    s.noCall = true;
    if (!said("no_call_ack")) flow.push(draft("no_call_ack"));
    // Повторное «не звоните» без номера: ответа нет — человек узнаёт (ревью #333, третий круг).
    else if (!answers.length) signal("no_phone");
    return finish();
  }
  // «Нет, просто узнать», «Да нет, пока не надо» после предложения звонка (слепое ревью #345): номер не просим, коротко «пишите,
  // когда удобно» один раз. Это не вечное «не звоните»: следующий вопрос по делу — снова интерес.
  // Короткий отказ без предложения звонка («Не. Рахмат», «нет спасибо», «не, раҳмат» в ответ на «купить или продать?») — тоже
  // отказ: вопрос о роли второй раз не задаём (разбор суток 23.11.2026, C1). Дальше на тот же отказ — тишина.
  // Только как ответ на наш вопрос (о роли или номере): первое «нет» в разговоре — не отказ от чего-то.
  const plainRefusal = u.refusalOnly === true && !u.role && !u.attachments.ownPost && (s.asked.role > 0 || s.asked.phone > 0);
  if ((said("offer_call") || plainRefusal) && u.declines && !u.phone && u.question === "none" && !u.placeQuestion && !u.showing && !u.hasDetails &&
    s.role !== "buyer" && s.role !== "seller") {
    if (!said("no_call_ack")) flow.push(draft("no_call_ack"));
    return finish();
  }

  /** Один мягкий необязательный вопрос о деталях — в ответе с заявкой, только про недостающее (владелец 20.11.2026). */
  const detailsWithLead = (): Draft | null => {
    if (s.asked.details > 0 || (s.role !== "buyer" && s.role !== "seller")) return null;
    const fields = s.role === "seller" ? OPERATOR_SELLER_FIELDS : OPERATOR_BUYER_FIELDS;
    const missing = fields.filter(field => !s.details[field]);
    if (missing.length === 0) return null;
    s.asked.details = 1;
    // Срок звонка в тексте клиенту не называем никогда (владелец 22.11.2026): `ctx.callbackWhen` — только для заметки/задачи.
    return missing.length === fields.length ? draft(s.role === "seller" ? "lead_and_details_seller" : "lead_and_details_buyer")
      : draft("lead_and_details_missing", { missing });
  };
  const leadMessage = (): Draft => {
    // Номер знакомого: звонить будут ему, детали клиента и «вам позвонит» здесь неправда (24.12.2026).
    if (operatorThirdPartyPhone(s, u)) return draft("third_party_received");
    if (s.outOfArea) return draft("out_of_area_accepted");
    // «Пишите» или «не звоните» (Р3): заявка без обещания звонка — агент напишет.
    if (s.callback.textOnly || s.noCall) return draft("lead_text_only", { where: operatorWhereVar(ctx.channel) });
    if (s.callback.when) {
      // Время из слов ЭТОГО хода, разобранное кодом, — повторяем как пожелание клиента; своего срока нет (живая находка 33).
      const wish = u.callback.time?.confident ? operatorCallbackTimeText(u.callback.time, language) : null;
      return wish ? draft("lead_callback_time", { wish }) : draft("lead_callback");
    }
    const details = detailsWithLead();
    if (details) return details;
    // Клиент сам написал номер (в WhatsApp тоже — может быть другой): «номер получил», а не «на этот номер WhatsApp».
    if (u.phone) return draft("phone_received");
    return draft("lead_known_phone");
  };
  // Номер известен только по каналу (WhatsApp) или из слов ЭТОГО хода: номер прошлых ходов нигде не сохранён (Р2).
  const phoneKnown = () => ctx.phoneKnown || !!u.phone;
  /**
   * ИНТЕРЕС (владелец 21.11.2026: «почему то слишком быстро он номер берет»). Номер просим (или заводим заявку по номеру
   * WhatsApp), только когда клиент сам назвал роль, хочет показ, торгуется, просит человека, согласился на предложенный
   * звонок, назвал время или детали. Вопрос об объекте, цене, месте — ответ и ОДИН раз предложение звонка, без просьбы
   * номера в том же сообщении. Номер в словах клиента — заявка всегда.
   */
  // Детали внутри ПЕРВОГО вопроса («хонаҳои бо таъмир ипотека медиҳад ё на?») — это ещё вопрос, а не интерес к звонку: сначала
  // ответ и предложение звонка (часовая сверка 21.11.2026, da83282b). Детали без вопроса или после предложения — интерес.
  const questionTurn = u.question !== "none" || !!u.placeQuestion || !!u.agentTopic || !!u.catalogQuestion;
  const detailsInterest = u.hasDetails && !(questionTurn && !said("offer_call"));
  // Тот же класс, что у знаков: «ок» / «да» — согласие, только когда последней фразой бота было предложение звонка или просьба номера.
  const agreedToCall = said("offer_call") && lastOffer && u.declines !== true && (u.agrees === true || u.ackOnly);
  /**
   * Второй вопрос по делу после предложения звонка — тоже интерес (слепое ревью #345: на рекламе объекта клиент спрашивал цену,
   * место, этаж, документы, ремонт, а бот отвечал «скажет агент», номер не просил, заявку не заводил). В WhatsApp — заявка.
   */
  // «Конкретней» после предложения звонка, а факты карточки бот назвал сам, — ещё не «звоните» (живая находка 34: заявка из одного
  // слова «конкретней»); нечего назвать — прежнее правило (вопрос агенту — интерес).
  const askedAgain = said("offer_call") && u.declines !== true &&
    !(factsStep && u.propertyFacts === "all" && !u.priceAsked && !u.placeQuestion) &&
    (QUESTION_FOR_AGENT.has(u.question) || u.question === "fee" || !!u.placeQuestion || u.aboutThisProperty || (!!u.propertyFacts && !!facts));
  // Роль названа словами — интерес; покупатель только по вопросу этого хода («Квартира продаётся?») — ещё нет: ответ и
  // предложение звонка, номер (в WhatsApp — заявка) — при следующем шаге клиента (слепое ревью #345).
  // «Интересует эта квартира», «хочу купить эту» на объекте — роль словами этого хода, тоже интерес.
  const roleInterest = ((s.role === "buyer" || s.role === "seller") && !(u.roleByQuestion && leadRole(prev.role) !== leadRole(s.role))) ||
    ((u.role === "buyer" || u.role === "seller") && !u.roleByQuestion);
  const strongInterest = !!u.phone || !!u.phoneProblem || roleInterest || u.showing === true || agreedToCall || u.bargain ||
    askedAgain || u.question === "staff" || u.botQuestion || detailsInterest || !!u.callback.when || u.callback.textOnly || !!u.whatsappContact;
  /**
   * За ответом «скажет агент» пойдёт номер или заявка: иначе это обещание без пути (клиент просил не звонить, номер не дали,
   * или интереса нет, а предложение звонка уже звучало — тогда «скажет агент» не обещаем).
   */
  const contactPathOpen = () => (strongInterest || !said("offer_call")) &&
    (phoneKnown() || (!s.noCall && (s.asked.phone < Math.min(ctx.maxPhoneAsks, 2) || !said("office_phone"))));
  /** Не больше двух просьб номера за разговор и не в соседних ходах: следующая — через два содержательных хода клиента. */
  const phoneAsksMax = Math.min(ctx.maxPhoneAsks, 2);
  const phoneAskCooled = () => s.asked.phone === 0 || (s.flags.clientTurns ?? 0) - (s.flags.phoneAskTurn ?? 0) >= 2;
  /** Отложенное «об этом расскажет агент» (вопрос об ипотеке до роли) — сейчас, когда есть путь к агенту. */
  const pendingTopic = () => {
    if (!s.flags.agentTopicPending) return;
    s.flags.agentTopicPending = false;
    if (!answers.length && !said("topic_by_agent")) answers.push(draft("topic_by_agent"));
  };
  const contact = () => {
    /**
     * НОМЕР С НЕВЕРНЫМ ЧИСЛОМ ЦИФР (24.12.2026, «+992» и восемь цифр): не «номер получил», а одна вежливая просьба
     * проверить номер — дважды за разговор, дальше человек (сигнал «нет номера» и сторож номера phoneLeadWatchdog).
     * WhatsApp: номер известен по каналу, заявка заводится по нему — переспрос не нужен.
     */
    if (!u.phone && u.phoneProblem && !ctx.phoneKnown) {
      const asked = (s.spoken.phone_check_short ?? 0) + (s.spoken.phone_check_other ?? 0);
      if (asked < 2) {
        flow.push(draft(u.phoneProblem.kind === "short" ? "phone_check_short" : "phone_check_other"));
        s.step = "contact";
      } else if (!flow.length && !answers.length) signal("no_phone");
      return;
    }
    if (u.phone || (phoneKnown() && strongInterest)) {
      acceptLeadSilently(s, u, ctx, actions);
      flow.push(leadMessage());
      return;
    }
    // «Не звоните» без номера: бот номер больше не просит, а человек узнаёт один раз (инвариант ревью #333: клиент не
    // остаётся и без ответа, и без человека).
    if (s.noCall) { if (!flow.length && !answers.length) signal("no_phone"); return; }
    if (!strongInterest) {
      if (!said("offer_call")) { pendingTopic(); flow.push(draft("offer_call")); }
      else if (!flow.length && !answers.length) signal("no_phone");
      return;
    }
    if (s.asked.phone < phoneAsksMax || said("ask_phone") || said("ask_phone_seller")) {
      // «Хорошо / ладно / хоп» сразу на просьбу номера, а номера нет — согласие: одна короткая просьба «куда позвонить» (это
      // продолжение того же шага, не новая просьба; слепое ревью #345). Дальше — по правилу пауз.
      const justAsked = s.asked.phone > 0 && s.step === "contact" && (s.flags.clientTurns ?? 0) - (s.flags.phoneAskTurn ?? 0) <= 1;
      if (justAsked && (u.agrees || u.ackOnly) && !u.declines && !said("phone_where")) { flow.push(draft("phone_where")); return; }
    }
    // «WhatsApp можно?», «я в Москве» — ответ на вопрос клиента, а не навязанная просьба: пауза между просьбами номера не держит.
    if (u.whatsappContact && s.asked.phone < phoneAsksMax) {
      flow.push(draft("ask_phone_whatsapp")); s.asked.phone += 1; s.flags.phoneAskTurn = s.flags.clientTurns ?? 0; s.step = "contact";
      return;
    }
    if (s.asked.phone < phoneAsksMax) {
      if (!phoneAskCooled()) {
        // Пауза между просьбами номера: на слова по делу — короткое «понял» (детали уйдут в заявку), без той же просьбы.
        if (!flow.length && !answers.length) { if (u.hasText && !u.ackOnly && !u.thanksOnly) flow.push(draft("got_it")); else signal("no_phone"); }
        return;
      }
      pendingTopic();
      flow.push(draft(s.role === "seller" ? "ask_phone_seller" : "ask_phone")); s.asked.phone += 1; s.flags.phoneAskTurn = s.flags.clientTurns ?? 0; s.step = "contact";
      return;
    }
    // Номер не дали после всех просьб: один раз номер офиса, дальше тишина. Людей до заявки не зовём (решение владельца
    // 13.11.2026: «никаких уведомлений не надо никому высылать, пока он не станет лидом»).
    if (!said("office_phone")) flow.push(draft("office_phone", { phone: ctx.officePhone }));
    else signal("no_phone");
    s.step = "handoff";
  };
  /** Приветствие в ответ на приветствие (SPEC «Тон») — и там, где ответ ведёт к номеру или заявке (прод 21.11: «Салом алейкум…» → голое «нависед»). */
  const greetBack = () => {
    if (!u.greeting || said("greet") || said("greet_assalom") || ctx.staffThread) return;
    if (!answers.length && !flow.length) return;
    flow.push(draft(u.greeting === "assalom" ? "greet_assalom" : "greet"));
  };
  if (s.role === "unknown" || s.role === "rent" || s.role === "job") {
    // Спор модели и кода о роли без номера: сначала «купить или продать?», а не заявка без цели (третий круг ревью #345).
    // Роль не названа: сразу к контакту — только по номеру в словах клиента (номер — заявка всегда). «Позовите человека»,
    // «вы бот?», торг без роли — ответ и вопрос «купить или продать?» (владелец 22.11.2026: заявку без цели агенту не шлём;
    // прод 24.11: в WhatsApp такой ход сразу заводил заявку «цель не названа»).
    if (u.phone || (u.phoneProblem && !ctx.phoneKnown)) { contact(); greetBack(); return finish(); }
    if (s.asked.role >= 2) {
      // Два непонятных ответа на вопрос о роли: молчим и один раз зовём человека (20.11.2026; кому — лесенка двери
      // «клиент ждёт»: агент, руководство поштучно не беспокоим). Через сутки тишины — заново (state.ts).
      s.step = "handoff";
      signal("unclear");
      return finish();
    }
    // Приветствие в ответ на приветствие (SPEC «Тон») — всегда первым, даже рядом с ответом на вопрос (перенесено из 19.11).
    if (u.greeting && !said("greet") && !said("greet_assalom") && !ctx.staffThread) {
      flow.push(draft(u.greeting === "assalom" ? "greet_assalom" : "greet"));
    }
    // Вопрос «купить или продать?» уже звучал, а клиент только поздоровался (прод 23.11.2026: «Ассалому алайкум» после вопроса
    // получил тот же вопрос второй раз): приветствие — не ответ «не понял». Отвечаем на приветствие и приглашаем продолжить,
    // тем же вопросом не давим и попытку не тратим (вторая — только после содержательного, но неясного ответа). Приглашение
    // звучит раз в сутки (state.ts); ещё одно приветствие в тот же день — обычный путь: вопрос другими словами (слепое ревью:
    // иначе повторные приветствия глушили бота навсегда).
    if (u.greetingOnly && s.asked.role > 0 && !u.agentTopic && !said("greet_continue")) {
      flow.push(draft("greet_continue"));
      return finish();
    }
    // Ипотека, рассрочка, документы без названной роли: сначала честный ответ, потом вопрос о роли (21.11.2026).
    // Ипотека, документы без роли: «расскажет агент» — пока не обещание без пути к агенту; сначала вопрос о роли, фраза про
    // агента — вместе с предложением звонка или просьбой номера (ревью #358).
    if (u.agentTopic) s.flags.agentTopicPending = true;
    // Клиент просил сначала ответ или советует другого человека: ответ — весь ход, вопрос о роли подождёт (24.12.2026).
    if (holdContact && answers.length) return finish();
    // Первое слово бота в переписке на номере или странице ОТДЕЛЬНОГО бренда («Арван», 27.11.2026): клиент должен понять, куда
    // написал, — вопрос «купить или продать?» от имени бренда. Основной бренд — прежний вопрос.
    const firstWord = s.asked.role === 0 && Object.values(s.spoken).every(count => !count);
    flow.push(firstWord && ctx.ownBrand ? draft("ask_role_brand", { brand: ctx.brandName }) : draft("ask_role")); s.asked.role += 1; s.step = "role";
    return finish();
  }

  // Районы наличия названы (25.12.2026): следом ОДИН вопрос по делу — сумма, а названа — комнаты, без просьбы номера в том же
  // ходе. Второй раз не спрашиваем; номер, показ, время звонка в тех же словах — обычный путь контакта.
  // Цены района (26.12.2026) — так же, но сначала комнаты: от них цена зависит больше всего.
  const cityAnswer = ctx.catalog?.status === "districts" || ctx.catalog?.status === "prices" ? ctx.catalog.status : null;
  if (cityAnswer && u.catalogQuestion && !u.phone && !u.phoneProblem && !holdContact && !u.showing && !u.callback.when &&
    u.question !== "staff" && !(cityAnswer === "districts" ? said("catalog_districts") : said("catalog_prices") || said("catalog_prices_from"))) {
    const need = (cityAnswer === "prices" ? ["rooms", "budget"] as const : ["budget", "rooms"] as const).find(field => !s.details[field]);
    if (need) {
      flow.push(draft("role_details_missing", { missing: [need] })); s.asked.details = Math.max(s.asked.details, 1);
      greetBack();
      return finish();
    }
  }

  if (s.role === "buyer_property") {
    const placeAsked = !!u.placeQuestion;
    // «Конкретней», «подробнее», «сколько комнат?» по известному объекту — факты карточки; «скажет агент» только когда их нет
    // (живая находка 34, 25.11.2026). Строки объекта ещё не было — факты вместе с номером и ценой одной фразой.
    if (factsStep) answers.push(factsStep);
    if (facts && !factsStep && (propertyLineComing || placeAsked)) {
      const id = facts.shortId;
      // «Где объект?» — район и город с сайта (и цена, если есть); места в карточке нет — честно «расскажет агент».
      // Место — ровно район и город с сайта (siteSync: location = район, город); «Рудаки» вслух не называем (SPEC «Тон»).
      const place = facts.place && !/р[уӯ]дак/iu.test(facts.place) ? facts.place : null;
      // Цена к месту — только если цену спросили этими же словами (аудит личек 09.12.2026: «Адресои хами хона куҷо?» получал
      // «…нархаш 126 000 сомонӣ»).
      if (placeAsked && !facts.sold && place) {
        flow.push(facts.priceText && u.priceAsked === true ? draft("property_place_price", { id, place, price: facts.priceText[language] })
          : draft("property_place", { id, place }));
      } else {
        if (placeAsked && !facts.sold) answers.push(draft("place_by_agent"));
        // Ипотека, кредит, документы по ИЗВЕСТНОМУ объекту — тоже честный ответ, а не только цена (ревью #358).
        else if (u.agentTopic) answers.push(draft("topic_by_agent"));
        if (propertyLineComing || facts.sold) {
          flow.push(facts.sold ? draft("property_sold", { id }) : facts.priceText ? draft("property_price", { id, price: facts.priceText[language] })
            : draft("property_no_price", { id }));
        }
      }
    } else if (!facts) {
      if (u.question === "property_price" || u.aboutThisProperty || u.question === "fee") s.flags.adPriceAsked = true;
      // Объект не определён: на вопрос — честный ответ, а не голая просьба номера (владелец 21.11.2026, прод fc9996a9).
      if (!answers.length && contactPathOpen()) {
        if (placeAsked) answers.push(draft("place_by_agent"));
        else if ((QUESTION_FOR_AGENT.has(u.question) || (u.aboutThisProperty && u.question !== "none")) && askedForReal(u)) {
          answers.push(draft(u.agentTopic ? "topic_by_agent" : "details_by_agent"));
        }
      }
    }
    // Объект известен, его строка уже звучала, а клиент спрашивает другое («документы готовы?»): не голая просьба номера.
    // «Конкретней» / «сколько комнат?», а в карточке этого нет — честное «скажет агент» (живая находка 34).
    if (facts && !answers.length && !flow.length && (QUESTION_FOR_AGENT.has(u.question) || propertyFactsWanted(s, u, facts)) &&
      u.question !== "property_price" && askedForReal(u) && contactPathOpen()) {
      answers.push(draft(u.agentTopic ? "topic_by_agent" : "details_by_agent"));
    }
    if (!holdContact) contact();
    greetBack();
    const decision = finish();
    // Строку объекта вытеснил ответ на вопрос клиента (не больше двух шагов): объект ещё не назван.
    if (!decision.steps.some(step => step.key.startsWith("property_"))) decision.state.flags.propertyLineFor = memoryVoided ? null : prev.flags.propertyLineFor;
    return decision;
  }

  // Покупатель (общий запрос) и продавец: сразу шаг «контакт» — заявка (номер есть) или просьба номера. Детали до заявки
  // не собираем: мягкий вопрос о них — в ответе с заявкой (владелец 20.11.2026). Продавцу, который назвался сам, — условия.
  if (s.role === "seller" && s.flags.sellerByWords && !commissionSaid() && answers.length === 0 && !s.noCall) {
    flow.push(draft("seller_intro", { percent: ctx.sellerCommissionPercent }));
  }
  // Вопрос по делу, на который у бота нет фактов: честно «скажет агент», потом номер или заявка (не голая просьба номера).
  if (!answers.length && !flow.length && QUESTION_FOR_AGENT.has(u.question) && askedForReal(u) && contactPathOpen()) {
    answers.push(draft(u.agentTopic ? "topic_by_agent" : u.placeQuestion ? "place_by_agent" : "details_by_agent"));
  }
  // Явная роль, номера нет (решение 21.11.2026 к SPEC п. 8, владелец: «слишком быстро он номер берет»): первым ответом — тёплое
  // слово и ОДИН короткий вопрос по делу (покупателю — район, комнаты, бюджет; продавцу — что и где), номер — следующим ходом.
  // В WhatsApp номер известен: заявка сразу (contact), вслух номер не просим.
  // Клиент уже пишет номер (пусть с ошибкой): сначала номер, вопрос по делу — потом.
  const firstQuestion = u.phoneProblem && !ctx.phoneKnown || holdContact ? null : roleFirstQuestion(s, u, ctx.phoneKnown);
  if (firstQuestion) { flow.push(firstQuestion); greetBack(); return finish(); }
  if (!holdContact) contact();
  greetBack();
  return finish();
}

/** Клиент просит факты объекта: «конкретней» (кнопку «поподробнее» — только после строки объекта) или названную характеристику. */
function propertyFactsWanted(s: OperatorState, u: Understanding, focus: OperatorContext["focus"]): boolean {
  // Продавец говорит о своём жилье: факты нашего объекта ему не ответ.
  if (!focus || focus.sold || !u.propertyFacts || s.role === "seller" || u.role === "seller") return false;
  return u.propertyFacts !== "all" || !u.adOpener || s.flags.propertyLineFor === focus.propertyId;
}

/**
 * Шаг с фактами карточки (комнаты, площадь, этаж, состояние). Строка объекта ещё не звучала, и клиент просит «подробнее» — та же
 * фраза несёт номер и цену («названа» она станет, только если правда прозвучит: compose). Поиск по своему запросу («У вас есть
 * 3 комнатные?») — факт этого объекта и «другие варианты подберёт агент». Фактов нет — null: решит «скажет агент».
 */
function propertyFactsStep(s: OperatorState, u: Understanding, focus: OperatorContext["focus"], language: OperatorLanguage,
  lineSaid: boolean): Draft | null {
  if (!focus || !propertyFactsWanted(s, u, focus)) return null;
  const text = operatorPropertyFactsText(focus, language, u.propertyFacts === "all" ? "" : u.quote);
  if (!text) return null;
  if (u.propertyFacts === "search") return draft("property_details_other", { id: focus.shortId, facts: text });
  if (!lineSaid && u.propertyFacts === "all" && focus.priceText) {
    return draft("property_details_price", { id: focus.shortId, facts: text, price: focus.priceText[language] });
  }
  return draft("property_details", { id: focus.shortId, facts: text });
}

/**
 * Клиент правда спросил, а не рассказал: «1 хонаги аз хучанд» модель метит «other», и бот отвечал «Инро аниқ агенти мо мегӯяд»
 * на перечень деталей (прод 24.11.2026, 7d0df9a4). Детали без «?» — рассказ, а не вопрос.
 */
/** Вопросы клиенту, которые бот не задаёт после жалобы: разговор уже у человека. */
const ASK_AFTER_COMPLAINT: ReadonlySet<PhraseKey> = new Set<PhraseKey>(["ask_role", "ask_role_brand", "ask_phone", "ask_phone_seller", "ask_property_ref", "role_details_buyer", "role_details_seller", "role_details_missing"]);
/**
 * ВОПРОС ИЛИ ПЕРЕЧЕНЬ ПОЖЕЛАНИЙ (охота 22.12.2026: «Инро аниқ агенти мо мегӯяд» 38 раз за 10 дней, часто не на вопрос).
 * «Дар тарафи Водонасос 60–70 квадрат, нархаш то 600 ҳазор бошад», «Мо 2-хонага даркор» — клиент перечисляет, что ищет; модель
 * метит такое «вопросом об объекте» (property_price / property_other), и бот отвечал «это скажет специалист» на то, что ему
 * просто сообщили. Вопрос — это «?», вопрос о месте, тема агента (документы, ипотека) или вопрос о самом объекте (код узнал
 * его объект). Перечень с деталями без этого — не вопрос: бот подтверждает и спрашивает недостающее обычным ходом.
 */
function askedForReal(u: Understanding): boolean {
  if (!u.hasDetails || /[?؟]/u.test(u.quote) || !!u.placeQuestion || !!u.agentTopic) return true;
  // Перечень нужного («Мо 2-хонагаи даркор» на рекламе объекта) — пожелание, даже если модель назвала его вопросом об объекте.
  if (u.statesNeed) return false;
  if (u.question === "other") return false;
  return !QUESTION_FOR_AGENT.has(u.question) || u.aboutThisProperty;
}

/**
 * Первый вопрос по делу на явную роль без номера в словах: один раз за разговор, только про недостающее.
 * В WhatsApp тоже (владелец 22.11.2026, прод 23–24.11: «Мефрушем» → сразу «ба агент мерасонам», ни района, ни сути): номер там
 * известен, но заявка из одной голой роли — мусор агенту; заявка — следующим ходом, на любой ответ клиента. Если клиент уже
 * назвал хоть что-то по сути (район, комнаты, цена), в WhatsApp — заявка сразу, с мягким вопросом о недостающем. Номер в
 * словах — заявка сразу, как и прежде.
 */
function roleFirstQuestion(s: OperatorState, u: Understanding, channelPhone: boolean): Draft | null {
  // Место вне Душанбе уже названо — суть ясна, решение за директором: заявка сразу, без вопроса «что и где».
  if (u.phone || s.noCall || s.outOfArea || s.asked.details > 0 || s.asked.phone > 0 || (s.role !== "buyer" && s.role !== "seller")) return null;
  // Покупатель только по вопросу: ответ и предложение звонка (contact), а не анкета.
  if (u.roleByQuestion) return null;
  // Клиент уже сам торопит контакт (торг, показ, человек, время звонка): вопрос о деталях не нужен, сразу номер.
  if (u.bargain || u.showing || u.question === "staff" || u.botQuestion || u.callback.when || u.callback.textOnly) return null;
  const fields = s.role === "seller" ? OPERATOR_SELLER_FIELDS : OPERATOR_BUYER_FIELDS;
  const missing = fields.filter(field => !s.details[field]);
  // В WhatsApp суть уже есть, если клиент назвал хоть что-то (поле деталей или цифры по делу: «2 комнаты», «80 кв»).
  if (missing.length === 0 || (channelPhone && (missing.length < fields.length || u.hasDetails))) return null;
  s.asked.details = 1;
  return missing.length === fields.length ? draft(s.role === "seller" ? "role_details_seller" : "role_details_buyer")
    : draft("role_details_missing", { missing });
}

/**
 * Заявка: действие для приёма и «заявка принята» в памяти. Номер — из слов этого хода, иначе номер канала (WhatsApp).
 * Номер ЗНАКОМОГО — не заявка этого разговора (ревью #653, п.2): отдельная карточка ему, разговор остаётся без заявки,
 * собственный номер клиента бот попросит позже обычным порядком.
 */
function acceptLeadSilently(s: OperatorState, u: Understanding, ctx: OperatorContext, actions: OperatorAction[]): void {
  if (operatorThirdPartyPhone(s, u)) { actions.push(referLead(s, u)); return; }
  actions.push({ type: "accept_lead", role: leadRole(s.role), propertyId: s.role === "buyer_property" ? s.propertyId : null,
    phone: u.phone, note: operatorLeadNote(s, u, ctx), outOfArea: s.outOfArea, callbackWhen: s.callback.when,
    textOnly: s.callback.textOnly, noCall: s.noCall });
  s.leadAccepted = true; s.step = "done"; s.flags.leadHere = true;
}

const SELL_WORDS = /(?<![\p{L}])(?:прода\p{L}*|фур[ӯу]ш\p{L}*|мефур[ӯу]ш\p{L}*)(?![\p{L}])/iu;
/** Заявка знакомому: его номер, имя (только названное словами), что ему нужно — словами клиента, кто порекомендовал — дверь. */
function referLead(s: OperatorState, u: Understanding): Extract<OperatorAction, { type: "refer_lead" }> {
  const words = [s.flags.thirdPartyWords, u.quote].filter((text): text is string => !!text);
  const unique = words.filter((text, i) => words.indexOf(text) === i);
  const role = unique.some(text => SELL_WORDS.test(text)) ? "seller" as const : "buyer" as const;
  const note = [THIRD_PARTY_NOTE, ...unique.map(text => `Слова клиента: «${text}»`)].join(". ").slice(0, 600);
  return { type: "refer_lead", phone: u.phone!, name: u.otherPersonName ?? null, role, note };
}

/** Детали из вопроса к каталогу — в том же виде, что у разбора поиска (understand.ts::detailsFromSearch). */
export function catalogQueryDetails(q: OperatorCatalogQuery): Partial<Record<OperatorDetailField, string>> {
  const out: Partial<Record<OperatorDetailField, string>> = {};
  if (q.rooms) out.rooms = String(q.rooms);
  const place = statedDetail("district", q.districtName) ?? statedDetail("district", q.placeText);
  if (place) out.district = place;
  const range = (min?: number | null, max?: number | null) => [min, max].filter(Boolean).join("-");
  if (q.budgetMinTjs || q.budgetMaxTjs) out.budget = `${range(q.budgetMinTjs, q.budgetMaxTjs)} TJS`;
  else if (q.budgetMinUsd || q.budgetMaxUsd) out.budget = `${range(q.budgetMinUsd, q.budgetMaxUsd)} USD`;
  if (q.renovation) out.renovation = q.renovation === "with" ? "с ремонтом" : "без ремонта";
  return out;
}

/** Пометка агенту (22.12.2026): клиент за рубежом или сам просит WhatsApp — звонить туда, номер может быть не таджикский. */
const WHATSAPP_CALL_NOTE = "Клиент за рубежом или просит WhatsApp: звонить в WhatsApp";

function textOnlyNote(ctx: OperatorContext): string {
  return ctx.channel === "WHATSAPP" ? "Просит писать в WhatsApp, не звонить" : "Просит писать в переписке, не звонить";
}

function switchRole(s: OperatorState, role: OperatorRole): void {
  const buyerFamily = (r: OperatorRole) => r === "buyer" || r === "buyer_property";
  // Детали покупателя и продавца — разные (бюджет против цены): при смене стороны вопрос о деталях свой.
  if (!(buyerFamily(s.role) && buyerFamily(role))) { s.details = emptyOperatorDetails(); s.asked.details = 0; }
  // Объект — только у покупателя объекта: продавец говорит о своём, чужой объект его заявку не уводит.
  if (role !== "buyer_property") { s.propertyId = null; s.flags.propertyLineFor = null; }
  s.role = role;
}

function jobAnswer(s: OperatorState, u: Understanding, ctx: OperatorContext, language: OperatorLanguage, answers: Draft[],
  said: (key: PhraseKey) => boolean): void {
  const open = ctx.vacancies.open.filter(position => position.isOpen);
  const title = (position: (typeof open)[number]) => language === "tg" ? position.titleTg : position.titleRu;
  const matched = u.job.openKey ? open.find(position => position.key === u.job.openKey) ?? null : null;
  const asked = u.job.asked?.trim() || null;
  const key = matched ? `open:${matched.key}` : asked ? `asked:${asked.toLocaleLowerCase()}` : "list";
  if (s.jobAnswered === key) {
    if (u.thanksOnly && !said("welcome")) answers.push(draft("welcome"));
    return;
  }
  s.jobAnswered = key;
  const list = open.map(title);
  if (matched) answers.push(draft("job_open", { position: title(matched) }));
  else if (asked && list.length) answers.push(draft("job_closed", { position: asked, list }));
  else if (list.length) answers.push(draft("jobs_list", { list }));
  else answers.push(draft("jobs_none"));
  if (ctx.vacancies.contactPhone && (matched || list.length)) answers.push(draft("job_contact", { phone: ctx.vacancies.contactPhone }));
}

/** Не больше двух шагов: ответ на вопрос клиента первым, последний шаг потока (просьба, заявка) остаётся всегда. */
/** Фразы, после которых объект «назван» (номер и цена или «цены нет», «продан»): помечаем только когда она правда в ответе. */
const PROPERTY_LINE_KEYS: ReadonlySet<PhraseKey> = new Set(["property_price", "property_no_price", "property_sold", "property_place",
  "property_place_price", "property_details_price"]);

function compose(s: OperatorState, language: OperatorLanguage, answers: readonly Draft[], flow: readonly Draft[],
  actions: OperatorAction[], lineFor: string | null = null): OperatorDecision {
  // Приветствие в ответ на приветствие (SPEC «Тон») — одно-два слова, в предел шагов не входит и идёт первым.
  const isGreeting = (item: Draft) => item.key === "greet" || item.key === "greet_assalom";
  const greeting = flow.find(isGreeting) ?? null;
  const rest = flow.filter(item => !isGreeting(item));
  let chosen = [...answers, ...rest];
  if (chosen.length > OPERATOR_MAX_STEPS) chosen = rest.length ? [answers[0] ?? rest[0]!, rest.at(-1)!] : chosen.slice(0, OPERATOR_MAX_STEPS);
  if (greeting) chosen = [greeting, ...chosen];
  const seen = new Set<PhraseKey>();
  const steps: OperatorStepOut[] = [];
  for (const item of chosen) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    const variant = s.spoken[item.key] ?? 0;
    s.spoken[item.key] = variant + 1;
    steps.push({ key: item.key, vars: item.vars, variant });
  }
  // Серия «передал агенту»: помним, что прошлый ответ был только отметкой (тишина серию не прерывает).
  if (steps.length) s.flags.lastAck = steps.every(step => ACK_KEYS.has(step.key));
  // Тишина «последнюю фразу» не меняет: клиент мог помолчать и ответить «👍» на то же предложение.
  if (steps.length) s.flags.lastOffer = steps.some(step => OFFER_KEYS.has(step.key));
  // «Цену назвали» — только когда строка объекта правда вошла в ответ, а не когда её выбрали и потом вытеснил предел шагов (ревью #425).
  if (lineFor && steps.some(step => PROPERTY_LINE_KEYS.has(step.key))) s.flags.propertyLineFor = lineFor;
  return { state: s, language, steps, actions, silent: steps.length === 0 };
}
