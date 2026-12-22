import { z } from "zod";
import { numberToWords, parsePropertyShortCode } from "@royal-home/shared";
import { loadAgentAccess } from "../auth/middleware.js";
import { actorFromAccess } from "../ai/assistant/actor.js";
import { isAiAssistantEnabled, runTool } from "../ai/assistant.js";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { describeError } from "../lib/describeError.js";
import { logSystemError } from "../lib/systemError.js";
import { findAgentByTelegramChatId, findAgentByTelegramUserId } from "../lib/telegramAgentLink.js";
import { propertyPublicationQuestion } from "./assistantGroupParticipation.js";
import { automationSwitchOn } from "../lib/automationSwitches.js";
import { answerCallbackQuery, deleteBotMessage, sendMessage, sendMessageWithButtons, type TelegramCallbackQuery } from "./api.js";
import { sendAssistantVoiceReply } from "./assistantVoice.js";
import { sendStaffPropertyCard, type StaffCardSendOptions } from "./assistantStaffPropertyCard.js";
import { findPropertiesByPlaceTool } from "../ai/assistant/tools/findPropertiesByPlace.js";
import type { AssistantActor } from "../ai/assistant/actor.js";
import { ownPropertyWhere } from "../lib/ownProperty.js";
import { asksNear, asksOnlyOwn } from "./assistantPropertyWords.js";

type Language = "ru" | "tg";
type Scope = { chatId: string; agentId: string; telegramUserId?: string; threadId?: number; replyTo?: number; group?: { registeredAt: Date; contextEnabledAt: Date; addressed: boolean } };
/** distanceM и place — расстояние до названного места для строки карточки; near=false — объект дальше обычного круга. */
type Candidate = { id: string; status: string; distanceM?: number | null; near?: boolean; place?: string };
/** Оговорка перед карточками: что из найденного на самом деле не там, где просили. */
export type PlaceNotice = "none-district" | "none-farther" | "one-district" | "one-farther" | "some-district" | "some-farther" | "outside-district" | "corridor-missing";
type Selection = {
  candidates: Candidate[]; filters?: Record<string, unknown>; capped?: boolean; notice?: PlaceNotice;
  /** Поиск по месту: название точки на карте и те же аргументы — чтобы доискать свои за пределом выдачи. */
  place?: string; placeArgs?: Record<string, unknown>;
};
/** Поиск отдаёт не больше этого: ровно столько строк = вариантов может быть больше. */
const SEARCH_CAP = 8;
/** find_properties_by_place отдаёт до стольких строк (его limit) — берём все, хвост не теряем. */
const PLACE_CAP = 20;
/** Столько действует словесное «ещё»; кнопка под карточками не протухает. */
const VERBAL_TTL_MS = 15 * 60_000;
/** Захват, брошенный перезапуском сервера: через это время страницу можно взять снова. */
const CLAIM_STALE_MS = 3 * 60_000;
const SHOWN_LIMIT = 100;
const inFlight = new Set<string>();
const keyOf = ({ chatId, agentId, threadId, group }: Scope) =>
  JSON.stringify([chatId, agentId, threadId ?? null, group?.registeredAt.getTime() ?? null, group?.contextEnabledAt.getTime() ?? null]);

function enabledAtOf(scopeKey: string): unknown {
  try { return (JSON.parse(scopeKey) as unknown[])[4]; } catch { return null; }
}

const candidate = z.object({
  id: z.string().uuid(), status: z.string().min(1).max(32),
  distanceM: z.number().nonnegative().nullish(), near: z.boolean().optional(), place: z.string().max(200).optional(),
});
const filters = z.object({
  query: z.string().max(300).optional(),
  districtName: z.string().max(160).optional(),
  type: z.enum(["APARTMENT", "HOUSE", "COMMERCIAL", "LAND"]).optional(),
  maxPrice: z.number().positive().optional(),
  currency: z.enum(["TJS", "USD"]).optional(),
  minRooms: z.number().positive().optional(),
  minAreaSqm: z.number().positive().optional(),
  maxAreaSqm: z.number().positive().optional(),
  stage: z.string().max(32).optional(),
  status: z.enum(["PENDING_REVIEW", "AWAITING_PHOTOS", "AWAITING_VIDEO", "EDITING", "AVAILABLE", "RESERVED", "SOLD", "WITHDRAWN"]).optional(),
  publishedOnSite: z.boolean().optional(),
  locationNames: z.array(z.string().max(120)).max(6).optional(),
  preferManyWindows: z.boolean().optional(),
  withVideo: z.boolean().optional(),
  semanticQuery: z.string().max(400).optional(),
  /** «Только мои»: доискиваем по той же странице только свои объекты. */
  ownOnly: z.boolean().optional(),
});

function parseCandidates(rows: unknown, limit = SEARCH_CAP): Candidate[] {
  if (!Array.isArray(rows)) return [];
  const found = new Map<string, Candidate>();
  for (const row of rows.slice(0, limit)) {
    // Удалённые из Корзины (find_properties_by_place, scope both) карточкой не показываем: справка о них идёт текстом.
    if (row && typeof row === "object" && "inTrash" in row && row.inTrash === true) continue;
    const parsed = candidate.safeParse(row);
    if (parsed.success) found.set(parsed.data.id, parsed.data);
  }
  return [...found.values()];
}

/** Длинное название места режем (по целым символам), а не роняем из-за него разбор всей выдачи. */
const clipPlace = (name: string): string => Array.from(name).slice(0, 100).join("");

const placeResult = z.object({
  items: z.array(z.object({ inTrash: z.boolean().optional(), near: z.boolean().optional() })),
  total: z.number().optional(),
  searched: z.object({
    liveFound: z.number().optional(), place: z.string().transform(clipPlace).nullish(), placeOutsideDistrict: z.unknown().optional(),
    corridor: z.object({ missing: z.array(z.unknown()).optional() }).optional(),
  }).optional(),
});

/** Нашлось больше живых объектов, чем поиск вернул. */
function placeHasMore(result: unknown): boolean {
  const parsed = placeResult.safeParse(result);
  if (!parsed.success) return false;
  const live = parsed.data.items.filter(item => !item.inTrash).length;
  return (parsed.data.searched?.liveFound ?? parsed.data.total ?? 0) > live;
}

// «Продаётся», «на продажу» — слова самого поиска, поэтому только продавец, хозяин и «кто продаёт».
const sellerQuestion = /продавец|продавц|кто (?:\S+ ){0,2}прода[её]т|(?<!от )собственник|(?<!от )хозя(?:ин|йк|ев)|владел(?:ец|ьц)|фурӯшанда|соҳиб(?!кор)|хӯҷаин|кӣ (?:\S+ )?мефурӯш/iu;
// «Недалеко от…» — сам запрос поиска, а не вопрос о расстоянии.
const distanceQuestion = /расстоян|(?<!\p{L})далек[оиа]|как близко|сколько (?:\S+ ){0,2}(?:метр|километр|минут)|чанд (?:\S+ )?(?:метр|километр|дақиқа)|масофа|чӣ қадар дур/iu;
const deletedQuestion = /удал[её]н\p{L}*(?!\p{L})(?!\s+(?:район|мест|от))|удалил|удаляли|корзин|нест ?(?:шуда|карда)|(?<!\p{L})сабад/iu;

/**
 * Карточки на такой вопрос не отвечают: удалённые объекты, продавец, расстояние. Тогда ответ только текстом.
 * Либо карточки, либо текст — списка вслед за карточками не бывает (владелец 06.12.2026).
 */
export function cardsCannotAnswer(question: string): boolean {
  return deletedQuestion.test(question) || sellerQuestion.test(question) || distanceQuestion.test(question);
}

function placeNotice(result: unknown): PlaceNotice | undefined {
  const parsed = placeResult.safeParse(result);
  if (!parsed.success) return undefined;
  const { items, searched } = parsed.data;
  if (searched?.placeOutsideDistrict) return "outside-district";
  if (searched?.corridor?.missing?.length) return "corridor-missing";
  const live = items.filter(item => !item.inTrash);
  if (!live.some(item => item.near !== undefined)) return undefined;
  const near = live.filter(item => item.near).length;
  if (near === live.length) return undefined;
  return `${near === 0 ? "none" : near === 1 ? "one" : "some"}-${searched?.place ? "farther" : "district"}`;
}

/** Одна короткая фраза перед карточками: только шаблон кода, без адресов, цен и номеров. */
const NOTICE_TEXT: Record<"ru" | "tg", Record<PlaceNotice, string>> = {
  ru: {
    "none-district": "Прямо у этого места ничего не нашла, это варианты из того же района.",
    "none-farther": "Совсем рядом ничего не нашла, это ближайшие варианты.",
    "one-district": "Рядом только один, остальные в том же районе.",
    "one-farther": "Рядом только один, остальные чуть дальше.",
    "some-district": "Сначала те, что рядом, остальные в том же районе.",
    "some-farther": "Сначала те, что рядом, остальные чуть дальше.",
    "outside-district": "Это место в другом районе, показываю по названному району.",
    "corridor-missing": "Один ориентир на карте не нашла, показываю вокруг другого.",
  },
  tg: {
    "none-district": "Дар худи ҳамон ҷо чизе наёфтам, инҳо аз ҳамон ноҳияанд.",
    "none-farther": "Дар наздикии худаш чизе наёфтам, инҳо наздиктаринанд.",
    "one-district": "Дар наздикӣ танҳо якто, боқимонда дар ҳамон ноҳия.",
    "one-farther": "Дар наздикӣ танҳо якто, боқимонда каме дуртар.",
    "some-district": "Аввал наздикҳо, боқимонда дар ҳамон ноҳия.",
    "some-farther": "Аввал наздикҳо, боқимонда каме дуртар.",
    "outside-district": "Ин ҷой дар ноҳияи дигар аст, аз рӯи ноҳияи гуфтаатон нишон медиҳам.",
    "corridor-missing": "Як ориентирро дар харита наёфтам, атрофи дигарашро нишон медиҳам.",
  },
};

export const propertyPlaceNoticeText = (notice: PlaceNotice, lang: "ru" | "tg"): string => NOTICE_TEXT[lang][notice];

/** No output ID or URL can come from the model's narrative. */
export function propertySelection(name: string, result: unknown, args?: Record<string, unknown>): Selection | null {
  const rows = name === "search_properties" ? result
    : (name === "find_property" || name === "find_properties_by_place") && result && typeof result === "object" && "items" in result ? result.items
      : null;
  const byPlace = name === "find_properties_by_place";
  const candidates = parseCandidates(rows, byPlace ? PLACE_CAP : SEARCH_CAP);
  if (!candidates.length) return null;
  const exactQuery = typeof args?.query === "string" && parsePropertyShortCode(args.query) !== null;
  const parsed = name === "search_properties" && args && args.shortId === undefined && !exactQuery ? filters.safeParse(args) : null;
  const capped = byPlace ? placeHasMore(result) : Array.isArray(rows) && rows.length >= SEARCH_CAP;
  const notice = byPlace ? placeNotice(result) : undefined;
  const found = byPlace ? placeResult.safeParse(result) : null;
  // У поиска «от А до Б» расстояние считается до линии, а не до места: в карточку его не пишем.
  const place = found?.success && !found.data.searched?.corridor ? found.data.searched?.place : null;
  return {
    candidates, ...(parsed?.success ? { filters: parsed.data } : {}), ...(capped ? { capped } : {}), ...(notice ? { notice } : {}),
    ...(place ? { place } : {}), ...(byPlace && args ? { placeArgs: args } : {}),
  };
}

// ───────────── свой объект первым ─────────────

/** Свои объекты по тем же условиям, не поместившиеся в обрезанную выдачу поиска. */
async function ownBeyondCut(selection: Selection, ownWords: string, actor: AssistantActor, agentId: string): Promise<{ candidates: Candidate[]; capped: boolean }> {
  try {
    if (selection.filters) {
      // Порядок по смыслу тут не нужен, а повторный платный вызов эмбеддинга — тем более.
      const { semanticQuery: _semantic, ownOnly: _ownOnly, ...conditions } = selection.filters;
      const result = await runTool("search_properties", conditions, actor, undefined, { excludeIds: [], ownedBy: agentId });
      return { candidates: parseCandidates(result), capped: Array.isArray(result) && result.length >= SEARCH_CAP };
    }
    if (selection.placeArgs && !actor.hiddenTools?.has(findPropertiesByPlaceTool.name)) {
      const result = await findPropertiesByPlaceTool.run({ ...selection.placeArgs, scope: "live", limit: PLACE_CAP },
        { actor, ownedOnly: true, ...(ownWords ? { question: ownWords } : {}) });
      const items = result && typeof result === "object" && "items" in result ? result.items : null;
      return { candidates: parseCandidates(items, PLACE_CAP), capped: placeHasMore(result) };
    }
  } catch (error) {
    await logSystemError("telegram", `Карточки объектов: свои объекты не доискала: ${describeError(error)}`);
  }
  return { candidates: [], capped: false };
}

/** candidates — чужие из найденного (их листает кнопка, когда своих нет), count — сколько из них у места. */
type OwnArrangement = { selection: Selection; others: { candidates: Candidate[]; count: number; more: boolean } | null };

/**
 * Свой объект (ведёт или принял) идёт первым; сказано «мои» — только свои, а про остальные одна строка.
 * «Рядом» остаётся главнее: свой дальний не встаёт впереди тех, что действительно у места.
 */
async function arrangeOwnFirst(scope: Scope, selection: Selection, ownWords: string, actor: AssistantActor): Promise<OwnArrangement> {
  const extra = selection.capped ? await ownBeyondCut(selection, ownWords, actor, scope.agentId) : { candidates: [], capped: false };
  // Сначала порядок самой выдачи, доисканные за пределом — следом.
  const byId = new Map([...selection.candidates, ...extra.candidates].map(item => [item.id, item]));
  const ids = [...byId.keys()];
  const own = new Set((await prisma.property.findMany({
    where: { id: { in: ids }, ...ownPropertyWhere(scope.agentId) }, select: { id: true },
  })).map(row => row.id));
  const withDistance = selection.place !== undefined
    && asksNear(`${ownWords} ${typeof selection.placeArgs?.landmark === "string" ? selection.placeArgs.landmark : ""}`);
  const rank = (item: Candidate) => (item.near === false ? 2 : 0) + (own.has(item.id) ? 0 : 1);
  const ordered = ids.map(id => byId.get(id)!).sort((a, b) => rank(a) - rank(b)).map(({ distanceM, place: _place, ...item }) =>
    withDistance && distanceM != null ? { ...item, distanceM, place: selection.place! } : item);
  if (!asksOnlyOwn(ownWords)) return { selection: { ...selection, candidates: ordered }, others: null };
  const foreign = ordered.filter(item => !own.has(item.id));
  // Оговорки «рядом только один» считались по всем найденным, к своим они не относятся.
  const notice = selection.notice === "outside-district" || selection.notice === "corridor-missing" ? selection.notice : undefined;
  return {
    selection: {
      ...selection, candidates: ordered.filter(item => own.has(item.id)), capped: extra.capped, notice,
      ...(selection.filters ? { filters: { ...selection.filters, ownOnly: true } } : {}),
    },
    others: { candidates: foreign, count: foreign.filter(item => item.near !== false).length, more: selection.capped === true },
  };
}

const PAGE_COUNTS: Record<string, number> = { "2": 2, два: 2, две: 2, ду: 2, "3": 3, три: 3, се: 3, "4": 4, четыре: 4, чор: 4 };
const countWords = Object.keys(PAGE_COUNTS).join("|");
const propertyWords = "вариант(?:а|ов)?|объект(?:а|ов)?|квартир(?:ы)?|дом(?:а|ов)?|хона(?:и дигар)?";
const moreRequest = new RegExp(
  `^(?:(?:а|покажи|пришли|дай)\\s+)?(?:ещ[её](?:\\s+(?:покажи|пришли))?|боз(?:\\s+нишон деҳ)?)(?:\\s+(${countWords}))?(?:[- ]то)?(?:\\s+(?:${propertyWords}))?[.!?]*$`, "iu",
);
const requestedCount = new RegExp(`(?:^|\\s)(${countWords})(?:[- ]то)?\\s+(?:${propertyWords})(?![\\p{L}\\p{N}-])`, "iu");

export function propertyPageRequest(text: string): number | null {
  const match = moreRequest.exec(text.trim());
  return match ? PAGE_COUNTS[match[1]?.toLowerCase() ?? ""] ?? 3 : null;
}

/** Число, которое человек назвал сам («два варианта», «ещё 4»), иначе null — тогда берётся настройка «карточек за раз». */
export function explicitPageCount(text: string): number | null {
  const word = moreRequest.exec(text.trim())?.[1] ?? requestedCount.exec(text)?.[1];
  return word ? PAGE_COUNTS[word.toLowerCase()] ?? null : null;
}

export function propertyWorkflowRequest(text: string): boolean {
  return propertyPublicationQuestion(text) || /монтаж|перемонтаж|где\s+(?:видео|ролик)|статус\s+(?:видео|ролика)|навор.{0,24}дар ку[ҷч]о|дар ку[ҷч]о.{0,24}навор/iu.test(text);
}

/** /new: словесное «ещё» забывается; уже присланные кнопки продолжают работать. */
export async function clearStaffPropertyPage(scope: Scope): Promise<void> {
  await prisma.shabnamPropertyPage.updateMany({ where: { scopeKey: keyOf(scope) }, data: { verbalUntil: null } });
}

async function staffAccess(scope: Scope) {
  if (scope.group) {
    if (!scope.telegramUserId) return null;
    const [linked, settings, group] = await Promise.all([
      findAgentByTelegramUserId(scope.telegramUserId),
      prisma.settings.findUnique({ where: { id: "singleton" }, select: { telegramDiscussionGroupId: true } }),
      prisma.assistantTelegramGroup.findUnique({
        where: { chatId: scope.chatId },
        select: { createdAt: true, contextEnabledAt: true, proactiveMutedUntil: true },
      }),
    ]);
    if (linked?.id !== scope.agentId || settings?.telegramDiscussionGroupId === scope.chatId
      || !group || group.createdAt.getTime() !== scope.group.registeredAt.getTime()
      || group.contextEnabledAt?.getTime() !== scope.group.contextEnabledAt.getTime()
      || (!scope.group.addressed && group.proactiveMutedUntil && group.proactiveMutedUntil > new Date())) return null;
  } else if ((await findAgentByTelegramChatId(scope.chatId))?.id !== scope.agentId) return null;
  const access = await loadAgentAccess(scope.agentId);
  if (!access?.isActive) return null;
  return actorFromAccess(scope.agentId, access, scope.group ? "telegram-group" : "telegram-private");
}

const PAUSE_BETWEEN_CARDS_MS = 350;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const DEFAULT_CARDS = 2;
/** Прежнее число за раз для вида без карточек (рубильник выключен). */
const ALBUM_COUNT = 3;

/** Рубильник карточек и число за раз (Settings.shabnamPropertyCardsEnabled/Count). Нет строки: включено, 2. */
export async function propertyCardsMode(): Promise<{ enabled: boolean; count: number }> {
  const enabled = await automationSwitchOn("shabnamPropertyCardsEnabled").catch(() => true);
  if (!enabled) return { enabled: false, count: ALBUM_COUNT };
  const row = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { shabnamPropertyCardsCount: true } }).catch(() => null);
  const count = row?.shabnamPropertyCardsCount;
  return { enabled: true, count: typeof count === "number" && count >= 1 && count <= 5 ? count : DEFAULT_CARDS };
}

// ───────────── короткое голосовое перед карточками ─────────────

const russianVariants = (n: number) => {
  const tail = n % 10;
  const teen = n % 100 >= 11 && n % 100 <= 14;
  return tail === 1 && !teen ? "вариант" : tail >= 2 && tail <= 4 && !teen ? "варианта" : "вариантов";
};

/** Фраза только из шаблона кода, числа словами: ни адресов, ни цен, ни номеров голосом. */
export function propertyVoiceIntroText(lang: Language, found: number, shown: number, capped: boolean): string {
  const part = shown < found || capped;
  if (lang === "tg") {
    const head = capped ? "Якчанд вариант ёфтам" : `${numberToWords(found, "tg")} вариант ёфтам`;
    const text = part ? `${head}, ${numberToWords(shown, "tg")}тоашро нишон медиҳам.` : `${head}, нишон медиҳам.`;
    return text.charAt(0).toUpperCase() + text.slice(1);
  }
  const head = capped ? "Нашла несколько вариантов" : `Нашла ${numberToWords(found, "ru")} ${russianVariants(found)}`;
  return part ? `${head}, показываю ${numberToWords(shown, "ru")}.` : `${head}, показываю.`;
}

export function propertyVoiceMoreText(lang: Language, shown: number): string {
  return lang === "tg" ? `Боз ${numberToWords(shown, "tg")}то нишон медиҳам.` : `Показываю ещё ${numberToWords(shown, "ru")}.`;
}

/** Голосовое перед карточками. Выключено или не вышло — false, карточки идут всё равно. */
async function sendPropertyVoiceIntro(scope: Scope, text: string, lang: Language): Promise<boolean> {
  try {
    if (!(await automationSwitchOn("shabnamPropertyVoiceIntroEnabled"))) return false;
    if (scope.group && !(await automationSwitchOn("shabnamGroupVoiceEnabled"))) return false;
    return await sendAssistantVoiceReply(scope.chatId, text, scope.replyTo, lang, scope.threadId);
  } catch (error) {
    console.warn("[telegram:assistant] голос перед карточками не вышел:", describeError(error));
    return false;
  }
}

// ───────────── доставка ─────────────

/** ownWords — слова самого сотрудника (не пересланное): по ним решается «только мои» и «рядом с …». */
type CardsMode = { enabled: boolean; crmBase?: string | null; voice?: boolean; onVoice?: () => void; ownWords?: string };
const cardOptions = (cards?: CardsMode): StaffCardSendOptions => cards?.enabled ? { variant: "card", crmBase: cards.crmBase ?? null } : {};

async function deliver(scope: Scope, candidates: Candidate[], count: number, lang: Language, card: StaffCardSendOptions,
  progress?: (consumed: string[], rest: Candidate[]) => Promise<void>) {
  const consumed: string[] = [];
  let retry = false;
  let uncertain = false;
  let changed = false;
  let hadEligible = false;
  let next = 0;
  for (const { id, status, distanceM, near, place } of candidates) {
    next += 1;
    // Each album can take seconds to deliver. Its authorization cannot be reused for the next one.
    const actor = await staffAccess(scope);
    if (!actor) return { consumed, retry, uncertain, changed, hadEligible, denied: true, next };
    const canDelete = actor.permissions?.has("properties.delete") ?? false;
    const current = await prisma.property.findUnique({
      where: {
        id, deletedAt: null,
        ...(!canDelete ? { deleteRequests: { none: { status: "PENDING", requestedById: scope.agentId } } } : {}),
      },
      select: { status: true },
    });
    if (current?.status !== status) {
      changed = true;
      continue;
    }
    hadEligible = true;
    // Лимит Telegram (20 сообщений в минуту в группу): карточки идут с паузой, а не залпом.
    if (card.variant === "card" && consumed.length > 0) await sleep(PAUSE_BETWEEN_CARDS_MS);
    const outcome = await sendStaffPropertyCard(scope.chatId, id, lang, scope.replyTo, scope.threadId,
      place && distanceM != null ? { ...card, distance: { meters: distanceM, place, near } } : card);
    // Telegram сейчас не принимает: эта карточка и все следующие остаются в очереди.
    if (outcome === "retry") {
      retry = true;
      next -= 1;
      break;
    }
    if (outcome !== "unavailable") {
      consumed.push(id);
      await progress?.(consumed, candidates.slice(next));
    }
    if (outcome === "uncertain") {
      uncertain = true;
      break;
    }
    if (consumed.length >= count) break;
  }
  return { consumed, retry, uncertain, changed, hadEligible, denied: false, next };
}

// ───────────── кнопка «Ещё» ─────────────

const MORE_TEXT = {
  ru: {
    label: (n: number, left: number, more: boolean) => left > n || more ? `Ещё ${n} · осталось ${left}${more ? "+" : ""}` : `Ещё ${n}`,
    partial: "Это не все варианты по запросу. Уточните район или цену, и я покажу остальные.",
    unknown: "Показать ещё", note: (n: number) => `Ещё вариантов: ${n}. Показать?`, noteUnknown: "Есть ещё варианты. Показать?",
    exhausted: "По этим условиям больше вариантов не нашла.", gone: "Остальные варианты уже недоступны.",
    nearby: (n: number, more: boolean) => `Ещё рядом: ${n}${more ? "+" : ""}`, other: (n: number, more: boolean) => `Других вариантов: ${n}${more ? "+" : ""}`,
    showRest: "Показать остальные", mine: "Показать остальные ваши?", noneOwn: "Ваших среди найденного нет.",
    stranger: "Кнопка только для сотрудников", busy: "Уже отправляю", stale: "Эти уже показала",
    lost: "Этот список не нашла, спросите заново", off: "Помощник сейчас выключен", failed: "Не получилось, нажмите ещё раз",
  },
  tg: {
    label: (n: number, left: number, more: boolean) => left > n || more ? `Боз ${n} · боқӣ ${left}${more ? "+" : ""}` : `Боз ${n}`,
    partial: "Ин ҳамаи вариантҳо нестанд. Ноҳия ё нархро аниқтар гӯед, боқимондаро нишон медиҳам.",
    unknown: "Боз нишон деҳ", note: (n: number) => `Боз ${n} вариант ҳаст. Нишон диҳам?`, noteUnknown: "Боз вариантҳо ҳастанд. Нишон диҳам?",
    exhausted: "Бо ҳамин шартҳо дигар хона наёфтам.", gone: "Вариантҳои боқимонда дигар дастрас нестанд.",
    nearby: (n: number, more: boolean) => `Боз дар наздикӣ: ${n}${more ? "+" : ""}`, other: (n: number, more: boolean) => `Вариантҳои дигар: ${n}${more ? "+" : ""}`,
    showRest: "Дигаронашро нишон деҳ", mine: "Боқимондаи вариантҳои худатонро нишон диҳам?", noneOwn: "Дар байни ёфтаҳо аз они шумо нест.",
    stranger: "Ин тугма танҳо барои кормандон аст", busy: "Ҳозир фиристода истодаам", stale: "Инҳоро аллакай нишон додам",
    lost: "Ин рӯйхатро наёфтам, аз нав пурсед", off: "Ёрдамчӣ ҳоло хомӯш аст", failed: "Нашуд, боз як бор пахш кунед",
  },
};

type PageView = { id: string; step: number; rest: number; refill: boolean; partial: boolean; portion: number };

const sendNote = (scope: Scope, text: string) => scope.threadId === undefined
  ? sendMessage(scope.chatId, text)
  : sendMessage(scope.chatId, text, undefined, undefined, { messageThreadId: scope.threadId });

/**
 * Кнопка одним сообщением под карточками, в личке и в группе команды. Нечего показывать — кнопки нет.
 * refill — следующую порцию доищем по тем же условиям; partial — нашлось больше, чем есть в очереди, а доискать
 * нечем («+» в счётчике и честная строка в конце). lead — строка перед ней («Ещё рядом: N»), уходит тем же сообщением.
 * false — кнопку отправить не вышло.
 */
async function sendMoreButton(scope: Scope, lang: Language, page: PageView, lead = ""): Promise<boolean> {
  const w = MORE_TEXT[lang];
  if (!page.rest && !page.refill) {
    const note = [lead, page.partial ? w.partial : ""].filter(Boolean).join("\n");
    if (note) await sendNote(scope, note).catch(() => undefined);
    return true;
  }
  const more = page.refill || page.partial;
  const text = page.rest && !more ? w.note(page.rest) : w.noteUnknown;
  const label = page.rest ? w.label(Math.min(page.portion, page.rest), page.rest, more) : w.unknown;
  const buttons = [[{ text: label, callback_data: `shp:more:${page.id}:${page.step}` }]];
  // «Только мои»: под строкой про чужие кнопка листает свои, счётчик «ещё вариантов» тут сбил бы с толку.
  const body = lead ? `${lead}\n${w.mine}` : text;
  return (scope.threadId === undefined
    ? sendMessageWithButtons(scope.chatId, body, buttons)
    : sendMessageWithButtons(scope.chatId, body, buttons, undefined, scope.threadId)).then(() => true, () => false);
}

const storedCandidates = z.array(candidate);

/** Очередь «ещё» этого разговора: её листают кнопка под карточками и словесное «ещё». null — не сохранилась. */
async function savePage(scope: Scope, data: { lang: Language; portion: number; rest: Candidate[]; shownIds: string[]; filters?: Record<string, unknown>; capped: boolean }) {
  const { filters: conditions, ...page } = data;
  return prisma.shabnamPropertyPage.create({
    data: {
      scopeKey: keyOf(scope), chatId: scope.chatId, agentId: scope.agentId, threadId: scope.threadId ?? null,
      groupRegisteredAt: scope.group?.registeredAt ?? null, ...page,
      ...(conditions ? { filters: conditions as Prisma.InputJsonValue } : {}),
      requestMessageId: scope.replyTo ?? null, verbalUntil: new Date(Date.now() + VERBAL_TTL_MS),
    },
    select: { id: true },
  }).catch(async (error) => {
    await logSystemError("telegram", `Карточки объектов: страницу «ещё» не сохранила: ${describeError(error)}`);
    return null;
  });
}

/** Своих среди найденного нет: честная строка и кнопка посмотреть остальное. Чужие карточки сами не идут. */
async function sendNoneOwn(scope: Scope, lang: Language, text: string, found: Selection, foreign: Candidate[], portion: number): Promise<void> {
  const page = foreign.length ? await savePage(scope, {
    lang, portion, rest: foreign, shownIds: [], filters: found.filters, capped: found.capped === true,
  }) : null;
  if (page) {
    const buttons = [[{ text: MORE_TEXT[lang].showRest, callback_data: `shp:more:${page.id}:0` }]];
    const sent = await (scope.threadId === undefined
      ? sendMessageWithButtons(scope.chatId, text, buttons)
      : sendMessageWithButtons(scope.chatId, text, buttons, undefined, scope.threadId)).then(() => true, () => false);
    if (sent) return;
  }
  await sendNote(scope, text);
}

export type FirstPropertyDelivery = "handled" | "fallback" | "changed" | "denied";
export async function sendStaffPropertySelection(scope: Scope, found: Selection, count: number, lang: Language, cards?: CardsMode): Promise<FirstPropertyDelivery> {
  const key = keyOf(scope);
  if (inFlight.has(key)) return "handled";
  inFlight.add(key);
  try {
    const previous = await prisma.shabnamPropertyPage.findFirst({
      where: { scopeKey: key, verbalUntil: { gt: new Date() } }, orderBy: { createdAt: "desc" }, select: { requestMessageId: true },
    });
    if (scope.replyTo !== undefined && previous?.requestMessageId != null && scope.replyTo <= previous.requestMessageId) return "handled";
    const card = cardOptions(cards);
    let selection = found;
    let lead = "";
    const actor = cards?.enabled ? await staffAccess(scope) : null;
    if (actor) {
      const arranged = await arrangeOwnFirst(scope, found, cards?.ownWords ?? "", actor);
      selection = arranged.selection;
      // «Рядом» говорим, только когда искали вокруг найденного на карте места.
      const line = found.place === undefined ? MORE_TEXT[lang].other : MORE_TEXT[lang].nearby;
      if (arranged.others?.count) lead = line(arranged.others.count, arranged.others.more);
      if (!selection.candidates.length) {
        // Просили свои, а их среди найденного нет: так и говорим, чужие под видом своих не показываем.
        await clearStaffPropertyPage(scope);
        await sendNoneOwn(scope, lang, [MORE_TEXT[lang].noneOwn, lead].filter(Boolean).join("\n"), found, arranged.others?.candidates ?? [], count);
        return "handled";
      }
    }
    // Перед карточками — не больше одной фразы: оговорка о месте (голосом или текстом) либо голосовое «нашла».
    const notice = cards?.enabled && selection.notice ? propertyPlaceNoticeText(selection.notice, lang) : null;
    if ((cards?.voice || notice) && selection.candidates.length && await staffAccess(scope)) {
      let spoken = false;
      if (cards?.voice) {
        const intro = notice ?? propertyVoiceIntroText(lang, selection.candidates.length, Math.min(count, selection.candidates.length), selection.capped === true);
        spoken = await sendPropertyVoiceIntro(scope, intro, lang);
        if (spoken) cards.onVoice?.();
      }
      if (notice && !spoken) await sendNote(scope, notice).catch(() => undefined);
    }
    const result = await deliver(scope, selection.candidates, count, lang, card);
    if (result.denied && !result.consumed.length) return "denied";
    await clearStaffPropertyPage(scope);
    const rest = selection.candidates.slice(result.next);
    const refill = Boolean(selection.filters && selection.capped);
    let offered = false;
    if ((selection.filters || selection.capped || rest.length) && (result.consumed.length || result.retry)) {
      const page = await savePage(scope, {
        lang, portion: count, rest, shownIds: result.consumed, filters: selection.filters, capped: selection.capped === true,
      });
      if (page && card.variant === "card") {
        offered = await sendMoreButton(scope, lang, {
          id: page.id, step: 0, rest: rest.length, refill, partial: !selection.filters && selection.capped === true, portion: count,
        }, lead);
        lead = "";
      }
    }
    if (lead && (result.consumed.length || result.uncertain)) await sendNote(scope, lead).catch(() => undefined);
    // Ни одной карточки из-за временного отказа, но кнопка дошла — этого достаточно; не дошла и она — ответ текстом.
    if (result.consumed.length || result.uncertain || (result.retry && offered)) return "handled";
    return result.changed ? "changed" : "fallback";
  } finally {
    inFlight.delete(key);
  }
}

type PageRow = NonNullable<Awaited<ReturnType<typeof prisma.shabnamPropertyPage.findUnique>>>;
/** kept — карточки ушли, но прежняя кнопка остаётся рабочей: удалять её нельзя. */
export type MorePropertyDelivery = "handled" | "kept" | "empty" | "gone" | "partial" | "missing" | "denied" | "unavailable";

/**
 * Следующая порция из сохранённой страницы. Вызывающий проверил, что страница принадлежит этому чату. Захват атомарный
 * (claimedAt + step), прогресс пишется после каждой карточки: повторное и одновременное нажатие, а также перезапуск
 * сервера посреди отправки не шлют карточки дважды. Права и объект перепроверяются на каждую карточку.
 */
async function deliverPage(scope: Scope, row: PageRow, count: number, lang: Language, cards?: CardsMode): Promise<MorePropertyDelivery | "busy"> {
  const claimedAt = new Date();
  const claim = await prisma.shabnamPropertyPage.updateMany({
    where: { id: row.id, step: row.step, OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(claimedAt.getTime() - CLAIM_STALE_MS) } }] },
    data: { claimedAt },
  });
  if (claim.count !== 1) return "busy";
  const finish = (data: Prisma.ShabnamPropertyPageUpdateManyMutationInput) =>
    prisma.shabnamPropertyPage.updateMany({ where: { id: row.id, claimedAt }, data: { claimedAt: null, ...data } });
  try {
    const actor = await staffAccess(scope);
    if (!actor) { await finish({}); return "denied"; }
    // Перечитываем под захватом: прерванная отправка уже могла сдвинуть очередь.
    const fresh = await prisma.shabnamPropertyPage.findUniqueOrThrow({ where: { id: row.id } });
    const shown = new Set(fresh.shownIds);
    let queue = storedCandidates.catch([]).parse(fresh.rest).filter(item => !shown.has(item.id));
    const savedFilters = filters.safeParse(fresh.filters);
    let capped = fresh.capped;
    let refilled = false;
    const search = async (): Promise<Candidate[] | null> => {
      if (!savedFilters.success) return [];
      const { ownOnly, ...conditions } = savedFilters.data;
      const { semanticQuery: _semantic, ...structural } = conditions;
      const excludeIds = [...shown];
      // Свои — первыми и при доиске; при «только мои» чужие не ищем вовсе. «Свой» — того, кто спрашивал (row.agentId):
      // в группе кнопку может нажать другой сотрудник, а список остаётся тем же.
      const mine = cards?.enabled || ownOnly
        ? await runTool("search_properties", structural, actor, undefined, { excludeIds, ownedBy: row.agentId }) : [];
      const others = ownOnly ? [] : await runTool("search_properties", conditions, actor, undefined, { excludeIds });
      if (!(await staffAccess(scope))) return null;
      capped = [mine, others].some(rows => Array.isArray(rows) && rows.length >= SEARCH_CAP);
      refilled = true;
      return [...new Map([...parseCandidates(mine), ...parseCandidates(others)].map(item => [item.id, item])).values()]
        .filter(item => !shown.has(item.id));
    };
    if (shown.size >= SHOWN_LIMIT) { await finish({ step: row.step + 1, rest: [] }); return "empty"; }
    if (!queue.length) {
      const found = await search();
      if (!found) { await finish({}); return "denied"; }
      queue = found;
    }
    const card = cardOptions(cards);
    if (cards?.voice && queue.length) {
      // Голос не обещает того, что уже продано или удалено.
      const alive = await prisma.property.findMany({
        where: { id: { in: queue.map(item => item.id) }, deletedAt: null }, select: { id: true, status: true },
      });
      const ready = queue.filter(item => alive.some(row => row.id === item.id && row.status === item.status)).length;
      if (ready && await sendPropertyVoiceIntro(scope, propertyVoiceMoreText(lang, Math.min(count, ready)), lang)) cards.onVoice?.();
    }
    const progress = async (consumed: string[], rest: Candidate[]) => {
      await prisma.shabnamPropertyPage.updateMany({ where: { id: row.id, claimedAt }, data: { shownIds: [...shown, ...consumed], rest } });
    };
    let delivery = await deliver(scope, queue, count, lang, card, progress);
    let stale = delivery.changed;
    // Всё из очереди успели продать или снять: ищем свежие по тем же условиям.
    if (!delivery.consumed.length && !delivery.denied && !delivery.hadEligible && !refilled && savedFilters.success) {
      for (const item of queue) shown.add(item.id);
      const found = await search();
      if (!found) { await finish({}); return "denied"; }
      queue = found;
      delivery = await deliver(scope, queue, count, lang, card, progress);
      stale ||= delivery.changed;
    }
    const rest = queue.slice(delivery.next);
    const verbalUntil = new Date(Date.now() + VERBAL_TTL_MS);
    if (delivery.consumed.length || delivery.uncertain) {
      const sentNow = { rest, capped, shownIds: [...shown, ...delivery.consumed], verbalUntil };
      // Telegram не принимает: новую кнопку не шлём и шаг не двигаем — прежняя дошлёт остаток.
      if (delivery.retry) { await finish(sentNow); return "kept"; }
      await finish({ ...sentNow, step: row.step + 1 });
      if (card.variant !== "card" || await sendMoreButton(scope, lang, {
        id: row.id, step: row.step + 1, rest: rest.length, refill: savedFilters.success && capped,
        partial: !savedFilters.success && capped, portion: fresh.portion,
      })) return "handled";
      // Новая кнопка не дошла: возвращаем шаг, чтобы прежняя осталась рабочей.
      await prisma.shabnamPropertyPage.updateMany({ where: { id: row.id, step: row.step + 1 }, data: { step: row.step } });
      return "kept";
    }
    // Ничего не ушло: прав нет или Telegram отказал — шаг не сдвигаем, кнопка остаётся рабочей.
    if (delivery.denied) { await finish({}); return "denied"; }
    if (delivery.hadEligible) { await finish({}); return "unavailable"; }
    await finish({ step: row.step + 1, rest: [], capped: !savedFilters.success && capped, verbalUntil });
    if (!savedFilters.success && capped) return "partial";
    return stale ? "gone" : "empty";
  } catch (error) {
    await finish({}).catch(() => undefined);
    throw error;
  }
}

export function propertyNoMoreText(outcome: "empty" | "gone" | "partial", lang: Language): string {
  return MORE_TEXT[lang][outcome === "empty" ? "exhausted" : outcome];
}

/** Словесное «ещё»: последняя страница этого разговора, пока не прошло 15 минут. */
export async function sendMoreStaffProperties(scope: Scope, count: number, lang: Language, cards?: CardsMode): Promise<MorePropertyDelivery> {
  const key = keyOf(scope);
  if (inFlight.has(key)) return "handled";
  inFlight.add(key);
  try {
    const page = await prisma.shabnamPropertyPage.findFirst({
      where: { scopeKey: key, verbalUntil: { gt: new Date() } }, orderBy: { createdAt: "desc" },
    });
    if (!page) return "missing";
    if (scope.replyTo !== undefined && page.requestMessageId != null && scope.replyTo <= page.requestMessageId) return "handled";
    if (!(await staffAccess(scope))) return "denied";
    if (scope.replyTo !== undefined) {
      await prisma.shabnamPropertyPage.update({ where: { id: page.id }, data: { requestMessageId: scope.replyTo } });
    }
    const outcome = await deliverPage(scope, page, count, lang, cards);
    return outcome === "busy" ? "handled" : outcome;
  } finally {
    inFlight.delete(key);
  }
}

const MORE_CALLBACK = /^shp:more:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{1,4})$/u;

/** Кто нажал и в каком чате: личка — тот самый привязанный сотрудник; группа команды — любой привязанный активный. */
async function moreClickScope(query: TelegramCallbackQuery, page: PageRow): Promise<Scope | null> {
  const chat = query.message?.chat;
  if (!chat || !query.from?.id || String(chat.id) !== page.chatId) return null;
  const chatId = page.chatId;
  const threadId = page.threadId ?? undefined;
  if (chat.type === "private") {
    if (page.groupRegisteredAt || String(query.from.id) !== chatId) return null;
    const agent = await findAgentByTelegramChatId(chatId);
    return agent && agent.id === page.agentId ? { chatId, agentId: agent.id, threadId } : null;
  }
  if ((chat.type !== "group" && chat.type !== "supergroup") || !page.groupRegisteredAt) return null;
  const [agent, group] = await Promise.all([
    findAgentByTelegramUserId(String(query.from.id)),
    prisma.assistantTelegramGroup.findUnique({ where: { chatId }, select: { createdAt: true, contextEnabledAt: true } }),
  ]);
  // Группу подключили заново или память выключили и включили снова — прежние кнопки не оживают. Время включения
  // на момент выдачи лежит в ключе страницы (keyOf, пятый элемент).
  if (!agent || !group?.contextEnabledAt || group.createdAt.getTime() !== page.groupRegisteredAt.getTime()
    || group.contextEnabledAt.getTime() !== enabledAtOf(page.scopeKey)) return null;
  return {
    chatId, agentId: agent.id, telegramUserId: String(query.from.id), threadId,
    group: { registeredAt: group.createdAt, contextEnabledAt: group.contextEnabledAt, addressed: true },
  };
}

/**
 * Кнопка «Ещё» под карточками (callback shp:more:<страница>:<шаг>). Не протухает ни по времени, ни после перезапуска.
 * Права перепроверяются на каждую карточку; постороннему — только короткий ответ на нажатие.
 */
export async function handlePropertyMoreCallback(query: TelegramCallbackQuery): Promise<boolean> {
  if (!query.data?.startsWith("shp:")) return false;
  const answer = (text?: string) => answerCallbackQuery(query.id, text).catch(() => undefined);
  const match = MORE_CALLBACK.exec(query.data);
  if (!match) { await answer(); return true; }
  try {
    const page = await prisma.shabnamPropertyPage.findUnique({ where: { id: match[1] } });
    const lang: Language = page?.lang === "tg" ? "tg" : "ru";
    const w = MORE_TEXT[lang];
    if (!page) { await answer(w.lost); return true; }
    const scope = await moreClickScope(query, page);
    if (!scope || !(await staffAccess(scope))) { await answer(w.stranger); return true; }
    if (!(await isAiAssistantEnabled())) { await answer(w.off); return true; }
    if (page.step !== Number(match[2])) { await answer(w.stale); return true; }
    if (page.claimedAt && page.claimedAt.getTime() > Date.now() - CLAIM_STALE_MS) { await answer(w.busy); return true; }
    await answer();
    const mode = await propertyCardsMode();
    const outcome = await deliverPage(scope, page, mode.enabled ? page.portion : mode.count, lang,
      { enabled: mode.enabled, crmBase: process.env.CRM_PUBLIC_URL });
    const over = outcome === "empty" || outcome === "gone" || outcome === "partial";
    if (outcome === "handled" || over) {
      if (query.message?.message_id) await deleteBotMessage(page.chatId, query.message.message_id);
    }
    if (over || outcome === "unavailable") {
      const text = outcome === "unavailable" ? w.failed : propertyNoMoreText(outcome as "empty" | "gone" | "partial", lang);
      await sendNote(scope, text).catch(() => undefined);
    }
  } catch (error) {
    await logSystemError("telegram", `Кнопка «Ещё» под карточками объектов: ${describeError(error)}`);
    await answer(MORE_TEXT.ru.failed);
  }
  return true;
}
