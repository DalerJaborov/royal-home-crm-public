import type { Currency } from "@royal-home/shared";
import { prisma } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { fromTjs, loadMoneyContext, roundMoney, toTjs, type MoneyContext } from "./money.js";
import { mentionsRudakiDistrict, RUDAKI_DISTRICT_NAME } from "./serviceArea.js";

/** Определяет район CRM по строке адреса сайта. Возвращает matched=false, если
 * совпадения нет — тогда используем первый район как заглушку, а к адресу
 * добавляем «(проверьте район)». */
/** Общая для приёма объектов сайта (routes/webhooks.ts) и «Принять» правку сайта ниже. */
export function resolveDistrict(location: string, districts: { id: string; name: string }[]): { id: string; matched: boolean } {
  const norm = location.toLowerCase();
  for (const d of districts) {
    // «Сино, пр. Рудаки 45» — проспект, а не район Рудаки (зона с 15.11.2026, lib/serviceArea.ts).
    if (d.name === RUDAKI_DISTRICT_NAME ? mentionsRudakiDistrict(location) : norm.includes(d.name.toLowerCase())) return { id: d.id, matched: true };
  }
  // «И. Сомони» на сайте = «Исмоили Сомони» в CRM
  if (norm.includes("сомони")) {
    const m = districts.find((d) => d.name.toLowerCase().includes("сомони"));
    if (m) return { id: m.id, matched: true };
  }
  return { id: districts[0]?.id ?? "", matched: false };
}

/** Сайт присылает значение поля либо как есть, либо как `{from, to}` (см.
 *  formatChangeValue в SiteChanges.tsx) — разворачиваем до того, как писать в Property. */
function unwrapSiteChangeValue(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const rec = v as Record<string, unknown>;
    if ("to" in rec) return rec.to;
    if ("new" in rec) return rec.new;
    if ("after" in rec) return rec.after;
  }
  return v;
}

/**
 * «Принять» правку сайта (action UPDATED) должно применить к Property РОВНО то, что
 * сайт прислал в `changes` — не больше. Белый список полей и осторожность с
 * district/districtId — та же, что в routes/webhooks.ts `/site-listing-upserted`: район
 * переписываем только при уверенном совпадении названия, иначе оставляем прежний
 * (resolveDistrict иначе вернул бы districts[0] — заведомо чужой район).
 * Неизвестные/нераспознанные ключи (например editedBy, status) молча пропускаются:
 * это метаданные или поля, которыми управляет только CRM, а не сайт.
 */
/**
 * ЦЕНА С САЙТА НЕ ДВИГАЛАСЬ (ревью #678). Сайт всегда шлёт цену в сомони; у долларового объекта CRM переводит её в
 * доллары по курсу СЕГОДНЯ, и каждая правка на сайте (хоть опечатка в описании) давала ±0,01–0,05 $ — а это смена
 * цены со всей цепочкой: подпись, посты, «цена снижена», перерисовка обложки, проверка кадров. Совпадение в сомони
 * с точностью до 1 сомони или 0,5 % (тот же допуск, что в `crmDiffersFromSiteChanges` ниже) — цену не пишем.
 * Одно правило на вебхук сайта, «Принять правку сайта» и «Разобрать все».
 */
export function sitePriceUnchanged(current: { price: { toString(): string } | number; currency: string }, siteTjs: number, money: MoneyContext): boolean {
  const now = current.currency === "USD" ? toTjs(Number(current.price.toString()), "USD", money) : Number(current.price.toString());
  if (!Number.isFinite(now)) return false;
  return Math.abs(now - siteTjs) <= Math.max(1, current.currency === "USD" ? siteTjs * 0.005 : 0);
}

export async function buildPropertyUpdateFromSiteChanges(
  changes: Record<string, unknown>,
  propertyCurrency: Currency | string,
  /** Нынешняя цена объекта: та же сумма с сайта (с допуском) цену не трогает. Без неё — пишем как пришло (сверка). */
  current?: { price: { toString(): string } | number; currency: string }
): Promise<Prisma.PropertyUncheckedUpdateInput> {
  const data: Prisma.PropertyUncheckedUpdateInput = {};

  if ("price" in changes) {
    const v = unwrapSiteChangeValue(changes.price);
    const n = typeof v === "number" ? v : Number(v);
    // Цена с сайта — ВСЕГДА в сомони (ночная проверка 24.09.2026): CRM сама шлёт
    // на сайт `priceInTjs` (lib/siteSync.ts), а объекты, заведённые на сайте,
    // создаются с currency: "TJS" (webhooks.ts). Объект же в CRM может быть в
    // долларах — и число писалось в `price` как есть: 85 000 $ после «Принять»
    // становились 850 000 $ (сомони, записанные как доллары). Переводим в валюту
    // объекта тем же курсом и тем же правилом, что и везде (lib/money.ts). Ноль
    // и отрицательное — не цена, а пустое поле на сайте: не принимаем.
    if (Number.isFinite(n) && n > 0) {
      const ctx = await loadMoneyContext();
      if (current && sitePriceUnchanged(current, n, ctx)) {
        // та же цена — ничего не пишем
      } else if (propertyCurrency === "USD") {
        data.price = roundMoney(fromTjs(n, "USD", ctx));
      } else {
        data.price = n;
      }
    }
  }
  if ("address" in changes) {
    const v = unwrapSiteChangeValue(changes.address);
    if (typeof v === "string" && v.trim()) data.address = v;
  }
  if ("description" in changes) {
    const v = unwrapSiteChangeValue(changes.description);
    if (typeof v === "string" || v === null) data.description = v as string | null;
  }
  if ("area" in changes || "areaSqm" in changes) {
    const v = unwrapSiteChangeValue("areaSqm" in changes ? changes.areaSqm : changes.area);
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n) && n > 0) data.areaSqm = n;
  }
  if ("rooms" in changes) {
    const v = unwrapSiteChangeValue(changes.rooms);
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n) && n >= 0) data.rooms = Math.trunc(n);
  }
  if ("district" in changes) {
    const v = unwrapSiteChangeValue(changes.district);
    if (typeof v === "string" && v.trim()) {
      const districts = await prisma.district.findMany({ select: { id: true, name: true } });
      const { id, matched } = resolveDistrict(v, districts);
      if (matched) data.districtId = id;
    }
  }

  return data;
}

/** Правку приняли, но с тех пор поле в CRM поменяли: такая же правка с сайта — уже новое событие (26.12.2026). */
export async function crmDiffersFromSiteChanges(propertyId: string, changes: Record<string, unknown> | null): Promise<boolean> {
  const property = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!property || !changes) return false;
  const wanted = await buildPropertyUpdateFromSiteChanges(changes, property.currency);
  return Object.entries(wanted).some(([field, value]) => {
    const now = property[field as keyof typeof property];
    if (typeof value !== "number") return now !== value;
    // Долларовая цена пересчитана из сомони: сдвиг курса за день — не правка человека.
    const slack = field === "price" && property.currency === "USD" ? value * 0.005 : 0;
    return now === null || Math.abs(Number(now) - value) > slack;
  });
}
