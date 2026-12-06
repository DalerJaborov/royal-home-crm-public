/**
 * ТЕКСТ ОБЪЕКТА В ИНСТРУМЕНТАХ ШАБНАМ — ОДНА ДВЕРЬ (30.11.2026).
 *
 * Название, адрес, ориентир и описание объекта набирают агенты, и номер собственника там
 * встречается (lib/publicPropertyText.ts). Любое такое поле уходит модели или в превью
 * подтверждения только через эти функции: маска по зрителю из lib/phoneTextMask.ts
 * (группа — номеров ноль, личка — по `properties.viewOwners`), потом обычная обёртка.
 * Сторож `scripts/audit-property-text-mask.mjs` не пускает `safeField(p.title)` мимо них.
 */
import { propertyTextFor } from "../../../lib/phoneTextMask.js";
import { plainField, safeField } from "./safeField.js";

export interface PropertyTextViewer {
  surface?: string;
  permissions?: ReadonlySet<string>;
}

/** Поле объекта для модели: маска номеров по зрителю + граница недоверенного текста. */
export function propertyField(viewer: PropertyTextViewer, value: string | null | undefined, maxChars?: number): string | null {
  return safeField(propertyTextFor(value, viewer), maxChars);
}

/** Поле объекта для превью подтверждения (читает человек): маска + плоский текст. */
export function plainPropertyField(viewer: PropertyTextViewer, value: string | null | undefined, maxChars?: number): string | null {
  return plainField(propertyTextFor(value, viewer), maxChars);
}

/**
 * Поле объекта для карточки подтверждения и подписи, где зритель неизвестен (buildPreview не
 * получает актора; карточка может уйти и в группу): номер закрыт целиком, как в группе.
 */
export function previewPropertyField(value: string | null | undefined, maxChars?: number): string | null {
  return plainField(propertyTextFor(value, { surface: "telegram-group" }), maxChars);
}
