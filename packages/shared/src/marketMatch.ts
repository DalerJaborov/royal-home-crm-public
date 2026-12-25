import { z } from "zod";

/**
 * РЫНОК: ПОДБОР С ПЛОЩАДОК ПОКУПАТЕЛЮ И ЦЕНЫ ПО СЕГМЕНТАМ (10.11.2026).
 *
 * Общий договор сервера и экранов: схемы входа (Zod) и формы ответа. Правило «порог 8» живёт на
 * сервере (lib/market/comps.ts, MIN_SAMPLE) и приходит сюда числом `minSample` в ответе —
 * экран его не дублирует.
 */

/** Сколько объявлений с площадок показываем в подборе покупателя за раз («лучшие»; дальше — «Показать ещё»). */
export const MARKET_BUYER_LISTINGS_MAX = 10;
/** Глубже этого «Показать ещё» не листает: подбор — не каталог площадки. */
export const MARKET_BUYER_LISTINGS_MAX_OFFSET = 190;

/**
 * УЗКИЙ ПОДБОР С ПЛОЩАДОК (владелец 17.11.2026: «лучшие 5–10 вместо сотен»). Пороги — настройки компании
 * (Настройки → Подбор → «Подбор с площадок»), здесь только значения по умолчанию: одно место и для сервера
 * (lib/market/buyerMatch.ts, loadMarketBuyerRules), и для экрана настроек.
 *  · freshDays — объявление, которое сбор не видел дольше, под клиентов не предлагается и в пуш не идёт;
 *  · budgetTolerancePct — цена в пределах ±N% бюджета (вилка «от–до» — от «от» минус N% до «до» плюс N%);
 *  · roomsTolerance — 0: комнат ровно столько, сколько просит клиент;
 *  · alertsPerDay — не больше стольких пушей агенту в сутки по Душанбе.
 */
export const MARKET_BUYER_RULE_DEFAULTS = {
  freshDays: 3,
  budgetTolerancePct: 10,
  roomsTolerance: 0,
  alertsPerDay: 3,
} as const;

/**
 * Объявление с площадки показываем покупателю, только если оно РАЗМЕЩЕНО не раньше стольких суток назад
 * (21.11.2026): по дате размещения на площадке, а если её нет — по дате, когда мы его нашли.
 * Не настройка компании: «свежесть» выше — про то, видел ли сбор объявление, а это про возраст самого объявления.
 */
export const MARKET_BUYER_PLACED_MAX_DAYS = 30;

/** Границы порогов: одни и те же у PATCH /settings и у полей на экране. */
export const MARKET_BUYER_RULE_LIMITS = {
  freshDays: { min: 1, max: 30 },
  budgetTolerancePct: { min: 0, max: 50 },
  roomsTolerance: { min: 0, max: 3 },
  alertsPerDay: { min: 1, max: 20 },
} as const;

export const marketBuyerListingsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(MARKET_BUYER_LISTINGS_MAX).default(MARKET_BUYER_LISTINGS_MAX),
    offset: z.coerce.number().int().min(0).max(MARKET_BUYER_LISTINGS_MAX_OFFSET).default(0),
  })
  .strict();
export type MarketBuyerListingsQuery = z.infer<typeof marketBuyerListingsQuerySchema>;

/**
 * Кто уже связывался с продавцом объявления (17.11.2026): номер взяли кнопкой «Показать номер» (PHONE) или
 * «Написать в WhatsApp» (WHATSAPP), либо продавца с Somon уже передали агенту поиском собственников (OWNER_LEAD).
 * Последняя отметка; номера здесь нет.
 */
export interface MarketListingContactInfo {
  action: "PHONE" | "WHATSAPP" | "OWNER_LEAD";
  agentName: string;
  /** Это сделал сам смотрящий агент. */
  byMe: boolean;
  at: string;
}

/** Отметка словами — одно место для экрана (ПК и телефон). */
export function marketContactText(c: MarketListingContactInfo, dateText: string): string {
  if (c.action === "OWNER_LEAD") return c.byMe ? `Этот продавец уже у вас (поиск собственников), ${dateText}` : `Продавца уже ведёт ${c.agentName} (поиск собственников), ${dateText}`;
  if (c.byMe) return `Вы уже ${c.action === "PHONE" ? "брали номер" : "писали в WhatsApp"}, ${dateText}`;
  return c.action === "PHONE" ? `Номер уже взят: ${c.agentName}, ${dateText}` : `Продавцу уже писали в WhatsApp: ${c.agentName}, ${dateText}`;
}

/** Сколько фото объявления отдаём в карточку клиента: хватит листать, и ответ остаётся лёгким. */
export const MARKET_LISTING_PHOTOS_MAX = 12;

export interface MarketBuyerListing {
  /** Идентификатор строки каталога: по нему подгружаются фото (быстрее, чем по адресу). */
  id: string;
  /** Домен площадки: "somon.tj", "paydo.tj"… */
  source: string;
  sourceUrl: string;
  title: string;
  priceTjs: number;
  pricePerSqmTjs: number | null;
  areaSqm: number | null;
  rooms: number | null;
  floor: number | null;
  totalFloors: number | null;
  districtName: string | null;
  /** Площадка район не назвала и мы его не вывели: строка идёт ниже и подписана «район не указан». */
  districtUnknown: boolean;
  /** Собственник или агентство/риелтор (агентства идут ниже собственников). */
  seller: "owner" | "agency";
  /** Цена за м² к типичной по району клиента, %: минус — дешевле. null — сравнивать не с чем. */
  vsMedianPercent: number | null;
  /** Короткая причина простыми словами одной строкой: почему объявление в списке (помощница, подсказки). */
  reason: string;
  /** Те же причины короткими метками для карточки: «Ваш район», «В бюджете», «На 12% дешевле типичной». */
  reasons: string[];
  /** Фото объявления: только https с двух известных хранилищ площадок (Somon, Paydo), до MARKET_LISTING_PHOTOS_MAX штук. Пусто — фото нет. */
  photos: string[];
  /** Сколько фото в объявлении всего (может быть больше, чем в `photos`). */
  photoCount: number;
  /** Ориентир из объявления («Славянский», «Садбарг»), если есть: район часто не назван. */
  landmark: string | null;
  /** Когда объявление опубликовано (если площадка отдаёт) иначе — когда мы его впервые увидели. */
  publishedAt: string;
  /** Когда сбор последний раз видел объявление на площадке. */
  lastSeenAt: string;
  /** Кто уже связывался с продавцом (null — никто): чтобы двое не звонили одному хозяину. */
  contact: MarketListingContactInfo | null;
}

/**
 * ТОЛЬКО СОБСТВЕННИКИ В ПОДБОРЕ (владелец 14.11.2026: «агентства и риелторов нам не надо»).
 * Риелтор: площадка пометила объявление агентством (isAgency) ИЛИ у того же продавца (площадка + id продавца)
 * `MARKET_REALTOR_MIN_LISTINGS` и больше активных объявлений продажи. Правило ОДНО и для карточки клиента, и для пуша
 * агенту, и для сервера, и для экрана. Объявление без id продавца по числу объявлений не проверить: его отсекает
 * только пометка агентства. Применяется только к подбору покупателю; медиана рынка и список «дороже рынка» агентства
 * учитывают (это цены рынка).
 */
export const MARKET_REALTOR_MIN_LISTINGS = 3;

/** Ключ продавца для подсчёта объявлений: площадка + id продавца на ней. */
export function marketSellerKey(source: string, sellerId: string): string {
  return `${source}|${sellerId}`;
}

/** Риелтор ли продавец объявления. `realtorSellerKeys` — ключи продавцов с MARKET_REALTOR_MIN_LISTINGS+ активных объявлений. */
export function isMarketRealtorListing(
  row: { isAgency?: boolean | null; source: string; sellerId?: string | null },
  realtorSellerKeys: ReadonlySet<string>
): boolean {
  if (row.isAgency) return true;
  return row.sellerId != null && row.sellerId !== "" && realtorSellerKeys.has(marketSellerKey(row.source, row.sellerId));
}

/** Сколько подходящих объявлений осталось после фильтра «только собственники» и сколько было до него. */
export interface MarketOwnersOnlyInfo {
  /** Фильтр включён в Настройках (Подбор). */
  enabled: boolean;
  kept: number;
  total: number;
  /** Сколько из `total` собственников (остальное — агентства, они идут ниже, когда не скрыты). */
  owners: number;
}

export type MarketBuyerListingsStatus = "ok" | "no_criteria" | "not_buyer" | "pending_acceptance";

/**
 * Рынок под запрос покупателя (14.11.2026): типичная цена объявлений в его районе и с его числом
 * комнат и во сколько раз бюджет отличается от неё. Считает сервер (lib/market/buyerMarket.ts), порог
 * `minSample` тот же, что у блока «Рынок» объекта: ниже него чисел нет вовсе.
 *  · ok — чисел достаточно;
 *  · insufficient — район и комнаты названы, но объявлений меньше порога (в `count` их число);
 *  · no_segment — района или числа комнат нет (или тип не квартира): сравнивать не с чем.
 */
export type MarketBuyerSummaryStatus = "ok" | "insufficient" | "no_segment";

export interface MarketBuyerSummary {
  status: MarketBuyerSummaryStatus;
  districtName: string | null;
  rooms: number | null;
  /** Число уникальных объявлений района и комнат (после склейки дублей). */
  count: number;
  minSample: number;
  medianPerSqmTjs: number | null;
  medianPriceTjs: number | null;
  /** Бюджет покупателя в сомони, с которым сравниваем (середина вилки или единственная граница). */
  budgetTjs: number | null;
  /** Бюджет к медианной цене, %: плюс — выше рынка, минус — ниже. null — нечего сравнивать. */
  budgetVsMedianPercent: number | null;
}

export interface MarketBuyerListingsResponse {
  status: MarketBuyerListingsStatus;
  /** Что из запроса покупателя реально применено к выборке — сервер говорит словами. */
  criteria: string[];
  /** Сколько подходящих объявлений нашлось (после склейки дублей между площадками). */
  total: number;
  /** true — подходящих больше предела выборки: total это «не меньше», экран пишет «из N+». */
  totalIsLowerBound: boolean;
  /** Бюджет, приведённый к сомони общим курсом, — чтобы экран не пересчитывал сам. */
  budgetMaxTjs: number | null;
  /** Медиана рынка по району и комнатам покупателя; null, когда сравнивать невозможно (нет желаний, не покупатель). */
  market: MarketBuyerSummary | null;
  /** Фильтр «только собственники» (null, когда подбор не считался). */
  ownersOnly: MarketOwnersOnlyInfo | null;
  /** С какой позиции отдан список (для «Показать ещё»). */
  offset: number;
  /** Порог свежести, суток: старше — не показываем (Настройки). */
  freshDays: number;
  /** В пожеланиях клиента нет района: подбор по всему городу, экран так и пишет. */
  clientDistrictMissing: boolean;
  listings: MarketBuyerListing[];
}

export const MARKET_SEGMENT_REPAIRS = ["SHELL", "WHITE", "PARTIAL", "RENOVATED", "DESIGNER"] as const;
export type MarketSegmentRepair = (typeof MARKET_SEGMENT_REPAIRS)[number];

/** Ремонт словами — одно место для сервера (подбор похожих) и экрана «цены по сегментам». */
export const MARKET_REPAIR_LABEL: Record<MarketSegmentRepair, string> = {
  SHELL: "коробка",
  WHITE: "предчистовая",
  PARTIAL: "средний ремонт",
  RENOVATED: "с ремонтом",
  DESIGNER: "дизайнерский",
};

export const marketSegmentsQuerySchema = z
  .object({
    city: z.string().trim().min(1).max(60).default("Душанбе"),
    districtName: z.string().trim().min(1).max(80).optional(),
    rooms: z.coerce.number().int().min(1).max(10).optional(),
    repair: z.enum(MARKET_SEGMENT_REPAIRS).optional(),
    /** new — новостройка, secondary — вторичка; без параметра — оба. */
    building: z.enum(["new", "secondary"]).optional(),
  })
  .strict();
export type MarketSegmentsQuery = z.infer<typeof marketSegmentsQuerySchema>;

export interface MarketSegmentStat {
  /** Стабильный ключ строки: район|комнаты|ремонт. */
  key: string;
  districtName: string;
  rooms: number;
  /** null — в объявлениях ремонт не указан: это отдельный сегмент, а не «любой». */
  repair: MarketSegmentRepair | null;
  /** Число УНИКАЛЬНЫХ объявлений (один объект на двух площадках считается раз). */
  count: number;
  /** false — меньше minSample: чисел нет, экран пишет «Данных мало». */
  enough: boolean;
  medianPerSqmTjs: number | null;
  /** Среднее УСЕЧЁННОЕ: без 10% самых дешёвых и 10% самых дорогих (то же для averagePriceTjs). */
  averagePerSqmTjs: number | null;
  medianPriceTjs: number | null;
  averagePriceTjs: number | null;
  /** Когда мы последний раз видели объявление этого сегмента. */
  freshestSeenAt: string;
  /** Сколько объявлений сегмента появилось за последние 7 дней. */
  newLast7Days: number;
}

/** Площадка, с которой давно нет свежих объявлений (сбор стоит): экран подписывает «данные Somon от …». */
export interface MarketStaleSource {
  source: string;
  /** Когда сбор последний раз видел хоть одно объявление этой площадки. */
  lastSeenAt: string;
}

export interface MarketSegmentsResponse {
  minSample: number;
  windowDays: number;
  city: string;
  /** Источники, по которым считали, с числом объявлений (до склейки дублей). */
  sources: { source: string; count: number }[];
  /** true — выборка упёрлась в предел: цифры по самым свежим объявлениям, а не по всем. */
  truncated: boolean;
  /** Площадки с устаревшими данными; пусто или нет поля: всё свежее. */
  staleSources?: MarketStaleSource[];
  segments: MarketSegmentStat[];
}

/** История медиан по сегменту (GET /market/history): ряд по дням, копится ночной записью с 14.11.2026. */
export const MARKET_HISTORY_DISTRICT_ALL = "*";
export const marketHistoryQuerySchema = z
  .object({
    city: z.string().trim().min(1).max(60).default("Душанбе"),
    /** Район; «*» (по умолчанию) — весь город. */
    districtName: z.string().trim().min(1).max(80).default(MARKET_HISTORY_DISTRICT_ALL),
    /** Комнаты; без параметра — любое число. */
    rooms: z.coerce.number().int().min(1).max(10).optional(),
    /** new — новостройка, secondary — вторичка; без параметра — любой дом. */
    building: z.enum(["new", "secondary"]).optional(),
    /** all — весь рынок, owners — только собственники. */
    audience: z.enum(["all", "owners"]).default("all"),
    /** Окно в сутках от сегодня (по Душанбе). */
    days: z.coerce.number().int().min(1).max(1095).default(90),
    /** Предел точек ряда (самые свежие сутки). */
    limit: z.coerce.number().int().min(1).max(1095).default(365),
  })
  .strict();
export type MarketHistoryQuery = z.infer<typeof marketHistoryQuerySchema>;

export interface MarketHistoryPoint {
  /** Сутки по Душанбе, ГГГГ-ММ-ДД. */
  day: string;
  /** Уникальных объявлений в выборке этих суток (всегда не меньше minSample). */
  count: number;
  medianPerSqmTjs: number | null;
  averagePerSqmTjs: number | null;
  medianPriceTjs: number | null;
  averagePriceTjs: number | null;
}

export interface MarketHistoryResponse {
  minSample: number;
  city: string;
  districtName: string;
  rooms: number | null;
  building: "new" | "secondary" | null;
  audience: "all" | "owners";
  points: MarketHistoryPoint[];
}

/** Наш объект в продаже, который дороже рынка (14.11.2026, GET /market/overpriced). */
export interface MarketOverpricedItem {
  propertyId: string;
  /** Номер карточки: ссылка /properties/{shortId}. */
  shortId: number;
  title: string;
  districtName: string;
  rooms: number;
  areaSqm: number;
  askingPriceTjs: number;
  /** Ориентир рынка: медианная цена за м² сегмента × площадь объекта. */
  estimatedPriceTjs: number;
  /** На сколько % цена объекта выше ориентира (всегда больше порога вердикта). */
  diffPercent: number;
  /** Сколько объявлений в сегменте, по которым считали. */
  sampleSize: number;
  /** Сегмент: район и комнаты, плюс ремонт, если считали по нему. */
  basis: string;
  /** Вердикт «suspect» (цена выше рынка больше чем на 25%): похоже на ошибку в карточке, а не на завышенную цену. */
  suspect?: boolean;
  /** Первое фото карточки (миниатюра) для карточки на экране «Рынок»; null — фото нет. */
  coverThumbUrl: string | null;
  /**
   * Кому уйдёт просьба о цене: ответственный агент, а если его нет, принимавший (assignedAgentId ?? intakeAgentId).
   * Это id агента, не личное поле: ответ кэшируется на всех, «мой ли это объект» экран решает сам по этому id.
   */
  reviewRecipientId: string | null;
}

export interface MarketOverpricedResponse {
  minSample: number;
  /** Порог вердикта, %: объект попадает в список, если выше ориентира больше чем на столько. */
  thresholdPercent: number;
  /** Сколько наших объектов в продаже сравнили с рынком и сколько из них без данных. */
  checked: number;
  withoutData: number;
  /** true — объектов больше предела выборки: список по самым свежим. */
  truncated: boolean;
  items: MarketOverpricedItem[];
}

/**
 * Ряды цены за м² для карточек сегментов (GET /market/history/segments, 06.12.2026): ОДИН запрос на страницу
 * вместо запроса на каждую карточку. Ряд копится по «район × комнаты × тип дома», ремонта в нём нет,
 * поэтому линия на карточке сегмента — по всем объявлениям района с этим числом комнат.
 */
export const marketHistorySegmentsQuerySchema = z
  .object({
    city: z.string().trim().min(1).max(60).default("Душанбе"),
    /** new — новостройка, secondary — вторичка; без параметра — любой дом. */
    building: z.enum(["new", "secondary"]).optional(),
    /** Окно в сутках от сегодня (по Душанбе). */
    days: z.coerce.number().int().min(7).max(180).default(90),
  })
  .strict();
export type MarketHistorySegmentsQuery = z.infer<typeof marketHistorySegmentsQuerySchema>;

/** Ключ ряда в ответе: «район|комнаты». Одно место на сервер и экран. */
export const marketSeriesKey = (districtName: string, rooms: number): string => `${districtName}|${rooms}`;

export interface MarketSeriesPoint {
  /** Сутки по Душанбе, ГГГГ-ММ-ДД. */
  day: string;
  /** Медиана цены за м² в сомони. */
  v: number;
}

export interface MarketHistorySegmentsResponse {
  city: string;
  building: "new" | "secondary" | null;
  days: number;
  /** true — строк истории больше предела выборки: в ответе самые свежие, старые края рядов обрезаны. */
  truncated: boolean;
  /** Старые сутки первыми; ряда нет — района с такими комнатами в истории ещё нет. */
  series: Record<string, MarketSeriesPoint[]>;
}

/** «Предложить снизить цену» (POST /market/overpriced/:propertyId/price-review). */
export const marketPriceReviewParamsSchema = z.object({ propertyId: z.string().trim().min(1).max(64) }).strict();

export interface MarketPriceReviewResponse {
  /** true — повтор за 24 часа: уведомление второй раз не отправляли. */
  alreadySent: boolean;
  /** false — агент отключил уведомления этого вида (или тихие часы): ничего не доставлено, отметку повтора не ставили. */
  delivered: boolean;
  /** Кому ушло (имя ответственного агента), чтобы кнопка могла написать «Отправлено …». */
  recipientName: string;
}
