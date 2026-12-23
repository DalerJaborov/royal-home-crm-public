import { PROPERTY_OBJECT_STEM } from "../propertyObjectWord.js";
import { BW, EW } from "../wordBoundary.js";

/**
 * ЧЕЛОВЕК НАЗВАЛ НОМЕР КЛИЕНТА, МОДЕЛЬ ПЕРЕДАЛА ЕГО КАК НОМЕР ОБЪЕКТА (ревью 22.12.2026).
 *
 * «Поменяй цену ПР-001299», а в инструмент уходит `ref: "1299"` (модель срезает приставку: так было 6 раз из 6).
 * Если объект №1299 существует, цена меняется на чужом объекте. Поэтому слова человека проверяются кодом: записывающий
 * вызов, у которого ссылка на объект — голое число, названное человеком только как номер клиента, продавца (ПК/ПО/ПР/КЛ)
 * и ни разу как номер объекта (ОБ-N, «объект N», «№N»), не исполняется. Подсказка модели (описание `ref`) — не защита.
 */

/** Приставка из двух букв считается номером только с дефисом или № (как в справке о показах): «по 2» — не код. */
const CLIENT_CODE_RE = new RegExp(`${BW}(?:пк|pk|пр|pr|по|po|кл|kl)\\s*(?:[-–—]|№|#)\\s*0*(\\d{1,8})${EW}`, "giu");
const OBJECT_CODE_RE = new RegExp(`${BW}(?:об|ob)\\s*(?:[-–—]|№|#)?\\s*0*(\\d{1,8})${EW}|${BW}${PROPERTY_OBJECT_STEM}\\p{L}*\\s*(?:№|#)?\\s*0*(\\d{1,8})${EW}|№\\s*0*(\\d{1,8})${EW}`, "giu");

export interface NamedNumbers {
  client: Set<number>;
  property: Set<number>;
}

export function numbersNamedByPerson(text: string): NamedNumbers {
  const client = new Set<number>();
  const property = new Set<number>();
  for (const m of text.matchAll(CLIENT_CODE_RE)) client.add(Number(m[1]));
  for (const m of text.matchAll(OBJECT_CODE_RE)) property.add(Number(m[1] ?? m[2] ?? m[3]));
  return { client, property };
}

export const CLIENT_NUMBER_AS_OBJECT_ERROR = {
  error: "Вы назвали номер клиента или продавца (ПК/ПО/ПР), а это не номер объекта. Назовите номер объекта ОБ-.",
  code: "CLIENT_NUMBER_NOT_OBJECT",
};

/**
 * Аргументы, где инструменты ждут ОБЪЕКТ. Номер клиента в аргументе клиента (`clientId: "346"` для «заметка ПК-346») —
 * верный вызов, его не трогаем.
 */
const PROPERTY_ARGS = ["ref", "propertyId", "propertyRef", "property"] as const;

/** Голое число в аргументе объекта, которое человек называл только номером клиента/продавца. */
export function clientNumberUsedAsObject(args: Record<string, unknown> | undefined, named: NamedNumbers | undefined): boolean {
  if (!args || !named || named.client.size === 0) return false;
  for (const key of PROPERTY_ARGS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    const m = /^\s*0*(\d{1,8})\s*$/.exec(value);
    if (!m) continue;
    const n = Number(m[1]);
    if (named.client.has(n) && !named.property.has(n)) return true;
  }
  return false;
}
