import { hidePhonesCompletely, textHasPhone } from "./phoneTextMask.js";
import type { ContactFacts } from "@royal-home/shared";

/**
 * ИМЯ БЕЗЫМЯННОГО ЧАТА ПО ИНТЕРЕСУ (владелец 26.11.2026): у многих переписок нет имени («Без имени»), но бот уже
 * знает, что человеку нужно. Список называет такой чат по этому: «Ищет 2к · Шохмансур», «Продаёт 3к · Сино»,
 * а бюджет («до 650 тыс.») идёт отдельной подписью и кружком «2к» вместо буквы.
 *
 * ПАМЯТЬ ОПЕРАТОРА (владелец 24.12.2026, «почему чаты приходят без имени»): с ноября бот пишет собранное не в
 * `leadDraft`, а в `BotConversation.leadOnlyPending` (роль, детали, место вне зоны, объект разговора). Подпись читала
 * только старое поле, и у 549 из 908 безымянных чатов за месяц было что показать, но список писал «Без имени».
 * Теперь источники по старшинству: объект разговора («Спрашивает №256 · 2к · Сино»), память оператора, `leadDraft`,
 * факты досье. Память читается без срока годности: подпись — про то, о чём человек писал, а не про текущий ход бота.
 *
 * Второго механизма имён нет: настоящее имя (карточка клиента, имя из профиля канала) всегда главнее, а это запасное
 * название показывается, только когда имени нет вовсе (lib/chatTitle.ts).
 */
export interface ChatInterest {
  /** «Ищет 2к · Шохмансур» — подставляется вместо «Без имени». */
  title: string;
  /** «до 650 тыс.» — отдельной подписью; null, если бюджета нет. */
  budget: string | null;
  /** «2к» или «Уч.» — для кружка вместо буквы; null, если нечего сказать коротко. */
  badge: string | null;
  /** Кто пишет: покупает, продаёт и т. д. — для значка в кружке. */
  kind: "buy" | "rent" | "sell" | "job" | null;
}

interface DraftLike {
  intent?: unknown;
  budgetMin?: unknown;
  budgetMax?: unknown;
  districtName?: unknown;
  type?: unknown;
  rooms?: unknown;
}

/**
 * Объект разговора, уже проверенный на право зрителя (lib/chatTitle.ts берёт только объекты не из Корзины).
 * Ни продавца, ни его телефона, ни точного адреса здесь нет: номер, комнаты, ориентир, иначе район.
 */
export interface ChatInterestProperty {
  shortId: number;
  rooms: number | null;
  landmark: string | null;
  districtName: string | null;
  type: string | null;
}

const CATEGORY_KIND: Record<string, ChatInterest["kind"]> = { BUYER: "buy", SELLER: "sell", JOB: "job" };
const OPERATOR_KIND: Record<string, ChatInterest["kind"]> = { buyer: "buy", buyer_property: "buy", seller: "sell", rent: "rent", job: "job" };

function num(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

function text(value: unknown, max = 40): string | null {
  return typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, max) : null;
}

/**
 * Место словами клиента или модели (район, «Хисор», ориентир): с номером внутри — не подпись (ревью 24.12.2026: «тел 93 123
 * 45 67» в месте уходил в название чата мимо права на телефон). Номер не прячем внутри, а выкидываем место целиком.
 */
function placeText(value: unknown, max = 30): string | null {
  const t = text(value, max);
  return t && !textHasPhone(t) ? t : null;
}

/** Больше этого бюджет или цена не бывают: «931234567» — это номер, а не «до 931235 тыс.» (ревью 24.12.2026). */
const AMOUNT_LIMIT = 50_000_000;
const sane = (n: number | null) => (n && n <= AMOUNT_LIMIT ? n : null);

/** «2», «2-комнатная», «2к»: первая отдельная цифра 1–9 — комнаты. Словами («двушка») не разбираем. */
function roomsOf(value: unknown): number | null {
  if (typeof value === "number") return value >= 1 && value <= 9 ? Math.round(value) : null;
  const m = typeof value === "string" ? /(^|\D)([1-9])(?!\d)/.exec(value) : null;
  return m ? Number(m[2]) : null;
}

/** Факт досье по ключу: `facts.buyer.rooms.v`. Продавец хранит район и комнаты в своём разделе. */
function fact(facts: ContactFacts | null | undefined, key: string): unknown {
  return facts?.buyer?.[key]?.v ?? facts?.seller?.[key]?.v;
}

const fmt = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)} тыс.` : String(Math.round(n)));

function money(rawMax: number | null, rawMin: number | null): string | null {
  const max = sane(rawMax);
  const min = sane(rawMin);
  if (max) return `до ${fmt(max)}`;
  if (min) return `от ${fmt(min)}`;
  return null;
}

/** Число и единица из слов клиента: «650 тыс», «1,2 млн», «1 миллион», «600 ҳазор», «55k». */
const AMOUNT_RE = /(\d+(?:[.,]\d+)?)\s*(млн|миллион[а-я]*|mln|million|тыс[а-я]*\.?|ҳазор|хазор|hazor|k(?![a-z])|к(?![а-яёҳқғӯӣҷ]))?/giu;
/** Между двумя числами диапазона: «500-700», «500 – 700», «от 500 до 700», «500 то 700». */
const RANGE_GAP = /^\s*(?:-|–|—|до|то|to|\.\.\.?)\s*$/iu;
const unitFactor = (unit: string | undefined): number | null =>
  !unit ? null : /^(млн|миллион|mln|million)/iu.test(unit) ? 1_000_000 : 1000;

/**
 * Сумма словами клиента из памяти оператора — коротко, или null, если разобрать УВЕРЕННО нельзя (ревью 24.12.2026, п. 4:
 * «от 500 до 700 тыс» давало «до 500», «600 ҳазор» и «1 миллион» — «до 600» и «до 1»). Факт уходит в досье, а досье читают
 * старый бот и телефонный робот: лучше не написать ничего, чем написать неправду.
 *  - одно число или диапазон из двух («500-700 тыс», «от 500 до 700 тыс»: единица последнего числа — на оба);
 *  - число меньше тысячи без единицы и без валюты («500», «500-700») — неизвестно, сомони это или тысячи: null;
 *  - три числа и больше, два числа без связки «до/-», диапазон наоборот, больше предела (номер телефона) — null.
 */
function amountWords(value: unknown): { text: string; bound: "range" | "min" | "max" | "unclear" } | null {
  if (typeof value !== "string") return null;
  const flat = value.replace(/(\d)[\s\u00a0](?=\d{3}(\D|$))/g, "$1");
  const found = [...flat.matchAll(AMOUNT_RE)];
  if (found.length === 0 || found.length > 2) return null;
  const dollars = /\$|долл|usd|dollar/iu.test(value);
  const units = found.map(m => unitFactor(m[2]));
  if (found.length === 2) {
    const gap = flat.slice(found[0]!.index! + found[0]![0].length, found[1]!.index!);
    if (!RANGE_GAP.test(gap)) return null;
    units[0] ??= units[1]!;
    units[1] ??= units[0];
  }
  const amounts: number[] = [];
  for (const [i, m] of found.entries()) {
    const base = Number(m[1]!.replace(",", "."));
    if (!Number.isFinite(base) || base <= 0) return null;
    const n = base * (units[i] ?? 1);
    if (!units[i] && !dollars && n < 1000) return null;
    if (!sane(n)) return null;
    amounts.push(n);
  }
  const cur = dollars ? " $" : "";
  if (amounts.length === 1) return { text: `${fmt(amounts[0]!)}${cur}`, bound: singleBound(flat, found[0]!) };
  if (amounts[0]! >= amounts[1]!) return null;
  return { text: `от ${fmt(amounts[0]!)} до ${fmt(amounts[1]!)}${cur}`, bound: "range" };
}

/**
 * Одно число: потолок или нижняя граница? «От 500 тыс» и «больше 500» — это «от», а не «до» (ревью 24.12.2026).
 * Таджикские «аз», «зиёд», «кам», «боло» без второго числа читаются и так и так («аз 500 ҳазор зиёд не» — не больше) — не пишем.
 */
function singleBound(flat: string, found: RegExpMatchArray): "min" | "max" | "unclear" {
  const before = flat.slice(0, found.index).toLowerCase();
  const after = flat.slice(found.index! + found[0].length).toLowerCase();
  if (/(?:^|[^а-яёҳқғӯӣҷ])(?:аз|зиёд|кам|боло)(?![а-яёҳқғӯӣҷ])/u.test(`${before} | ${after}`)) return "unclear";
  if (/не\s+(?:больше|более|выше|дороже)(?:\s+чем)?\s*$/u.test(before)) return "max";
  if (/(?:^|[^а-яё])(?:от|больше|более|выше|дороже|свыше|минимум|не\s+(?:меньше|менее|ниже|дешевле))(?:\s+чем)?\s*$/u.test(before)) return "min";
  if (/^\s*[^\d,.;]{0,12}?(?:\+|и\s+(?:больше|более|выше|дороже)|минимум)/u.test(after)) return "min";
  return "max";
}

/** Бюджет покупателя словами: одно число — «до X» (потолок) или «от X», диапазон — как сказал, неясно — ничего. */
function buyerBudget(amount: ReturnType<typeof amountWords>): string | null {
  if (!amount || amount.bound === "unclear") return null;
  return amount.bound === "range" ? amount.text : `${amount.bound === "min" ? "от" : "до"} ${amount.text}`;
}

export interface OperatorMemory {
  role: string | null;
  /** Роль словами старого черновика: buy / sell / rent / job; null — роль не ясна. */
  intent: "buy" | "rent" | "sell" | "job" | null;
  rooms: number | null;
  district: string | null;
  place: string | null;
  /** Бюджет покупателя словами, готовой фразой («до 650 тыс.», «от 500 тыс. до 700 тыс.»); не разобрали уверенно — null. */
  budget: string | null;
  /** Цена продавца словами («55 тыс. $»); не разобрали уверенно — null. */
  price: string | null;
}

/**
 * Память оператора (`leadOnlyPending`, версия 2) без срока годности и без строгой схемы: только то, что нужно подписи и
 * досье (lib/contactProfileMemory.ts, `rememberChatMemory`). Одна дверь чтения: правила места без номера, комнат и суммы
 * словами клиента общие для подписи чата и досье. Номер телефона сюда не проходит (placeText, предел суммы).
 */
export function readOperatorMemory(raw: unknown): OperatorMemory | null {
  if (!raw || typeof raw !== "object" || Reflect.get(raw, "version") !== 2) return null;
  const details = Reflect.get(raw, "details");
  const d = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  const role = text(Reflect.get(raw, "role"));
  const known = role && role !== "unknown" ? role : null;
  return {
    role: known,
    intent: known ? OPERATOR_KIND[known] ?? null : null,
    rooms: roomsOf(d.rooms),
    district: placeText(d.district),
    place: placeText(Reflect.get(raw, "place")),
    budget: buyerBudget(amountWords(d.budget)),
    price: amountWords(d.price)?.text ?? null,
  };
}

/** Ориентир в названии чата не длиннее этого: длинный («напротив школы №45, рядом с рынком») уступает району (24.12.2026). */
const LANDMARK_MAX = 24;

function propertyTitle(p: ChatInterestProperty): ChatInterest {
  const land = p.type === "LAND";
  const rooms = !land && p.rooms ? `${p.rooms}к` : null;
  // Ориентир пишут агенты руками — номер собственника туда тоже попадает: закрываем целиком (сторож audit:property-text-mask).
  // Ориентир с номером внутри не показываем вовсе (маска оставила бы «тел ***» в названии чата).
  const landmark = p.landmark ? hidePhonesCompletely(p.landmark) : null;
  const shortLandmark = landmark && landmark === p.landmark && landmark.trim().length <= LANDMARK_MAX ? placeText(landmark) : null;
  const where = shortLandmark ?? placeText(p.districtName);
  const title = [`Спрашивает №${p.shortId}`, land ? "участок" : p.type === "HOUSE" ? "дом" : rooms, where].filter(Boolean).join(" · ");
  return { title, budget: null, badge: land ? "Уч." : rooms, kind: "buy" };
}

export function buildChatInterest(input: {
  draft?: DraftLike | null;
  category?: string | null;
  facts?: ContactFacts | null;
  /** Сырое `BotConversation.leadOnlyPending`. */
  operator?: unknown;
  /** Объект разговора (память оператора, фокус, реклама объекта), уже отфильтрованный по праву зрителя. */
  property?: ChatInterestProperty | null;
}): ChatInterest | null {
  const draft = input.draft && typeof input.draft === "object" ? input.draft : null;
  const op = readOperatorMemory(input.operator);
  const intent = typeof draft?.intent === "string" ? draft.intent : null;
  const kind: ChatInterest["kind"] =
    op?.intent ??
    (intent === "buy" || intent === "rent" || intent === "sell" || intent === "job" ? intent : CATEGORY_KIND[input.category ?? ""] ?? null);

  // Объект разговора называет чат точнее всего, но только покупателю: у продавца свой объект, у соискателя — работа
  // (ревью 24.12.2026: «Спрашивает №…» стояло у продавца по черновику и категории досье, не только по памяти оператора).
  // Покупатель «вообще» (роль buyer) с собственными пожеланиями — по пожеланиям: объект мог быть лишь поводом написать.
  if (input.property && kind !== "sell" && kind !== "job" && (!op?.role || op.role === "buyer_property" || (op.role === "buyer" && !op.rooms && !op.district))) {
    return propertyTitle(input.property);
  }

  const rooms = op?.rooms ?? num(draft?.rooms) ?? num(fact(input.facts, "rooms"));
  const district = op?.district ?? placeText(draft?.districtName) ?? placeText(fact(input.facts, "districtName") ?? fact(input.facts, "district"));
  // Место вне Душанбе словами клиента («Хисор»): когда района нет.
  const where = district ?? op?.place ?? null;
  const type = (text(draft?.type) ?? text(fact(input.facts, "type")) ?? "").toLowerCase();
  const max = num(draft?.budgetMax) ?? num(fact(input.facts, "budgetMax"));
  const min = num(draft?.budgetMin) ?? num(fact(input.facts, "budgetMin"));

  const land = /участ|земл|замин/.test(type);
  const house = !land && /(^|\s)дом|ҳавлӣ|хавли|house/.test(type);
  const object = land ? "участок" : house ? "дом" : rooms ? `${Math.round(rooms)}к` : null;
  const parts = [object, where].filter((p): p is string => !!p);
  const badge = land ? "Уч." : rooms ? `${Math.round(rooms)}к` : null;
  const opBudget = kind === "sell" ? op?.price ?? null : op?.budget ?? null;
  const budget = opBudget ?? money(max, min);

  if (kind === "job") return { title: "Ищет работу", budget: null, badge: null, kind };
  if (kind === "rent") return { title: ["Ищет аренду", ...parts].join(" · "), budget, badge, kind };
  if (parts.length === 0) {
    // Про сам объект ничего нет — называем по роли, если она ясна. Иначе имени по интересу нет вовсе.
    if (kind === "buy") return { title: "Покупатель", budget, badge, kind };
    if (kind === "sell") return { title: "Продавец", budget, badge, kind };
    return null;
  }
  const role = kind === "buy" ? "Ищет" : kind === "sell" ? "Продаёт" : "";
  // Одно место без роли и без объекта («Вахдат», «Россия») читается как имя человека, а не как интерес: не подпись (24.12.2026).
  if (!role && !object) return null;
  // Только место без объекта: «Продаёт · Хисор», а не «Продаёт Хисор».
  const raw = !role ? parts.join(" · ") : object ? `${role} ${parts.join(" · ")}` : `${role} · ${parts.join(" · ")}`;
  return { title: raw.charAt(0).toUpperCase() + raw.slice(1), budget, badge, kind };
}
