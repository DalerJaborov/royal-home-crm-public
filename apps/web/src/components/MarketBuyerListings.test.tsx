import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { MarketBuyerListing, MarketBuyerListingsResponse, MarketBuyerSummary } from "@royal-home/shared";
import { marketContactText } from "@royal-home/shared";
import { MarketBuyerListingsView, marketBuyerLineText } from "./MarketBuyerListings";

const listing = (i: number): MarketBuyerListing => ({ id: `id-${i}`,
  source: i % 2 ? "paydo.tj" : "somon.tj", sourceUrl: `https://somon.tj/adv/${i}`, title: `Квартира ${i}`, priceTjs: 600000 + i,
  pricePerSqmTjs: 9500, areaSqm: 60 + i, rooms: 2, floor: 3, totalFloors: 9, districtName: "Сино", districtUnknown: false, seller: "owner", vsMedianPercent: null, reason: "Собственник, ваш район, в бюджете, размещено 2 дня назад", reasons: ["Ваш район", "В бюджете"], photos: [`https://cdn.paydo.tj/a/${i}.jpg`, `https://cdn.paydo.tj/b/${i}.jpg`], photoCount: 7, landmark: null,
  publishedAt: "2026-11-08T10:00:00.000Z", lastSeenAt: "2026-11-17T10:00:00.000Z", contact: null,
});
const ok = (n: number, over: Partial<MarketBuyerListingsResponse> = {}): MarketBuyerListingsResponse => ({
  status: "ok", criteria: ["район Сино", "2-комнатные"], total: n, totalIsLowerBound: false, budgetMaxTjs: 700000, market: null, ownersOnly: null, offset: 0, freshDays: 3, clientDistrictMissing: false, listings: Array.from({ length: n }, (_, i) => listing(i)), ...over,
});

describe("MarketBuyerListingsView", () => {
  it("подписывает, что объявления чужие, и называет площадку, цену и ссылку", () => {
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(2)} />);
    expect(html).toContain("Что есть на рынке");
    expect(html).toContain("не наши объекты");
    expect(html.match(/data-testid="market-card"/g)).toHaveLength(2);
    expect(html).not.toContain("С сайта");
    expect(html).toContain('aria-label="Написать продавцу в WhatsApp"');
    expect(html).toContain('href="https://somon.tj/adv/0"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Somon");
    expect(html).toContain("Paydo");
    expect(html).toContain("район Сино, 2-комнатные");
  });

  it("говорит, что показаны лучшие, если подходящих больше", () => {
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(10, { total: 27 })} />)).toContain("Показаны лучшие 10 из 27.");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(10, { total: 2000, totalIsLowerBound: true })} />)).toContain("из 2000+");
  });

  it("без пожеланий и без объявлений — человеческие пустые состояния; для не покупателя секции нет", () => {
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(0, { status: "no_criteria" })} />)).toContain("Укажите район или бюджет");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(0)} />)).toContain("нет подходящих объявлений");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(0, { status: "not_buyer" })} />)).toBe("");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(0, { status: "pending_acceptance" })} />)).toBe("");
  });
});

const summary = (over: Partial<MarketBuyerSummary> = {}): MarketBuyerSummary => ({
  status: "ok", districtName: "Сино", rooms: 2, count: 12, minSample: 8, medianPerSqmTjs: 10450, medianPriceTjs: 627000,
  budgetTjs: 700000, budgetVsMedianPercent: 12, ...over,
});

describe("строка рынка над списком (14.11.2026)", () => {
  it("называет типичную цену, число объявлений и бюджет выше/ниже в процентах", () => {
    const up = marketBuyerLineText(summary()) ?? "";
    expect(up).toContain("Сино, 2-комнатные");
    expect(up).toMatch(/627[\s  ]000/);
    expect(up).toContain("по 12 объявл.");
    expect(up).toContain("Бюджет клиента на 12% выше типичной цены.");
    expect(marketBuyerLineText(summary({ budgetVsMedianPercent: -7 }))).toContain("на 7% ниже");
    expect(marketBuyerLineText(summary({ budgetVsMedianPercent: 0 }))).toContain("равен типичной цене");
    expect(marketBuyerLineText(summary({ budgetVsMedianPercent: null }))).not.toContain("Бюджет клиента");
  });

  it("мало данных: честная подпись без чисел цены; нет района/комнат — просьба уточнить", () => {
    const few = marketBuyerLineText(summary({ status: "insufficient", count: 3, medianPriceTjs: null, medianPerSqmTjs: null, budgetVsMedianPercent: null })) ?? "";
    expect(few).toContain("данных мало");
    expect(few).toContain("нужно от 8");
    expect(few).not.toMatch(/\d{3}[\s  ]\d{3}/);
    expect(marketBuyerLineText(summary({ status: "no_segment", districtName: null }))).toContain("Укажите район и число комнат");
    expect(marketBuyerLineText(summary({ status: "no_segment", rooms: null }))).toContain("Укажите район и число комнат");
    // район и комнаты названы, а сегмента нет (дом, участок): подсказка была бы ложной
    expect(marketBuyerLineText(summary({ status: "no_segment", districtName: "Сомони", rooms: 2 }))).toBeNull();
  });

  it("строка показывается над списком и пропадает, когда сервер market не прислал; «—» в тексте нет", () => {
    const withLine = renderToStaticMarkup(<MarketBuyerListingsView data={ok(1, { market: summary() })} />);
    expect(withLine).toContain('data-testid="market-buyer-line"');
    // Строка стоит над списком, а не под ним.
    expect(withLine.indexOf("market-buyer-line")).toBeLessThan(withLine.indexOf('class="mk-cards"'));
    // Тексты новой строки без «—» (старая подпись секции с тире не в счёте).
    for (const m of [summary(), summary({ status: "insufficient" }), summary({ status: "no_segment" })]) expect(marketBuyerLineText(m) ?? "").not.toContain("—");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(1)} />)).not.toContain("market-buyer-line");
    // Строка видна и когда подходящих объявлений нет: рынок района известен.
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(0, { market: summary() })} />)).toContain("market-buyer-line");
  });
});

describe("строка «только собственники» (14.11.2026)", () => {
  it("честно говорит, сколько показано из скольких; без фильтра или без объявлений строки нет", () => {
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(2, { ownersOnly: { enabled: true, kept: 2, total: 9, owners: 2 } })} />);
    expect(html).toContain("Только собственники: 2 из 9.");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(2, { ownersOnly: { enabled: false, kept: 9, total: 9, owners: 9 } })} />)).not.toContain("Только собственники");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(0, { ownersOnly: { enabled: true, kept: 0, total: 0, owners: 0 } })} />)).not.toContain("Только собственники");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(2)} />)).not.toContain("Только собственники");
  });
});

describe("карточка с фото (24.12.2026)", () => {
  it("фото с числом фото, цена за м², строка «комнаты · площадь · этаж», дата целиком, ссылка без Referer", () => {
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(1)} />);
    expect(html).toContain('src="https://cdn.paydo.tj/a/0.jpg"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain("2</span>");
    // Значок показывает то, что реально откроется (2), а не счётчик площадки (7).
    expect(html).not.toContain("7</span>");
    expect(html).toContain("2-комн. · 60 м² · 3/9 этаж");
    expect(html).toContain("за м²");
    expect(html).toContain("размещено 08.11.2026");
  });

  it("без фото: заглушка «Нет фото», без кнопки просмотра", () => {
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(1, { listings: [{ ...listing(0), photos: [], photoCount: 0 }] })} />);
    expect(html).toContain("Нет фото");
    expect(html).not.toContain("mk-card-photo-btn");
  });

  it("повтор объявления на соседних страницах показывается один раз", async () => {
    const { uniqueListings } = await import("./MarketBuyerListings");
    expect(uniqueListings([listing(0), listing(1), listing(0)]).map((l) => l.sourceUrl)).toEqual(["https://somon.tj/adv/0", "https://somon.tj/adv/1"]);
  });
});

describe("лучшие варианты (24.12.2026)", () => {
  it("у каждого объявления видна причина; агентство с пометкой, а строка говорит, сколько агентств ниже", () => {
    const rows = [listing(0), { ...listing(1), seller: "agency" as const, reason: "Агентство, ваш район" }];
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(2, { listings: rows, ownersOnly: { enabled: false, kept: 2, total: 2, owners: 1 } })} />);
    expect(html.match(/data-testid="market-reasons"/g)).toHaveLength(2);
    expect(html).toContain("Район клиента");
    expect(html).toContain("Собственник");
    expect(html).toContain("Агентство");
    expect(html.match(/data-seller="agency"/g)).toHaveLength(1);
    expect(html).toContain("Позвонить");
    expect(html).toContain("Открыть объявление");
    expect(html).toContain("сначала собственники, ниже агентства");
  });
});

describe("узкий подбор (17.11.2026)", () => {
  it("объявление без района подписано «район не указан»; свежесть названа словами", () => {
    const rows = [listing(0), { ...listing(1), districtName: null, districtUnknown: true, reasons: ["Район не указан", "В бюджете"] }];
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(2, { listings: rows })} />);
    expect(html).toContain("Район не указан");
    expect(html).toContain("за последние 3 суток");
    expect(html).toContain("Размещены за последние 30 дней");
  });

  it("клиент без района: строка «подбор по всему городу»", () => {
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(1, { clientDistrictMissing: true })} />)).toContain("подбор по всему городу");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(1)} />)).not.toContain("market-district-missing");
  });

  it("«Показать ещё» есть, пока сервер говорит, что есть следующая страница; список — все загруженные страницы", () => {
    const more = { hasMore: true, loading: false, onMore: () => {} };
    const all = Array.from({ length: 12 }, (_, i) => listing(i));
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(10, { total: 27 })} listings={all} more={more} />);
    expect(html).toContain("Показать ещё");
    expect(html).toContain("Показаны лучшие 12 из 27.");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(10, { total: 27 })} more={{ ...more, hasMore: false }} />)).not.toContain("Показать ещё");
    expect(renderToStaticMarkup(<MarketBuyerListingsView data={ok(10, { total: 27 })} more={{ ...more, failed: true }} />)).toContain("нажмите кнопку ещё раз");
  });
});

describe("действия и отметка «уже связывались» (17.11.2026)", () => {
  it("у каждого объявления: WhatsApp, «Позвонить» (Somon) или «Номер на сайте» (Paydo) и ссылка", () => {
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(2)} clientId="c1" />);
    expect(html.match(/aria-label="Написать продавцу в WhatsApp"/g)).toHaveLength(2);
    expect(html).toContain("Позвонить");
    expect(html).toContain("Номер на сайте");
    expect(html.match(/Открыть объявление</g)).toHaveLength(2);
  });

  it("отметка видна под строкой; текст без «—» и без номера", () => {
    const contact = { action: "PHONE" as const, agentName: "Фарида", byMe: false, at: "2026-11-17T06:00:00.000Z" };
    const html = renderToStaticMarkup(<MarketBuyerListingsView data={ok(1, { listings: [{ ...listing(0), contact }] })} />);
    expect(html).toContain("Номер уже взят: Фарида");
    expect(marketContactText({ ...contact, byMe: true }, "17.11")).toBe("Вы уже брали номер, 17.11");
    expect(marketContactText({ ...contact, action: "WHATSAPP" }, "17.11")).toBe("Продавцу уже писали в WhatsApp: Фарида, 17.11");
    expect(marketContactText({ ...contact, action: "OWNER_LEAD" }, "17.11")).toContain("Продавца уже ведёт Фарида");
    for (const a of ["PHONE", "WHATSAPP", "OWNER_LEAD"] as const) expect(marketContactText({ ...contact, action: a }, "17.11")).not.toContain("—");
  });
});
