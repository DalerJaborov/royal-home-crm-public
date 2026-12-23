import { hidePhonesCompletely } from "./phoneTextMask.js";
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

function money(max: number | null, min: number | null): string | null {
  if (max) return `до ${fmt(max)}`;
  if (min) return `от ${fmt(min)}`;
  return null;
}

/** Сумма словами клиента из памяти оператора («650000», «650 тыс», «$55 000», «1,2 млн») — коротко или null. */
function amountWords(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const flat = value.replace(/(\d)[\s\u00a0](?=\d{3}(\D|$))/g, "$1");
  const m = /(\d+(?:[.,]\d+)?)\s*(млн|mln|тыс|k|к(?![а-яё]))?/iu.exec(flat);
  if (!m) return null;
  const base = Number(m[1]!.replace(",", "."));
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = (m[2] ?? "").toLowerCase();
  const n = unit === "млн" || unit === "mln" ? base * 1_000_000 : unit ? base * 1000 : base;
  return `${fmt(n)}${/\$|долл|usd|dollar/iu.test(value) ? " $" : ""}`;
}

interface OperatorMemory {
  role: string | null;
  rooms: number | null;
  district: string | null;
  place: string | null;
  budget: string | null;
  price: string | null;
}

/** Память оператора (`leadOnlyPending`, версия 2) без срока годности и без строгой схемы: только то, что нужно подписи. */
function readOperator(raw: unknown): OperatorMemory | null {
  if (!raw || typeof raw !== "object" || Reflect.get(raw, "version") !== 2) return null;
  const details = Reflect.get(raw, "details");
  const d = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  const role = text(Reflect.get(raw, "role"));
  return {
    role: role && role !== "unknown" ? role : null,
    rooms: roomsOf(d.rooms),
    district: text(d.district, 30),
    place: text(Reflect.get(raw, "place"), 30),
    budget: amountWords(d.budget),
    price: amountWords(d.price),
  };
}

function propertyTitle(p: ChatInterestProperty): ChatInterest {
  const land = p.type === "LAND";
  const rooms = !land && p.rooms ? `${p.rooms}к` : null;
  // Ориентир пишут агенты руками — номер собственника туда тоже попадает: закрываем целиком (сторож audit:property-text-mask).
  const where = text(p.landmark ? hidePhonesCompletely(p.landmark) : null, 30) ?? text(p.districtName, 30);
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
  const op = readOperator(input.operator);

  // Объект разговора называет чат точнее всего, но только покупателю: у продавца свой объект, у соискателя — работа.
  // Покупатель «вообще» (роль buyer) с собственными пожеланиями — по пожеланиям: объект мог быть лишь поводом написать.
  if (input.property && (!op?.role || op.role === "buyer_property" || (op.role === "buyer" && !op.rooms && !op.district))) {
    return propertyTitle(input.property);
  }

  const rooms = op?.rooms ?? num(draft?.rooms) ?? num(fact(input.facts, "rooms"));
  const district = op?.district ?? text(draft?.districtName) ?? text(fact(input.facts, "districtName") ?? fact(input.facts, "district"));
  // Место вне Душанбе словами клиента («Хисор»): когда района нет.
  const where = district ?? op?.place ?? null;
  const type = (text(draft?.type) ?? text(fact(input.facts, "type")) ?? "").toLowerCase();
  const max = num(draft?.budgetMax) ?? num(fact(input.facts, "budgetMax"));
  const min = num(draft?.budgetMin) ?? num(fact(input.facts, "budgetMin"));

  const intent = typeof draft?.intent === "string" ? draft.intent : null;
  const kind: ChatInterest["kind"] =
    (op?.role ? OPERATOR_KIND[op.role] ?? null : null) ??
    (intent === "buy" || intent === "rent" || intent === "sell" || intent === "job" ? intent : CATEGORY_KIND[input.category ?? ""] ?? null);

  const land = /участ|земл|замин/.test(type);
  const house = !land && /(^|\s)дом|ҳавлӣ|хавли|house/.test(type);
  const object = land ? "участок" : house ? "дом" : rooms ? `${Math.round(rooms)}к` : null;
  const parts = [object, where].filter((p): p is string => !!p);
  const badge = land ? "Уч." : rooms ? `${Math.round(rooms)}к` : null;
  const opBudget = kind === "sell" ? op?.price ?? null : op?.budget ? `до ${op.budget}` : null;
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
  // Только место без объекта: «Продаёт · Хисор», а не «Продаёт Хисор».
  const raw = !role ? parts.join(" · ") : object ? `${role} ${parts.join(" · ")}` : `${role} · ${parts.join(" · ")}`;
  return { title: raw.charAt(0).toUpperCase() + raw.slice(1), budget, badge, kind };
}
