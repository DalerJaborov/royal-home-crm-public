import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { customerShownPropertyPrice, propertyPriceImplausible } from "@royal-home/shared";

/**
 * СТОРОЖ ОДНОЙ ДВЕРИ: ЦЕНА ОБЪЕКТА ДЛЯ КЛИЕНТА (ревью 09.12.2026). Правило «сомнительную цену клиенту не называем»
 * (`propertyPriceImplausible`) стояло только у фактов лички, а та же цена уходила карточкой в чат сайта
 * (propertyShowcase), строкой объекта в промт бота (sharedMedia.describeProperty) и голосом робота и СМС на звонке
 * (liveVoicePropertyTools). Теперь каждый из этих путей берёт цену только через `customerShownPropertyPrice`.
 *
 * Сторож читает исходники: любое чтение `<что-то>.price` в этих файлах должно стоять в строке с вызовом двери или быть
 * в списке исключений ниже С ПРИЧИНОЙ. Новый `Number(p.price).toLocaleString(...)` мимо двери краснит прогон.
 * Проверено внесением поломки: возврат прежней строки цены в toPropertyCard даёт красный тест (журнал 09.12).
 */
const DOOR = "customerShownPropertyPrice(";
const FILES = [
  "../src/lib/customerPropertyFacts.ts",
  "../src/messengers/propertyShowcase.ts",
  "../src/messengers/sharedMedia.ts",
  "../src/lib/telephony/liveVoicePropertyTools.ts",
] as const;

/** Переменные, в которых цена УЖЕ прошла дверь или не является ценой объекта. */
const SAFE_OWNERS = new Set([
  "facts", // CustomerPropertyFacts (выход двери в customerPropertyFacts.ts) и разбор подписи рекламы в sharedMedia (приметы для поиска)
  "base", // GuardPropertyFacts — цена уже из двери (liveVoicePropertyTools.guardFacts)
  "args", // слова звонящего, а не цена объекта
]);

/** Строки, где цену читают мимо двери намеренно. Подстрока строки → причина. Пустая причина не принимается. */
const EXCEPTIONS: Record<string, string> = {
  "const amount = row.price.toString();": "сырое значение; клиенту уходит только после проверки дверью ниже (`shown !== null`)",
  "const reason = propertyPriceImplausible({ type: row.type ?? null, price: row.price.toString()": "запись в журнал ошибок для сотрудников: им нужна причина",
  "priceText(p.price, p.currency),": "describeDiscussedProperties — строка для агента после звонка, не для клиента",
};

const PRICE_READ = /([A-Za-z_$][\w$]*)\??\.price\b/gu;

function offenders(source: string): string[] {
  const found: string[] = [];
  source.split(/\r?\n/u).forEach((line, index) => {
    // Комментарий целой строкой не код; хвостовой «//» не режем: в строке бывает адрес https://… перед чтением цены.
    if (/^\s*(?:\/\/|\*|\/\*)/u.test(line)) return;
    const code = line;
    for (const match of code.matchAll(PRICE_READ)) {
      if (SAFE_OWNERS.has(match[1])) continue;
      if (code.includes(DOOR)) continue;
      if (Object.keys(EXCEPTIONS).some((key) => code.includes(key))) continue;
      found.push(`${index + 1}: ${line.trim()}`);
    }
  });
  return found;
}

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("цена объекта клиенту — одна дверь", () => {
  it.each(FILES)("%s: цена объекта читается только через customerShownPropertyPrice", (rel) => {
    const source = read(rel);
    expect(source).toContain(DOOR);
    expect(offenders(source)).toEqual([]);
  });

  it("исключения живые и с причиной: устаревшую строку из списка надо убрать", () => {
    const all = FILES.map(read).join("\n");
    for (const [key, reason] of Object.entries(EXCEPTIONS)) {
      expect(reason.trim().length, key).toBeGreaterThan(10);
      expect(all.includes(key), `исключение больше не встречается в коде: ${key}`).toBe(true);
    }
  });

  it("сторож краснеет на цене мимо двери (поломка нарочно)", () => {
    const broken = read("../src/messengers/propertyShowcase.ts").replace(
      /const price = shown === null[^\n]*/u,
      'const price = `${Number(property.price).toLocaleString("ru-RU")} с.`;',
    );
    expect(offenders(broken)).toHaveLength(1);
    expect(offenders('const spoken = spokenPrice(Number(p.price), p.currency, "ru");')).toHaveLength(1);
  });

  it("дверь: сомнительная цена → null, обычная → число, пустая → null", () => {
    expect(customerShownPropertyPrice({ type: "APARTMENT", price: "6500", currency: "TJS", areaSqm: "59" })).toBeNull();
    expect(customerShownPropertyPrice({ type: "APARTMENT", price: "126000", currency: "TJS", areaSqm: "100" })).toBeNull();
    expect(customerShownPropertyPrice({ type: "APARTMENT", price: "520000", currency: "TJS", areaSqm: "64" })).toBe(520000);
    expect(customerShownPropertyPrice({ type: "LAND", price: "0", currency: "TJS", areaSqm: null })).toBeNull();
    // Дверь и правило согласны между собой на тех же входах.
    for (const p of [{ type: "HOUSE", price: "90000", currency: "TJS", areaSqm: "200" }, { type: "APARTMENT", price: "65000", currency: "USD", areaSqm: "70" }]) {
      expect(customerShownPropertyPrice(p) === null).toBe(propertyPriceImplausible(p) !== null);
    }
  });
});

describe("пути к клиенту: сомнительная цена не уходит", () => {
  it("СМС после звонка: строка объекта без цены", async () => {
    const { propertiesSmsText } = await import("../src/lib/telephony/liveVoicePropertyTools.js");
    const text = propertiesSmsText([{ id: "p1", siteListingId: 236, publishedOnSite: true, instagramUrl: null, type: "APARTMENT", rooms: 2,
      areaSqm: "59", price: "6500", currency: "TJS", district: { name: "Сино" } }]);
    expect(text).not.toMatch(/6\s?500/u);
    expect(text).toMatch(/2-комн\./u);
  });

  it("строка объекта для бота: «цену уточнит агент» вместо 6 500", async () => {
    const { describeProperty } = await import("../src/messengers/sharedMedia.js");
    const line = describeProperty({ rooms: 2, type: "APARTMENT", areaSqm: "59", price: "6500", currency: "TJS", status: "AVAILABLE",
      district: { name: "Сино" }, shortId: 236 });
    expect(line).not.toMatch(/6\s?500/u);
    expect(line).toMatch(/уточнит специалист/u);
    const ok = describeProperty({ rooms: 2, type: "APARTMENT", areaSqm: "64", price: "520000", currency: "TJS", status: "AVAILABLE",
      district: { name: "Сино" }, shortId: 237 });
    expect(ok).toMatch(/520\s000 с\./u);
  });
});
