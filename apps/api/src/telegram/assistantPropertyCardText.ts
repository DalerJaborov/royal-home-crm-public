import { formatPropertyCode, marketSideOf, propertyHasCondition, propertyHasMarket, PROPERTY_TYPE_LABELS } from "@royal-home/shared";
import type { Prisma } from "../generated/prisma/client.js";
import { maskAssistantContacts } from "../lib/assistantContacts.js";
import { assistantInstagramLink, escapeHtml } from "./assistantReply.js";

/**
 * ОДИН ВЫВОД КАРТОЧКИ ОБЪЕКТА ДЛЯ СОТРУДНИКОВ В TELEGRAM (владелец 29.11.2026: «красиво, как карточки»).
 *
 * Подпись строится здесь и больше нигде: альбом из фото (прежний вид, рубильник
 * shabnamPropertyCardsEnabled выключен) и отдельная карточка (вид «card») отличаются только раскладкой строк,
 * факты и правила чистки текста одни. Телефон собственника и любые контакты сюда не попадают:
 * в выборке полей `ownerContact` нет вовсе, свободный текст (адрес, ориентир, имя агента) проходит
 * `cardField` (маска контактов, ссылки и упоминания вырезаны). Право на телефон решает lib/ownerContact.ts
 * (`stripOwnerContact`, право properties.viewOwners) — карточка его не показывает никому и ни в каком чате.
 */
const MAX_TELEGRAM_USER_ID = 2 ** 52 - 1;
const agentSelect = { fullName: true, isActive: true, telegramUserId: true, telegramChatId: true } as const;
export const propertySelect = {
  id: true,
  shortId: true, type: true, rooms: true, areaSqm: true, landAreaSotka: true, price: true, currency: true,
  floor: true, totalFloors: true, address: true, landmark: true, stage: true, condition: true, marketType: true, status: true, instagramUrl: true,
  district: { select: { name: true, nameTj: true, city: true } },
  assignedAgent: { select: agentSelect }, intakeAgent: { select: agentSelect },
  photos: { orderBy: [{ order: "asc" }, { id: "asc" }], select: { url: true }, take: 24 },
} as const satisfies Prisma.PropertySelect;
export type CardProperty = Prisma.PropertyGetPayload<{ select: typeof propertySelect }>;
export type CardLanguage = "ru" | "tg";
/** album — прежний вид (подпись первого фото альбома); card — отдельная карточка с кнопками. */
export type CardVariant = "album" | "card";

const words = {
  ru: {
    type: PROPERTY_TYPE_LABELS,
    condition: { NEEDS_REPAIR: "требует ремонта", GOOD: "хорошее состояние", EXCELLENT: "отличное состояние", NEW_BUILDING: "" },
    stage: { FOUNDATION: "котлован", SHELL: "коробка, без отделки", UNDER_CONSTRUCTION: "строится",
      ROUGH_FINISH: "черновая отделка", BUILT: "построен" },
    market: { NEW: "Новостройка", SECONDARY: "Вторичка" },
    status: { PENDING_REVIEW: "На проверке", AWAITING_PHOTOS: "Ждёт фото", AWAITING_VIDEO: "Ждёт видео",
      EDITING: "На монтаже", AVAILABLE: "", RESERVED: "В брони", SOLD: "Продан", WITHDRAWN: "Снят с продажи" },
    land: "сот.", landmark: "Ориентир", district: "район",
    instagram: "Смотреть в Instagram",
    // Вид «card»: без слова «ремонт» (владелец 29.11.2026), стройка и отделка словами агента.
    card: {
      ready: "Готовая", floor: "этаж", rooms: "комн.", roomsShort: "-комн",
      condition: { NEEDS_REPAIR: "нужна отделка", GOOD: "хорошее состояние", EXCELLENT: "отличное состояние", NEW_BUILDING: "" },
      stage: { FOUNDATION: "Котлован", SHELL: "Коробка", UNDER_CONSTRUCTION: "Дом строится", ROUGH_FINISH: "Черновая отделка", BUILT: "Дом сдан" },
      types: { APARTMENT: "Квартира", HOUSE: "Дом", COMMERCIAL: "Коммерция", LAND: "Участок" },
    },
  },
  tg: {
    type: { APARTMENT: "Хона", HOUSE: "Хонаи ҳавлӣ", COMMERCIAL: "Ҷойи тиҷоратӣ", LAND: "Замин" },
    condition: { NEEDS_REPAIR: "таъмир лозим", GOOD: "ҳолаташ хуб", EXCELLENT: "ҳолаташ аъло", NEW_BUILDING: "" },
    stage: { FOUNDATION: "чоҳи таҳкурсӣ", SHELL: "деворҳояш сохта, бе таъмир", UNDER_CONSTRUCTION: "дар сохтмон",
      ROUGH_FINISH: "таъмири аввал шудааст", BUILT: "сохта шудааст" },
    market: { NEW: "Сохтмони нав", SECONDARY: "Хонаи пештар сохташуда" },
    status: { PENDING_REVIEW: "Дар санҷиш", AWAITING_PHOTOS: "Аксашро интизорем", AWAITING_VIDEO: "Видеояшро интизорем",
      EDITING: "Дар монтаж", AVAILABLE: "", RESERVED: "Дар банд", SOLD: "Фурӯхта шуд", WITHDRAWN: "Аз фурӯш гирифта шуд" },
    land: "сотиқ", landmark: "Нишона", district: "ноҳияи",
    instagram: "Дар Instagram бинед",
    card: {
      ready: "Тайёр", floor: "ошёна", rooms: "ҳуҷра", roomsShort: "-ҳуҷра",
      condition: { NEEDS_REPAIR: "ороиш лозим", GOOD: "ҳолаташ хуб", EXCELLENT: "ҳолаташ аъло", NEW_BUILDING: "" },
      stage: { FOUNDATION: "Чоҳи таҳкурсӣ", SHELL: "Бе ороиш", UNDER_CONSTRUCTION: "Бино дар сохтмон", ROUGH_FINISH: "Таъмири аввал", BUILT: "Бино супорида шуд" },
      types: { APARTMENT: "Хона", HOUSE: "Хонаи ҳавлӣ", COMMERCIAL: "Ҷойи тиҷоратӣ", LAND: "Замин" },
    },
  },
};

/** Номер телефона в свободном тексте карточки вырезается целиком: ≥ 9 цифр подряд с обычными разделителями; «ул. Пулоди 92, кв 5» не задето. */
export function stripPhoneRuns(value: string): string {
  return value.replace(/(?<![\d])\+?\(?\d[\d\s().\-–]{6,}\d(?!\d)/gu, run => run.replace(/\D/gu, "").length >= 9 ? " " : run);
}

/** Keep readable CRM facts, without giving free-form fields Telegram links, mentions or phone numbers. */
export function cardField(value: string | null | undefined, limit: number): string {
  const clean = maskAssistantContacts(stripPhoneRuns(value ?? ""))
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+|\b(?:[a-z\d-]+\.)+[a-z]{2,63}\b\S*|\S+@\S+|(?<!\S)@[a-z\d_]+/giu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/** Агент объекта: тот, кто ведёт, иначе принявший. Только имя и (если привязан) упоминание — телефона нет. */
export function cardAgent(property: Pick<CardProperty, "assignedAgent" | "intakeAgent">) {
  return property.assignedAgent ?? property.intakeAgent;
}

/** Числовой Telegram-id агента, если упоминание безопасно (активен, чат совпадает с id), иначе null. */
export function linkableTelegramId(agent: CardProperty["assignedAgent"]): string | null {
  const id = agent?.telegramUserId;
  if (!agent?.isActive || !id || id !== agent.telegramChatId || !/^[1-9]\d{0,15}$/u.test(id) || Number(id) > MAX_TELEGRAM_USER_ID) return null;
  return id;
}

function agentDisplay(agent: CardProperty["assignedAgent"]): string {
  const label = escapeHtml(cardField(agent?.fullName, 100));
  const id = linkableTelegramId(agent);
  return id && label ? `<a href="tg://user?id=${id}">${label}</a>` : label;
}

function locationLine(property: CardProperty, language: CardLanguage, limits = { address: 900, landmark: 120 }): string {
  const address = cardField(property.address, limits.address);
  const city = cardField(property.district?.city, 100);
  const name = cardField(property.district?.name, 100);
  const nameTj = cardField(property.district?.nameTj, 100);
  const district = language === "tg" ? nameTj || name : name;
  const key = (value: string) => value.toLowerCase().replace(/^(?:г\.|город\s+|шаҳри?\s+|район\s+|ноҳияи?\s+)/u, "")
    .replace(/\s+(?:район|ноҳия)$/u, "").trim();
  const parts = address.split(/\s*,\s*/u).filter(Boolean);
  const districtNames = new Set([name, nameTj].filter(Boolean).map(key));
  const streetParts = parts.filter(part => !(city && key(part) === key(city)) && !districtNames.has(key(part)));
  const cityLine = city && !streetParts.some(part => key(part).startsWith(`${key(city)} `)) ? city : "";
  const hasDistrict = streetParts.some(part => [...districtNames].some(label => {
    const line = ` ${part.toLowerCase()} `;
    return ["район", "ноҳияи", "ноҳия"].some(word => line.includes(` ${word} ${label} `) || line.includes(` ${label} ${word} `));
  }));
  const districtLine = district && key(district) !== key(city) && !hasDistrict
    ? /(?:^|\s)(?:район|ноҳияи?)(?:\s|$)/iu.test(district) ? district : `${words[language].district} ${district}` : "";
  const location = [cityLine, districtLine, ...streetParts].filter(Boolean).join(", ");
  const landmark = cardField(property.landmark, limits.landmark);
  const period = (value: string) => /[.!?]$/u.test(value) ? value : `${value}.`;
  return escapeHtml([location ? period(location) : "", landmark ? period(`${words[language].landmark} ${landmark}`) : ""].filter(Boolean).join(" "));
}

function renderAlbumCard(property: CardProperty, language: CardLanguage): string {
  const text = words[language];
  const format = new Intl.NumberFormat(language === "tg" ? "tg-TJ" : "ru-RU", { maximumFractionDigits: 2 });
  const area = Number(property.areaSqm);
  const land = Number(property.landAreaSotka);
  const { rooms } = property;
  let type: string = text.type[property.type];
  if (rooms && rooms > 0) {
    if (language === "tg") type = property.type === "APARTMENT" ? `Хонаи ${rooms}-ҳуҷра` : `${type}, ${rooms} ҳуҷра`;
    else if (property.type === "APARTMENT") type = `${rooms}-комнатная квартира`;
    else if (property.type === "HOUSE") type = `${rooms}-комнатный дом`;
    else type = `${type}, ${rooms} комн.`;
  }
  const first = [type,
    area > 0 ? `${format.format(area)} м²` : "", land > 0 ? `${format.format(land)} ${text.land}` : ""].filter(Boolean).join(" · ");
  const price = Number(property.price);
  const { floor, totalFloors } = property;
  const floorLine = floor === null ? "" : language === "tg"
    ? (totalFloors ? `${floor} аз ${totalFloors} ошёна` : `Ошёнаи ${floor}`)
    : (totalFloors ? `${floor} из ${totalFloors} ${totalFloors === 1 ? "этажа" : "этажей"}` : `${floor} этаж`);
  const side = propertyHasMarket(property.type) ? marketSideOf(property) : null;
  const stage = property.stage ?? (property.marketType === "FOUNDATION_PIT" ? "FOUNDATION" : null);
  const finish = propertyHasCondition(property.type) ? [side ? text.market[side] : "",
    propertyHasMarket(property.type) && side !== "SECONDARY" && stage ? text.stage[stage] : text.condition[property.condition]].filter(Boolean).join(" · ") : "";
  const instagram = assistantInstagramLink(property.instagramUrl);
  const agent = agentDisplay(property.assignedAgent ?? property.intakeAgent);
  const priceLine = Number.isFinite(price) && price > 0 ? `💰 <b>${format.format(price)} ${property.currency === "USD" ? "$" : "сомони"}</b>` : "";
  const location = locationLine(property, language);
  return [`<b>${first}</b>`, [priceLine, floorLine].filter(Boolean).join(" · "), location ? `📍 ${location}` : "",
    finish ? `🏗 ${finish.charAt(0).toUpperCase()}${finish.slice(1)}` : "", text.status[property.status],
    instagram ? `🎬 <a href="${instagram}">${text.instagram}</a>` : "",
    [agent ? `👤 ${agent}` : "", formatPropertyCode(property.shortId)].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
}

/** Отделка и стройка одной строкой вида «Новостройка · Коробка» / «Готовая · хорошее состояние» (без слова «ремонт»). */
function finishLine(property: CardProperty, language: CardLanguage): string {
  if (!propertyHasCondition(property.type)) return "";
  const text = words[language];
  const side = propertyHasMarket(property.type) ? marketSideOf(property) : null;
  const stage = property.stage ?? (property.marketType === "FOUNDATION_PIT" ? "FOUNDATION" : null);
  const parts: string[] = [];
  if (side) parts.push(text.market[side]);
  if (propertyHasMarket(property.type) && side !== "SECONDARY" && stage) {
    parts.push(text.card.stage[stage]);
  } else {
    const condition = text.card.condition[property.condition];
    parts.push(condition ? `${text.card.ready} · ${condition}` : text.card.ready);
  }
  return parts.filter(Boolean).join(" · ");
}

function renderCardVariant(property: CardProperty, language: CardLanguage): string {
  const text = words[language];
  const format = new Intl.NumberFormat(language === "tg" ? "tg-TJ" : "ru-RU", { maximumFractionDigits: 2 });
  const price = Number(property.price);
  const area = Number(property.areaSqm);
  const land = Number(property.landAreaSotka);
  const { rooms, floor, totalFloors } = property;
  const kind = property.type === "APARTMENT" && rooms && rooms > 0
    ? `${rooms}${text.card.roomsShort}`
    : [text.card.types[property.type], rooms && rooms > 0 ? `${rooms} ${text.card.rooms}` : ""].filter(Boolean).join(" · ");
  const floorPart = floor === null ? "" : `${totalFloors ? `${floor}/${totalFloors}` : floor} ${text.card.floor}`;
  const facts = [kind, area > 0 ? `${format.format(area)} м²` : "", land > 0 ? `${format.format(land)} ${text.land}` : "", floorPart].filter(Boolean).join(" · ");
  const priceLine = Number.isFinite(price) && price > 0 ? `💰 <b>${format.format(price)} ${property.currency === "USD" ? "$" : "сомони"}</b>` : "";
  const location = locationLine(property, language, { address: 160, landmark: 100 });
  const finish = finishLine(property, language);
  const instagram = assistantInstagramLink(property.instagramUrl);
  const agent = agentDisplay(cardAgent(property));
  return [priceLine, facts ? `🏠 <b>${escapeHtml(facts)}</b>` : "", location ? `📍 ${location}` : "", finish ? `🏗 ${finish}` : "",
    text.status[property.status] ? `🔖 ${text.status[property.status]}` : "",
    instagram ? `🎬 <a href="${instagram}">${text.instagram}</a>` : "",
    [agent ? `👤 ${agent}` : "", formatPropertyCode(property.shortId)].filter(Boolean).join(" · ")].filter(Boolean).join("\n");
}

/** Подпись карточки. Единственная дверь: зовут и альбом, и карточка с кнопками. */
export function renderPropertyCard(property: CardProperty, language: CardLanguage, variant: CardVariant = "album"): string {
  return variant === "card" ? renderCardVariant(property, language) : renderAlbumCard(property, language);
}

/** Подпись без тегов и сущностей — для проверки лимита Telegram (1024 знака на подпись фото). */
export function visibleCaptionLength(html: string): number {
  return html.replace(/<[^>]+>/gu, "").replace(/&(?:amp|quot|lt|gt);/gu, "x").length;
}
