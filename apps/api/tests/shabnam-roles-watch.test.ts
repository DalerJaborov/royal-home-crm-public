import { describe, expect, it } from "vitest";

/**
 * СТОРОЖА ШАБНАМ (28.11.2026): цена не по рынку (порог, n, распределение) и разбор слабого звонка — чистые части.
 */
const { pickPriceAlerts, priceAlertText, PRICE_ALERT_MIN_N } = await import("../src/lib/shabnamRoles/priceWatch.js");
const { coachText } = await import("../src/lib/shabnamRoles/callCoach.js");
const { aiSignsIn } = await import("../src/lib/shabnamRoles/plainText.js");
const { compareFromRows, isOwnerBy, plausible } = await import("../src/lib/shabnamRoles/marketCompare.js");
const { freshText, mention } = await import("../src/lib/shabnamRoles/celebrate.js");

const now = new Date();
function rows(n: number, perSqm: number, district = "Сино", rooms = 2) {
  return Array.from({ length: n }, (_, i) => ({
    source: "somon", districtName: district, rooms, repair: null, areaSqm: 60, priceTjs: perSqm * 60 + i * 600,
    pricePerSqmTjs: perSqm + i * 10, floor: 3, firstSeenAt: now, lastSeenAt: now, sellerId: `s${i}`,
  }));
}
const flat = (askingPriceTjs: number, extra: Partial<{ districtName: string; rooms: number }> = {}) => ({
  id: "p1", shortId: 55, title: "2-комн, Сино", rooms: 2, areaSqm: 60, askingPriceTjs, condition: null, districtName: "Сино", agentId: "a1", ...extra,
});

describe("цена не по рынку", () => {
  it("на 30% дороже медианы при n ≥ порога — предупреждение с распределением", () => {
    const alerts = pickPriceAlerts([flat(10_000 * 60 * 1.3)], rows(20, 10_000));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.diffPercent).toBeGreaterThanOrEqual(25);
    expect(alerts[0]!.values).toHaveLength(20);
    const text = priceAlertText(alerts[0]!);
    expect(text).toMatch(/дороже/);
    expect(text).toMatch(/n = 20/);
    expect(aiSignsIn(text.replace(/<[^>]+>/g, ""))).toEqual([]);
  });

  it("сильно дешевле — тоже предупреждение, другим текстом", () => {
    const [a] = pickPriceAlerts([flat(10_000 * 60 * 0.7)], rows(20, 10_000));
    expect(a!.diffPercent).toBeLessThan(0);
    expect(priceAlertText(a!)).toMatch(/дешевле/);
  });

  it("в пределах порога или мало объявлений — молчим", () => {
    expect(pickPriceAlerts([flat(10_000 * 60 * 1.05)], rows(20, 10_000))).toHaveLength(0);
    expect(pickPriceAlerts([flat(10_000 * 60 * 1.5)], rows(PRICE_ALERT_MIN_N - 1, 10_000))).toHaveLength(0);
    expect(pickPriceAlerts([flat(10_000 * 60 * 1.5, { districtName: "Шохмансур" })], rows(20, 10_000))).toHaveLength(0);
  });
});

describe("тренер по звонкам", () => {
  it("что хорошо, где потеряли, совет; несколько звонков одним сообщением", () => {
    const call = (id: string, score: number) => ({
      id, score, clientCode: "ПК-000530", coaching: "В конце предложите два времени показа.",
      flags: { greeted: true, foundNeed: true, presentedValue: false, handledObjection: false, agreedNextStep: false },
    });
    const one = coachText([call("1", 42)]);
    expect(one).toMatch(/балл 42 из 100/);
    expect(one).toMatch(/Хорошо: поздоровались/);
    expect(one).toMatch(/Где потеряли/);
    expect(one).toMatch(/Совет: В конце/);
    const many = coachText([call("1", 42), call("2", 30), call("3", 20), call("4", 10)]);
    expect(many).toMatch(/их 4/);
    expect(many).toMatch(/Остальные 1/);
    expect(aiSignsIn(many.replace(/<[^>]+>/g, ""))).toEqual([]);
  });
});

describe("аналитик рынка: три способа «собственник»", () => {
  const at = new Date("2026-11-28T10:00:00Z");
  const row = (i: number, sellerId: string, isAgency: boolean, perSqm: number) => ({
    source: "paydo", sellerId, sellerPhone: null, isAgency, priceTjs: perSqm * 70, areaSqm: 70, pricePerSqmTjs: perSqm + i, lastSeenAt: at,
  });
  const owners = Array.from({ length: 10 }, (_, i) => row(i, `own${i}`, false, 12_000));
  const bigNoFlag = Array.from({ length: 10 }, (_, i) => row(i, "big", false, 14_000));
  const flagged = Array.from({ length: 10 }, (_, i) => row(i, `ag${i}`, true, 14_000));
  const counts = new Map<string, number>([...owners.map((r) => [`paydo:${r.sellerId}`, 1] as const), ["paydo:big", 523], ...flagged.map((r) => [`paydo:${r.sellerId}`, 1] as const)]);

  it("флаг площадки ненадёжен: продавец с 523 объявлениями без флага — «собственник» только по флагу", () => {
    expect(isOwnerBy("flag", { isAgency: false }, 523)).toBe(true);
    expect(isOwnerBy("crm", { isAgency: false }, 523)).toBe(false);
    expect(isOwnerBy("strict", { isAgency: false }, 2)).toBe(false);
    expect(isOwnerBy("strict", { isAgency: false }, 1)).toBe(true);
  });

  it("сводка называет способ, n и разницу; выбросы отсечены", () => {
    const res = compareFromRows([...owners, ...bigNoFlag, ...flagged, row(0, "x", false, 500_000)], counts);
    expect(res.dropped).toBe(1);
    const strict = res.methods.find((m) => m.method === "strict")!;
    expect(strict.owners.n).toBe(10);
    expect(strict.realtorsAbovePercent).toBeGreaterThan(10);
    const flag = res.methods.find((m) => m.method === "flag")!;
    expect(flag.owners.n).toBe(20);
    expect(res.caveat).toMatch(/двух площадках/);
    expect(plausible({ priceTjs: 70_000, areaSqm: 50, pricePerSqmTjs: 1400 })).toBe(false);
  });

  it("мало объявлений — чисел нет", () => {
    expect(compareFromRows(owners.slice(0, 3), counts).all.medianPerSqmTjs).toBeNull();
  });
});

describe("поздравления: каждый раз новые слова", () => {
  it("не повторяет недавние тексты и отмечает человека ссылкой", () => {
    const parts = [["Ура."], ["{who} закрыл(а) {obj}.", "{obj} продан, спасибо {who}."], ["Так держать.", "Гордимся."]];
    const vars = { who: mention("Мадина", "123"), obj: "ОБ-31" };
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) seen.push(freshText(parts, vars, seen));
    expect(new Set(seen).size).toBe(4);
    expect(seen[0]).toContain('href="tg://user?id=123"');
    for (const t of seen) expect(aiSignsIn(t.replace(/<[^>]+>/g, ""))).toEqual([]);
  });
});

describe("обещания: срок из слов", () => {
  // 28.11.2026 10:00 по Душанбе = 05:00 UTC.
  const at = new Date("2026-11-28T05:00:00Z");
  it("«завтра скину» — завтра 12:00 Душанбе; «позвоню вечером» — сегодня 19:00; «через 2 часа отправлю»", async () => {
    const { promiseDueAt } = await import("../src/lib/shabnamRoles/promises.js");
    expect(promiseDueAt("Завтра скину документы", at)?.toISOString()).toBe("2026-11-29T07:00:00.000Z");
    expect(promiseDueAt("позвоню вечером клиенту", at)?.toISOString()).toBe("2026-11-28T14:00:00.000Z");
    expect(promiseDueAt("через 2 часа отправлю", at)?.toISOString()).toBe("2026-11-28T07:00:00.000Z");
  });
  it("без глагола-действия или без срока — не обещание", async () => {
    const { promiseDueAt } = await import("../src/lib/shabnamRoles/promises.js");
    expect(promiseDueAt("завтра будет дождь", at)).toBeNull();
    expect(promiseDueAt("скину документы", at)).toBeNull();
  });
});

describe("потерянные клиенты и «почему не продаётся»", () => {
  it("шаг, у кого, совет по самому большому шагу", async () => {
    const { lostClientsText } = await import("../src/lib/shabnamRoles/lostClients.js");
    const text = lostClientsText({
      from: "21.11.2026", to: "28.11.2026", total: 7, bySteps: { no_contact: 1, after_call: 2, after_showing: 4 },
      byAgent: [{ name: "Мадина", n: 4 }], topReasons: [{ text: "дорого", n: 3 }],
    });
    expect(text).toMatch(/после показа 4/);
    expect(text).toMatch(/Теряем после показа/);
    expect(aiSignsIn(text.replace(/<[^>]+>/g, ""))).toEqual([]);
  });
  it("совет: дорогая цена важнее всего", async () => {
    const { whyAdvice } = await import("../src/lib/shabnamRoles/whyNotSelling.js");
    const base = { code: "ОБ-55", title: "x", daysListed: 90, views30: 300, contactClicks30: 2, showings: 0, redFlags: [], medianPerSqm: 9000, n: 30 };
    expect(whyAdvice({ ...base, diffPercent: 22 })).toMatch(/выше похожих/);
    expect(whyAdvice({ ...base, diffPercent: 3 })).toMatch(/смотрят, но не звонят/);
  });
});
