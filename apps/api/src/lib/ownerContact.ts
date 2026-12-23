/**
 * Контакт собственника — самая ценная часть базы, и отдаётся он не всем.
 *
 * Правило одно на всю CRM (владелец 18.11.2026: «кроме директора, ни у кого вообще
 * не будет доступа к номерам телефона вообще»): телефон владельца видит только тот,
 * у кого право `properties.viewOwners` (по умолчанию — директор). Исключения «свой
 * объект» больше НЕТ: до 18.11.2026 риелтор по сделке, интейкер и создатель
 * карточки видели номер целиком, и агент уносил продавца в личный телефон. Связь с
 * продавцом у агента — кнопки «Позвонить» / «Написать», номер набирает сервер.
 *
 * ОТДЕЛЬНЫМ МОДУЛЕМ, а не функцией внутри routes/properties.ts. Пока правило жило
 * там, любой другой маршрут, отдающий объекты, обходил его молча — и один такой
 * нашёлся: подбор объектов под клиента (`GET /clients/:id/match`) возвращал карточки
 * целиком, вместе с ownerContact. Рядовому агенту хватало собственного клиента с
 * широким бюджетом, чтобы пачками вытаскивать телефоны владельцев чужих объектов.
 * Общий модуль здесь нужен именно затем, чтобы следующий такой маршрут не появился:
 * правило одно, и импортируется оно из одного места.
 */

import type { Request } from "express";
import { can } from "../auth/middleware.js";
import { CLIENT_PHONE_MASK_CHAR } from "@royal-home/shared";
import { findPhoneSpans, HIDDEN_TEXT, PRIVATE_VISIBLE_DIGITS, textHasPhone } from "./phoneTextMask.js";

/**
 * Семантический вектор карточки (Property.embedding, 768 float ≈ 15 КБ JSON) —
 * внутренняя инфраструктура подбора, браузеру он не нужен ни в одном ответе.
 * Пока роуты отдают объекты через include (все скаляры разом), вектор уезжал в
 * каждый список и карточку — страница каталога тяжелела на сотни КБ (26.08.2026).
 * Тот же принцип «общий модуль, а не функция в одном роуте», что у stripOwnerContact.
 */
// С 17.11.2026 вектор скрыт ещё и глобальным omit (src/db.ts), поэтому у строк из базы поля
// обычно нет вовсе — функция принимает любой объект и остаётся второй стеной (сырой SQL,
// явный select, объект, собранный руками).
// 30.11.2026: убирает и второй вектор (embeddingV2, gemini-embedding-2, тоже ~15 КБ на объект).
export function stripEmbedding<T extends object>(property: T): Omit<T, "embedding" | "embeddingV2"> {
  const rest = { ...property };
  Reflect.deleteProperty(rest, "embedding");
  Reflect.deleteProperty(rest, "embeddingV2");
  return rest;
}

/**
 * `ownerContactHidden` (docs/TASKS.md, «дашборд агента против ТЗ» 07.09.2026):
 * `ownerContact: null` само по себе неоднозначно — то же самое значение
 * означает и «телефон правда не заполнен», и «скрыт правом». Карточка объекта
 * раньше решала это гадая по своему собственному `can("properties.viewOwners")`
 * на клиенте. Честный флаг убирает гадание: сервер уже
 * знает, замаскировал он поле или нет, а не заставляет фронт пересчитывать
 * то же правило второй раз и неизбежно расходиться с ним.
 */
export function stripOwnerContact<T extends { ownerContact?: string | null }>(
  property: T,
  canViewOwners: boolean
): T & { ownerContactHidden: boolean } {
  if (canViewOwners) return { ...property, ownerContactHidden: false };
  return { ...hidePropertyFreeText(property), ownerContact: null, ownerContactHidden: true };
}

/**
 * СВОБОДНЫЙ ТЕКСТ ОБЪЕКТА ТОМУ, КТО НЕ ВИДИТ СОБСТВЕННИКА (30.11.2026, слой 1 «не пускать источник»).
 * Номер собственника агенты вписывают в название, адрес, ориентир, описание — и поле `ownerContact`
 * обходилось соседним полем. Без `properties.viewOwners` поле с номером (детектор
 * lib/phoneTextMask.ts) отдаётся «[текст скрыт]» ЦЕЛИКОМ, не по кускам; чистое — как есть.
 * Форма, получив «[текст скрыт]», шлёт его обратно — PATCH такое значение не пишет (routes/properties/crud.ts).
 */
export const PROPERTY_FREE_TEXT_FIELDS = [
  // reelsCaption сюда не входит: это публичная подпись с номером АГЕНТСТВА (lib/reelsCaptionTemplate.ts).
  "title", "address", "canonicalAddress", "landmark", "description", "handoverReason",
  "reviewRejectionReason", "reviewRejectionVoiceTranscript", "videoHandoffRemakeComment",
  "videoHandoffRoundRemakeComment", "videoHandoffLastFactsText", "videoHandoffLastMessageText",
] as const;

export function hidePropertyFreeText<T extends object>(property: T): T {
  const out = { ...property } as Record<string, unknown>;
  for (const key of PROPERTY_FREE_TEXT_FIELDS) {
    const value = out[key];
    if (typeof value === "string" && textHasPhone(value)) out[key] = HIDDEN_TEXT;
  }
  return out as T;
}

/**
 * Одно поле свободного текста объекта (название, адрес…) зрителю по праву `properties.viewOwners`:
 * с правом — как есть, без права — «[текст скрыт]», если в тексте номер (REST вне
 * routes/properties — подбор, календарь, карточка клиента, передача, похожие по фото — отдавали как есть).
 */
export function maskPropertyTextForViewer<T extends string | null | undefined>(text: T, canViewOwners: boolean): T {
  if (canViewOwners || typeof text !== "string" || !textHasPhone(text)) return text;
  return HIDDEN_TEXT as T;
}

/**
 * Строка ответа, несущая вложенный объект `property` (сделка, уведомление, контейнер…), — то же правило
 * для его названия (23.12.2026): без права — «[текст скрыт]», если в названии номер.
 */
export function maskNestedPropertyTitle<T extends { property?: { title: string } | null }>(row: T, canViewOwners: boolean): T {
  if (canViewOwners || !row.property) return row;
  const title = maskPropertyTextForViewer(row.property.title, false);
  if (title === row.property.title) return row;
  return Object.assign({}, row, { property: Object.assign({}, row.property, { title }) });
}

/** Значение, которое форма вернула без изменений после скрытия, — не правка. */
export function isHiddenTextEcho(value: unknown): boolean {
  return value === HIDDEN_TEXT;
}

/** Остаток маски в тексте: «[текст скрыт]» или «•••» (закрытый номер). */
const MASK_MARKER = /\[текст скрыт\]|•{3,}/u;

/**
 * Поле свободного текста, которое несёт маркер маски, но не равно ему целиком («[текст скрыт] + балкон»,
 * «тел ••••••234»): запись такого текста затёрла бы исходный — с номером — текстом-обрубком.
 * Проверяются только ИЗМЕНЁННЫЕ поля: текст, уже лежащий в базе с «•••», форма шлёт обратно как есть, и правка
 * цены из-за него не должна падать. Возвращает имя первого такого поля или null.
 */
export function maskedTextField(data: Record<string, unknown>, existing?: Record<string, unknown> | null): string | null {
  for (const key of PROPERTY_FREE_TEXT_FIELDS) {
    const value = data[key];
    if (typeof value !== "string" || isHiddenTextEcho(value) || !MASK_MARKER.test(value)) continue;
    if (existing && value === existing[key]) continue;
    return key;
  }
  return null;
}

/** Понятный ответ 400 на такую запись. */
export const MASKED_TEXT_ERROR = "В тексте остался скрытый кусок («[текст скрыт]» или «•••»): сохранить его нельзя — исходный текст с номером собственника пропал бы. Сотрите скрытый кусок и напишите текст заново или попросите того, кто ведёт объект.";

/**
 * КОНТАКТ ВЛАДЕЛЬЦА МАСКОЙ — тому, кто ведёт объект, но номера не видит (18.11.2026).
 *
 * Агенту на своём объекте нужно видеть, что номер у продавца есть и какой из
 * них (хвост), и звонить кнопкой — набирает станция. Сам номер — нет. С 30.11.2026
 * видны только последние три цифры (`••••••567`): прежняя маска «кроме середины»
 * оставляла 7 цифр из 9 — сто вариантов, по сути номер.
 */
export function maskOwnerContact(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  // Обрывок без номера («1234», «звонить вечером») — подпись «номер записан», а не цифры.
  // В поле номера через запятую — каждый своей маской (детектор склеил бы соседние в один кусок).
  const runs = raw.split(/[,;\n]+/u).flatMap((chunk) => {
    const spans = findPhoneSpans(chunk);
    return spans.map((s) => s.digits);
  });
  const masked = runs.map((digits) => CLIENT_PHONE_MASK_CHAR.repeat(Math.max(digits.length - PRIVATE_VISIBLE_DIGITS, 6)) + digits.slice(-PRIVATE_VISIBLE_DIGITS));
  return masked.length > 0 ? [...new Set(masked)].join(", ") : "номер записан";
}

/**
 * Единая точка выхода объекта наружу — stripEmbedding + stripOwnerContact вместе,
 * читая право прямо из req (21.09.2026, дыра с записью на прод: PATCH /:id, POST /
 * и POST /:id/complete-editing отдавали `prisma.property.update`/`.create` как есть,
 * в обход этой пары. GET-маршруты (список, карточка, экспорт, подбор) правило
 * соблюдали — писали `stripEmbedding(stripOwnerContact(...))` руками в каждом месте,
 * а роуты, отдающие объект ПОСЛЕ записи, следующие такой же карточкой, эту пару
 * не звали вовсе. Роль EDITOR (монтажёр) имеет `properties.editForeign` без
 * `properties.viewOwners` ИМЕННО для того, чтобы объект править, а телефон
 * собственника не видеть (см. packages/shared/permissions.ts) — ответ PATCH на
 * чужом объекте у него всё равно нёс настоящий ownerContact, и на карточке в
 * браузере это читалось как «не скрыто» (ownerContactHidden была не выставлена
 * вовсе, а не `false`). Новые точки, отдающие Property целиком, обязаны звать
 * ИМЕННО эту функцию, а не заново собирать пару — тот же урок, что в шапке файла.
 */
export function presentProperty<T extends { embedding?: unknown; embeddingV2?: unknown; ownerContact?: string | null }>(
  property: T,
  req: Pick<Request, "agent">
): Omit<T, "embedding" | "embeddingV2"> & { ownerContactHidden: boolean } {
  return stripEmbedding(stripOwnerContact(property, can(req, "properties.viewOwners")));
}
