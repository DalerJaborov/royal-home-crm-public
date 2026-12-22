import { createHash } from "node:crypto";
import { customerPropertyFactsSchema, customerPropertyCharacteristicsSchema, customerPropertyCharacteristicLines, customerPropertyAvailabilityLine,
  customerShownPropertyPrice, propertyPriceImplausible, type CustomerPropertyFacts, type CustomerPropertyFactKind } from "@royal-home/shared";
import { prisma, type TxClient } from "../db.js";
import { BOT_OFFER_SELECT, botMayOffer, botPublicVisibility, botOfferLink, type BotOfferFields } from "./propertyMatch.js";
import { safeCustomerPropertyLink } from "./customerPropertyUrls.js";
import { logSystemError } from "./systemError.js";

export const CUSTOMER_PROPERTY_CHARACTERISTICS_SELECT = {
  type: true, rooms: true, areaSqm: true, landAreaSotka: true, floor: true, totalFloors: true, condition: true, marketType: true, stage: true,
} as const;
const select = {
  ...BOT_OFFER_SELECT, id: true, shortId: true, price: true, currency: true, updatedAt: true,
  ...CUSTOMER_PROPERTY_CHARACTERISTICS_SELECT,
  district: { select: { name: true, city: true } },
} as const;
interface PublicFactsRow extends BotOfferFields {
  id: string; shortId: number; price: { toString(): string } | string;
  currency: string; updatedAt: Date; siteListingId: number | null;
  district: { name: string; city: string } | null;
  type?: string; rooms?: number | null; areaSqm?: { toString(): string } | string | null;
  landAreaSotka?: { toString(): string } | string | null; floor?: number | null; totalFloors?: number | null;
  condition?: string | null; marketType?: string | null; stage?: string | null;
}

/** No owner, house/apartment, private notes or inferred developer are selected. */
export function projectCustomerPropertyFacts(row: PublicFactsRow, channel: string): CustomerPropertyFacts | null {
  if (row.status === "SOLD") {
    if (!botPublicVisibility(row)) return null;
    // Build from status/identity alone. Do not parse or hash the old price,
    // address, dimensions or sales URL before discarding them.
    const values = { propertyId: row.id, shortId: row.shortId, availability: "SOLD" as const,
      price: null, currency: row.currency, publicAddress: null, addressPolicy: "district_city_only" as const,
      builder: null, publicLink: null };
    const signature = createHash("sha256").update(JSON.stringify({ ...values,
      publishedOnSite: row.publishedOnSite, publishedChannels: [...row.publishedChannels].sort() })).digest("hex");
    const parsed = customerPropertyFactsSchema.safeParse({ ...values, signature, updatedAt: row.updatedAt.toISOString() });
    return parsed.success ? parsed.data : null;
  }
  if (!botMayOffer(row)) return null;
  const amount = row.price.toString();
  const publicAddress = row.district ? [...new Set([row.district.name.trim(), row.district.city.trim()].filter(Boolean))].join(", ") || null : null;
  const link = botOfferLink(row, channel === "WEBSITE" ? "site" : "instagram");
  const publicLink = link ? safeCustomerPropertyLink(link) : null;
  const characteristics = row.type ? customerPropertyCharacteristicsSchema.parse({ type: row.type,
    rooms: row.rooms && row.rooms > 0 ? row.rooms : null,
    areaSqm: row.areaSqm && Number(row.areaSqm.toString()) > 0 ? row.areaSqm.toString() : null,
    landAreaSotka: row.landAreaSotka && Number(row.landAreaSotka.toString()) > 0 ? row.landAreaSotka.toString() : null,
    floor: row.floor ?? null, totalFloors: row.totalFloors && row.totalFloors > 0 ? row.totalFloors : null, condition: row.condition ?? null,
    marketType: row.marketType ?? null, stage: row.stage ?? null }) : undefined;
  // Цена, похожая на цену за м² или опечатку (№236: 6 500 за 59 м²), клиенту не называется: «цену уточнит агент»
  // (аудит личек 09.12.2026, класс 2; правило и пороги — @royal-home/shared propertyPriceImplausible).
  const shown = customerShownPropertyPrice({ type: row.type ?? null, price: amount, currency: row.currency, areaSqm: row.areaSqm?.toString() ?? null });
  const values = {
    propertyId: row.id, shortId: row.shortId,
    price: /^\d{1,14}(?:\.\d{1,2})?$/.test(amount) && shown !== null ? amount : null,
    currency: row.currency, availability: row.status, publicAddress,
    addressPolicy: "district_city_only" as const, builder: null, publicLink,
    ...(characteristics ? { characteristics } : {}),
  };
  // Signature covers public facts and publication predicates, not unrelated
  // private edits/updatedAt alone. It changes when offerability changes too.
  const signature = createHash("sha256").update(JSON.stringify({ ...values,
    publishedOnSite: row.publishedOnSite, publishedChannels: [...row.publishedChannels].sort(),
  })).digest("hex");
  const parsed = customerPropertyFactsSchema.safeParse({ ...values, updatedAt: row.updatedAt.toISOString(), signature });
  return parsed.success ? parsed.data : null;
}

export async function readCustomerPropertyFacts(propertyId: string, channel: string, db: Pick<TxClient, "property"> = prisma): Promise<CustomerPropertyFacts | null> {
  const row = await db.property.findUnique({ where: { id: propertyId }, select });
  if (row && row.status !== "SOLD") noteImplausiblePrice(row);
  return row ? projectCustomerPropertyFacts(row, channel) : null;
}

/**
 * Сомнительная цена — человек узнаёт раз в сутки на объект (журнал ошибок, dedupKey на объект): бот цену скрыл, а исправить
 * карточку может только агент или руководство. Не бросает и не ждёт записи.
 */
function noteImplausiblePrice(row: { id: string; shortId: number; price: { toString(): string } | string; currency: string;
  type?: string; areaSqm?: { toString(): string } | string | null }): void {
  const reason = propertyPriceImplausible({ type: row.type ?? null, price: row.price.toString(), currency: row.currency,
    areaSqm: row.areaSqm?.toString() ?? null });
  if (!reason) return;
  const why = reason === "PER_SQM" ? "похожа на цену за квадратный метр" : reason === "TOO_HIGH" ? "слишком велика для такой площади (лишний ноль?)"
    : reason === "CURRENCY" ? "похоже, перепутана валюта" : "слишком мала для объекта";
  const now = Date.now();
  const last = implausibleNotedAt.get(row.id);
  if (last !== undefined && now - last < IMPLAUSIBLE_NOTE_WINDOW_MS) return;
  if (implausibleNotedAt.size >= 5000) implausibleNotedAt.clear();
  implausibleNotedAt.set(row.id, now);
  void logSystemError("ai", `Цена объекта №${row.shortId} ${why}: бот её клиентам не называет и говорит «цену уточнит специалист». ` +
    "Проверьте цену и валюту в карточке объекта.", { dedupKey: `property-price-implausible:${row.id}`, dedupWindowMs: IMPLAUSIBLE_NOTE_WINDOW_MS })
    .catch(() => undefined);
}
/**
 * Раз в сутки на объект (ревью 09.12.2026): карточку читают на каждом ходе бота, и без памяти процесса каждое чтение шло
 * запросом в журнал ошибок (окно журнала по умолчанию 10 минут). Память процесса гасит повтор без базы, окно журнала в сутки —
 * повтор из второго процесса (worker) и после перезапуска.
 */
const IMPLAUSIBLE_NOTE_WINDOW_MS = 24 * 60 * 60 * 1000;
const implausibleNotedAt = new Map<string, number>();
/** Только для тестов: забыть, о каких объектах уже сообщали. */
export function resetImplausiblePriceNotesForTests(): void { implausibleNotedAt.clear(); }

function priceText(facts: CustomerPropertyFacts, language: "ru" | "tg"): string | null {
  if (!facts.price) return null;
  // Preserve exact decimal digits and stored currency; no guessed FX rate.
  const [integer, fraction] = facts.price.split(".");
  return `${integer.replace(/\B(?=(\d{3})+(?!\d))/g, " ")}${fraction ? `,${fraction}` : ""} ${facts.currency === "USD" ? "USD" : language === "tg" ? "сомонӣ" : "сомони"}`;
}
export function renderCustomerPropertyFacts(facts: CustomerPropertyFacts, kinds: readonly CustomerPropertyFactKind[], language: "ru" | "tg"): string {
  if (facts.availability === "SOLD") return customerPropertyAvailabilityLine(facts, language);
  const lines: string[] = [];
  const price = priceText(facts, language);
  for (const kind of [...new Set(kinds)]) {
    if (kind === "price") lines.push(language === "tg"
      // Цены нет или она сомнительна (класс 2, 09.12.2026): «уточнит агент», а не «не указана» (цена в карточке может быть).
      ? price ? `Нархи объект №${facts.shortId}: ${price}.` : `Нархи аниқи объекти №${facts.shortId}-ро мутахассис мегӯяд.`
      : price ? `Цена объекта №${facts.shortId}: ${price}.` : `Точную цену объекта №${facts.shortId} уточнит специалист.`);
    if (kind === "address") lines.push(language === "tg"
      ? facts.publicAddress ? `Ҷойгиршавӣ: ${facts.publicAddress}.` : "Ҷойгиршавӣ дар карточка нишон дода нашудааст."
      : facts.publicAddress ? `Расположение: ${facts.publicAddress}.` : "Расположение в карточке не указано.");
    if (kind === "builder") lines.push(language === "tg"
      ? "Дар карточка маълумоти тасдиқшуда дар бораи сохтмончӣ нест."
      : "В карточке нет подтверждённых данных о застройщике.");
    if (kind === "characteristics") lines.push(...customerPropertyCharacteristicLines(facts.characteristics, language));
    if (kind === "availability") lines.push(customerPropertyAvailabilityLine(facts, language));
  }
  if (facts.availability === "RESERVED" && !kinds.includes("availability")) lines.push(language === "tg" ? "Объект ҳоло дар брон аст." : "Объект сейчас в брони.");
  return lines.join("\n");
}

export function renderMissingCustomerProperty(status: "ambiguous" | "missing" | "denied" | "pending", language: "ru" | "tg"): string {
  if (status === "ambiguous") return language === "tg"
    ? "Шумо кадом объектро дар назар доред? Рақами объект ё пайвандашро фиристед."
    : "Какой объект вы имеете в виду? Пришлите его номер или ссылку.";
  return language === "tg" ? "Объектро дақиқ муайян карда натавонистам. Рақами объект ё пайвандашро фиристед."
    : "Не удалось точно определить объект. Пришлите его номер или ссылку.";
}
