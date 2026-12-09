/**
 * ДЕНЬГИ: ОДНО ПРАВИЛО — ОДНО МЕСТО.
 *
 * ЗАЧЕМ ЭТОТ ФАЙЛ ПОЯВИЛСЯ (22.09.2026). Перевод суммы в сомони был написан
 * ДВАЖДЫ, с одинаковым именем `toTjs` и разным поведением:
 *
 *   apps/api/src/lib/money.ts  → через целые сотые, с округлением до копейки;
 *   apps/web/src/lib/format.ts → `n * курс`, без округления вовсе.
 *
 * Серверная версия округляет не для красоты: её собственный комментарий
 * объясняет, что без этого 9.53 × 11.27 даёт 107.40310000000001, и этот хвост
 * складывается, сравнивается и уезжает в JSON, в выгрузку и в денежные колонки
 * базы. Ровно та поломка, которую на сервере починили, во фронте оставалась
 * живой: доска сделок считала сумму по-своему, и её итог мог не сойтись с
 * отчётом.
 *
 * Запасной курс `FALLBACK_USD_TO_TJS = 11` был объявлен тоже дважды, и во
 * фронте рядом стоял комментарий «см. apps/api/src/lib/money.ts» — то есть
 * расхождение видели, но развести его было негде.
 *
 * Теперь правило живёт здесь, в общем пакете, и обе стороны его импортируют.
 * Это и есть способ, которым «правка в одном месте» перестаёт ломать второе:
 * второго места просто нет.
 *
 * ЧТО СЮДА КЛАСТЬ. Только чистые правила без базы и без запросов: перевод
 * валюты, округление, сложение. Всё, что читает Настройки или Prisma,
 * остаётся в `apps/api/src/lib/money.ts` — общий пакет собирается и для
 * браузера, и туда серверному коду нельзя.
 */
import type { Currency } from "./enums.js";

/**
 * Запасной курс, если в Настройках он ещё ни разу не проставлен. Заведомо
 * грубый, но неизмеримо ближе к правде, чем «1 доллар = 1 сомони», которое
 * получалось при простом сложении.
 */
export const FALLBACK_USD_TO_TJS = 11;

/** Сумма (Decimal из Prisma, строка, число) → целое число сотых. */
export function toCents(amount: unknown): number {
  const value = Number(amount ?? 0);
  if (!Number.isFinite(value)) return 0;
  // Суммы хранятся с двумя знаками (Decimal(12,2)), поэтому умножение на 100
  // даёт целое с точностью до 1e-9 — округление снимает двоичный хвост.
  return Math.round(value * 100);
}

/** Целые сотые → число с двумя знаками, каким оно уйдёт в JSON и на экран. */
export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Сотые в валюте хранения → сотые в сомони. Единственное место, где происходит
 * округление при переводе валюты: дальше суммы только складываются, без потерь.
 */
export function centsToTjs(
  cents: number,
  currency: Currency | string | null | undefined,
  usdToTjs: number,
): number {
  return currency === "USD" ? Math.round(cents * usdToTjs) : Math.round(cents);
}

/**
 * Сумма в валюте хранения → сумма в сомони, ровно до копейки.
 *
 * Та самая функция, которая раньше была написана двумя способами. Курс
 * передаётся числом: на сервере он приезжает из Настроек через
 * `loadMoneyContext()`, во фронте — из ответа профиля; откуда именно, этот
 * файл знать не должен.
 */
export function convertToTjs(
  amount: unknown,
  currency: Currency | string | null | undefined,
  usdToTjs: number,
): number {
  return fromCents(centsToTjs(toCents(amount), currency, usdToTjs));
}

/**
 * ЦЕНА ОБЪЕКТА В СОМОНИ — ОДНО ЧИСЛО ДЛЯ ГОЛОСА, МОНТАЖЁРА, ОБЛОЖКИ И ПЛАШКИ НА РОЛИКЕ (21.11.2026, ревью #348).
 * Раньше было три правила: голос округлял до тысячи, монтажёр получал точную сумму, обложка брала запасной курс.
 *  · сомони карточки — как есть (целые);
 *  · доллары — по курсу из Настроек (`usdToTjs`) и до тысячи: курс меняется каждый день, точность до сомони —
 *    ложная, а голос и плашка на ролике должны говорить одно и то же число;
 *  · курса нет — null: цену не говорим и не пишем НИГДЕ (запасного курса здесь нет и быть не должно).
 * Речь и текст — разные записи одного этого числа (словами или «1 179 000 с.»), а не разные округления.
 */
export function propertyPriceTjs(price: unknown, currency: Currency | string | null | undefined, usdToTjs: number | null | undefined): number | null {
  const amount = Number(price === null || price === undefined ? NaN : String(price));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (currency !== "USD") return Math.round(amount);
  if (!usdToTjs || !Number.isFinite(usdToTjs) || usdToTjs <= 0) return null;
  return Math.round(convertToTjs(amount, "USD", usdToTjs) / 1000) * 1000;
}

/**
 * ВТОРАЯ ВАЛЮТА ЦЕНЫ — ДОЛЛАРЫ (06.12.2026, карточки объектов): сомони по тому же курсу из Настроек и до сотни
 * (точность до доллара при ежедневном курсе ложная). Доллары карточки — как есть. Пара к `propertyPriceTjs`:
 * сомони для долларовой цены считает она, второго правила перевода нет. Курса нет — null.
 */
export function propertyPriceUsd(price: unknown, currency: Currency | string | null | undefined, usdToTjs: number | null | undefined): number | null {
  const amount = Number(price === null || price === undefined ? NaN : String(price));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (currency === "USD") return Math.round(amount);
  if (!usdToTjs || !Number.isFinite(usdToTjs) || usdToTjs <= 0) return null;
  const usd = Math.round(amount / usdToTjs / 100) * 100;
  return usd > 0 ? usd : null;
}

/** Почему цены в сомони нет (для журнала и для агента): NO_PRICE — у объекта не указана цена; NO_RATE — доллары, а курса нет. */
export function propertyPriceTjsProblem(price: unknown, currency: Currency | string | null | undefined, usdToTjs: number | null | undefined): "NO_PRICE" | "NO_RATE" | null {
  if (propertyPriceTjs(price, currency, usdToTjs) !== null) return null;
  const amount = Number(price === null || price === undefined ? NaN : String(price));
  return Number.isFinite(amount) && amount > 0 && currency === "USD" ? "NO_RATE" : "NO_PRICE";
}
export function propertyPriceTjsProblemText(problem: "NO_PRICE" | "NO_RATE"): string {
  return problem === "NO_RATE" ? "цена объекта в долларах, а в Настройках не задан курс доллара" : "у объекта не указана цена";
}

/** Округление уже посчитанной суммы до копейки — для итогов, собранных сложением. */
export function roundMoney(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

/**
 * ЦЕНА КВАРТИРЫ В ЧУЖОЙ ВАЛЮТЕ (21.11.2026, объект №213). Агент вписал «107 400»
 * с валютой «сомони», а это были доллары: 1 200 сомони за м² (≈130 $) в Душанбе не
 * бывает. Цена ушла в подпись, в задание монтажёру и в озвучку. Пороги грубые нарочно:
 * ловят перепутанную валюту, а не дешёвые и дорогие варианты.
 *  · сомони дешевле APARTMENT_MIN_TJS_PER_SQM за м² — похоже на доллары;
 *  · доллары дороже APARTMENT_MAX_USD_PER_SQM за м² — похоже на сомони.
 * Только квартира с площадью: у дома площадь стройки, у участка сотки, у коммерции разброс.
 */
export const APARTMENT_MIN_TJS_PER_SQM = 2_000;
export const APARTMENT_MAX_USD_PER_SQM = 5_000;
export function apartmentPriceCurrencySuspect(p: {
  type: string | null | undefined;
  price: unknown;
  currency: Currency | string | null | undefined;
  areaSqm: unknown;
}): "LOOKS_USD" | "LOOKS_TJS" | null {
  if (p.type !== "APARTMENT") return null;
  const price = Number(p.price ?? 0), area = Number(p.areaSqm ?? 0);
  if (!Number.isFinite(price) || !Number.isFinite(area) || price <= 0 || area <= 0) return null;
  const perSqm = price / area;
  if (p.currency === "USD") return perSqm > APARTMENT_MAX_USD_PER_SQM ? "LOOKS_TJS" : null;
  return perSqm < APARTMENT_MIN_TJS_PER_SQM ? "LOOKS_USD" : null;
}

/**
 * ЦЕНА, КОТОРУЮ БОТ КЛИЕНТУ НЕ НАЗЫВАЕТ (аудит личек 09.12.2026, класс 2). №236: 6 500 сомони за 59 м² (110 за м², похоже на
 * цену за метр), №244: 126 000 сомони за 100 м² (1 260 за м²). Бот называл их клиентам как цену объекта. Данные не трогаем:
 * такую цену бот не произносит, говорит «цену уточнит агент» (карточку правит человек). Одно правило на все пути бота.
 * Пороги (ОЦЕНКА по выгрузке 155 объектов прода 09.12: у всех прочих 4 825–22 222 сомони за м²; грубые нарочно — ловят
 * опечатку и цену за метр, а не дешёвый или дорогой вариант):
 *  · квартира: сомони за м² < 2 000 или доллары за м² > 5 000 (правило валюты выше), доллары за м² < 150;
 *  · дом и коммерция с площадью: сомони за м² < 1 000, доллары за м² < 100;
 *  · любой тип с площадью: сомони за м² > 60 000, доллары за м² > 6 000 (лишний ноль);
 *  · любой тип: сомони < 30 000, доллары < 3 000 всего (для участка и объекта без площади).
 */
export const PROPERTY_PRICE_MIN_TJS = 30_000;
export const PROPERTY_PRICE_MIN_USD = 3_000;
export const PROPERTY_MAX_TJS_PER_SQM = 60_000;
export const PROPERTY_MAX_USD_PER_SQM = 6_000;
export const APARTMENT_MIN_USD_PER_SQM = 150;
export const HOUSE_MIN_TJS_PER_SQM = 1_000;
export const HOUSE_MIN_USD_PER_SQM = 100;
export type PropertyPriceImplausible = "TOO_LOW" | "PER_SQM" | "TOO_HIGH" | "CURRENCY";
export function propertyPriceImplausible(p: {
  type: string | null | undefined;
  price: unknown;
  currency: Currency | string | null | undefined;
  areaSqm: unknown;
}): PropertyPriceImplausible | null {
  const price = Number(p.price === null || p.price === undefined ? NaN : String(p.price));
  if (!Number.isFinite(price) || price <= 0) return null;
  const usd = p.currency === "USD";
  if (price < (usd ? PROPERTY_PRICE_MIN_USD : PROPERTY_PRICE_MIN_TJS)) return "TOO_LOW";
  if (apartmentPriceCurrencySuspect(p)) return "CURRENCY";
  const area = Number(p.areaSqm === null || p.areaSqm === undefined ? NaN : String(p.areaSqm));
  if (p.type === "LAND" || !Number.isFinite(area) || area <= 0) return null;
  const perSqm = price / area;
  if (perSqm > (usd ? PROPERTY_MAX_USD_PER_SQM : PROPERTY_MAX_TJS_PER_SQM)) return "TOO_HIGH";
  const min = p.type === "APARTMENT" ? (usd ? APARTMENT_MIN_USD_PER_SQM : APARTMENT_MIN_TJS_PER_SQM)
    : usd ? HOUSE_MIN_USD_PER_SQM : HOUSE_MIN_TJS_PER_SQM;
  return perSqm < min ? "PER_SQM" : null;
}

/**
 * ОДНА ДВЕРЬ: ЦЕНА ОБЪЕКТА ДЛЯ КЛИЕНТА (ревью 09.12.2026: правило выше стояло только у фактов лички, а та же цена уходила
 * карточкой в чат сайта, строкой объекта в промт бота и голосом робота на звонке). Число, которое можно показать или назвать
 * клиенту; `null` — цены нет или она сомнительна (`propertyPriceImplausible`): клиенту «цену уточнит агент». Любой путь,
 * где цена объекта уходит клиенту, берёт её только отсюда (сторож — apps/api/tests/customer-price-one-door.test.ts).
 */
export function customerShownPropertyPrice(p: {
  type: string | null | undefined;
  price: unknown;
  currency: Currency | string | null | undefined;
  areaSqm: unknown;
}): number | null {
  const price = Number(p.price === null || p.price === undefined ? NaN : String(p.price));
  if (!Number.isFinite(price) || price <= 0) return null;
  return propertyPriceImplausible(p) ? null : price;
}

/** Текст для агента: одна строка, без технических слов. */
export function apartmentPriceCurrencyHint(suspect: "LOOKS_USD" | "LOOKS_TJS"): string {
  return suspect === "LOOKS_USD"
    ? "Проверьте валюту: за квартиру такая цена в сомони слишком мала. Если это доллары, выберите «Доллары»"
    : "Проверьте валюту: за квартиру такая цена в долларах слишком велика. Если это сомони, выберите «Сомони»";
}
