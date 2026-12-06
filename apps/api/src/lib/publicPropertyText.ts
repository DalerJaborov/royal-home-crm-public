/**
 * Что из названия и описания объекта можно показать по личной ссылке /l/<токен> (26.11.2026).
 *
 * Страница открыта без входа, а ссылку теперь получает любой собеседник, в том числе до разговора
 * с агентом. В названии и описании агенты пишут улицу, телефон и имя собственника, поэтому наружу
 * идёт собранное название (тип, район) и описание без телефонов, почты, @-имён, адреса и контакта.
 */
import { PROPERTY_TYPE_LABELS } from "../ai/agencyVoice.js";
import { dropBarePhoneLabels, GROUP_PHONE_PLACEHOLDER, hidePhonesCompletely, replaceKnownPhones } from "./phoneTextMask.js";

/** Что известно о номере собственника этого объекта (вторая сетка). */
export interface PublicTextOptions {
  /** Контакт собственника из карточки (Property.ownerContact): его цифры убираются при любых разделителях. */
  ownerContact?: string | null;
}

export function publicPropertyTitle(p: { rooms: number | null; type: string; district?: { name: string } | null }): string {
  const kind = p.rooms ? `${p.rooms}-комн` : PROPERTY_TYPE_LABELS[p.type] ?? "Объект";
  return p.district?.name ? `${kind}, ${p.district.name}` : kind;
}

/**
 * ТЕКСТ НАРУЖУ (страница /l/<токен>, каталог рекламы Meta): номеров НОЛЬ, ни одной цифры (30.11.2026).
 * Номер, ник и ссылка t.me / wa.me
 * находятся тем же разбором, что в группе (lib/phoneTextMask.ts), и убираются целиком, без заглушки.
 *
 * ОДНА ФУНКЦИЯ НА ВСЕ ВЫХОДЫ НАРУЖУ (сайт, /l/, подписи соцсетей и групп, каталог Meta). С контактом
 * собственника (`ownerContact`) его цифры убираются второй сеткой при любых разделителях. Пустая метка
 * («хозяин», «тел.») уходит вместе с номером. Текст без номера возвращается как есть, до символа.
 */
export function stripPhonesForPublic(text: string, opts: PublicTextOptions = {}): string {
  if (!text) return text;
  const masked = hidePhonesCompletely(replaceKnownPhones(text, opts.ownerContact, GROUP_PHONE_PLACEHOLDER));
  if (masked === text) return text;
  const placeholder = escapeRe(GROUP_PHONE_PLACEHOLDER);
  return dropBarePhoneLabels(masked, GROUP_PHONE_PLACEHOLDER)
    .replace(new RegExp(String.raw`(?:(?:https?:\/\/)?(?:t(?:elegram)?|wa)\.me\/|@)?${placeholder}`, "gu"), "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.;:])/g, "$1")
    .replace(/[(\[]\s*[)\]]/g, "")
    .replace(/([,;:])(?:\s*[,;:])+/gu, "$1")
    .replace(/^[\s,;:.]+|[\s,;:]+$/gu, "")
    .trim();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const STREET_RE = /(?:^|[\s,(])(?:ул\.?|улица|пр-т|проспект|пр\.|к-р|кучаи|кӯча|махалла|дом|д\.)\s*[№#]?\s*[\p{L}\p{N}-]+(?:\s+[\p{N}][\p{N}/-]*)?/giu;

export function publicPropertyDescription(
  text: string | null | undefined,
  p: { address?: string | null; ownerContact?: string | null }
): string | null {
  if (!text) return text ?? null;
  let out = text;
  for (const secret of [p.address, p.ownerContact]) {
    const s = secret?.trim() ?? "";
    if (s.length >= 3) out = out.replace(new RegExp(escapeRe(s), "gi"), "");
    // Имя собственника без телефона: каждое слово контакта длиннее двух букв, с падежным окончанием («Рустаму»).
    for (const word of s.split(/[\s,;+()]+/).filter((w) => w.length > 2 && !/\d/.test(w))) {
      out = out.replace(new RegExp(String.raw`(?<![\p{L}])${escapeRe(word)}[\p{L}]{0,3}(?![\p{L}])`, "giu"), "");
    }
  }
  out = stripPhonesForPublic(out, { ownerContact: p.ownerContact })
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "")
    .replace(/@[\w.]{3,}/g, "")
    .replace(STREET_RE, "");
  return out.replace(/[ \t]{2,}/g, " ").replace(/\s+([,.;])/g, "$1").trim();
}
