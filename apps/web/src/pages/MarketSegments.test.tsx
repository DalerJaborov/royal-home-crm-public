import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MarketSegmentsResponse, MarketSegmentStat } from "@royal-home/shared";

const segmentsState: { data: MarketSegmentsResponse | undefined } = { data: undefined };

vi.mock("../hooks/useMarket", () => ({
  useMarketSegments: () => ({ data: segmentsState.data, isError: false, fetchStatus: "idle", refetch: () => {} }),
  useMarketSegmentSeries: () => ({
    data: { series: { "Сино|2": [{ day: "2026-11-20", v: 8000 }, { day: "2026-12-04", v: 8320 }] } },
  }),
  useMarketOverpriced: () => ({ data: undefined, isError: false, fetchStatus: "fetching", refetch: () => {} }),
  useMarketPriceReview: () => ({ mutate: () => {}, isPending: false, data: undefined }),
}));
vi.mock("../hooks/useDistricts", () => ({
  useDistricts: () => ({
    data: [
      { id: "1", name: "Сино", city: "Душанбе" },
      { id: "2", name: "Фирдавси", city: "Душанбе" },
      { id: "3", name: "Худжанд-центр", city: "Худжанд" },
    ],
  }),
}));

const { MarketSegments, MarketSegmentsView } = await import("./MarketSegments");

const seg = (over: Partial<MarketSegmentStat>): MarketSegmentStat => ({
  key: "Сино|2|RENOVATED", districtName: "Сино", rooms: 2, repair: "RENOVATED", count: 12, enough: true,
  medianPerSqmTjs: 13500, averagePerSqmTjs: 13900, medianPriceTjs: 810000, averagePriceTjs: 835000,
  freshestSeenAt: "2026-11-09T10:00:00.000Z", newLast7Days: 3, ...over,
});

const data = (segments: MarketSegmentStat[], over: Partial<MarketSegmentsResponse> = {}): MarketSegmentsResponse => ({
  minSample: 8, windowDays: 45, city: "Душанбе", truncated: false,
  sources: [{ source: "somon.tj", count: 30 }, { source: "paydo.tj", count: 10 }], segments, ...over,
});

const renderPage = () =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <MarketSegments />
      </MemoryRouter>
    </QueryClientProvider>
  );

describe("страница «Цены рынка»", () => {
  it("нет слова «средняя» и звёздочки, нет родных <select>, «Как считаем» свёрнуто", () => {
    segmentsState.data = data([seg({}), seg({ key: "k2", rooms: 3, repair: null })]);
    const html = renderPage();
    expect(html).not.toMatch(/средняя|средней цен|средние цен/i);
    expect(html).not.toContain("*");
    expect(html).not.toContain("<select");
    expect(html).toMatch(/<details class="ry-mk-how"><summary>Как считаем<\/summary>/);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
  });

  it("сбор площадки стоит: над ценами честная дата; всё свежее — строки нет", () => {
    segmentsState.data = data([seg({})], { staleSources: [{ source: "somon.tj", lastSeenAt: "2026-11-13T20:00:00.000Z" }] });
    expect(renderPage()).toContain("Данные Somon от 14.11.2026: новых объявлений с тех пор нет, цены могли измениться.");
    segmentsState.data = data([seg({})], { staleSources: [] });
    expect(renderPage()).not.toContain("market-stale");
    segmentsState.data = data([seg({})]);
    expect(renderPage()).not.toContain("market-stale");
  });

  it("фильтры: кнопки на ПК (район, комнаты, дом, ремонт) и выборы из списка на телефоне; Худжанд в районах не нужен", () => {
    segmentsState.data = data([seg({})]);
    const html = renderPage();
    expect(html).toContain("ry-mk-filters");
    expect(html.match(/role="radiogroup"/g)?.length).toBe(4);
    expect(html).toContain("Фирдавси");
    expect(html).not.toContain("Худжанд-центр");
    // Телефонный набор — четыре выбора из списка.
    expect(html.match(/class="ry-picker"/g)?.length).toBe(4);
  });

  it("карточки сегментов: цена за м², «обычно», линия динамики из общего ряда; один запрос рядов на всю страницу", () => {
    segmentsState.data = data([seg({}), seg({ key: "k3", rooms: 3 })]);
    const html = renderPage();
    expect(html.match(/market-segment-card/g)?.length).toBe(2);
    expect(html).toMatch(/13[\s  ]500/);
    expect(html).toMatch(/обычно 810[\s  ]000/);
    // Сино|2 — линия с +4%; Сино|3 ряда нет — «динамика копится».
    expect(html).toContain("+4%");
    expect(html).toContain("динамика копится");
  });
});

describe("MarketSegmentsView", () => {
  const render = (d: MarketSegmentsResponse, shown = 30, extra: Partial<Parameters<typeof MarketSegmentsView>[0]> = {}) =>
    renderToStaticMarkup(<MarketSegmentsView data={d} shown={shown} onMore={() => {}} {...extra} />);

  it("сегмент с достаточной выборкой: заголовок, район, цена за м², «обычно», число объявлений и новые за неделю", () => {
    const html = render(data([seg({})]));
    expect(html).toContain("2 комн. · с ремонтом");
    expect(html).toContain("Сино");
    expect(html).toContain("12 объявл.");
    expect(html).toContain("+3 за неделю");
    expect(html).toContain('data-enough="true"');
    expect(html).not.toContain("Данных мало");
    expect(html).toContain("Somon 30 · Paydo 10");
  });

  it("сегмент меньше порога — «Данных мало: 5 из 8 нужных» и никаких цифр цены", () => {
    const html = render(
      data([seg({ count: 5, enough: false, repair: null, medianPerSqmTjs: null, averagePerSqmTjs: null, medianPriceTjs: null, averagePriceTjs: null })])
    );
    expect(html).toContain("Данных мало: 5 из 8 нужных");
    expect(html).toContain('data-enough="false"');
    expect(html).toContain("ремонт не указан");
    expect(html).not.toContain("/м²");
  });

  it("нет цены за м² — «цена за м² указана не везде», крупно цена объекта", () => {
    const html = render(data([seg({ medianPerSqmTjs: null })]));
    expect(html).toContain("цена за м² указана не везде");
    expect(html).toMatch(/810[\s  ]000/);
  });

  it("при фильтре дома объяснение про Somon лежит внутри «Как считаем», а не отдельным абзацем", () => {
    const withFilter = render(data([seg({})]), 30, { buildingFilter: true });
    expect(withFilter).toContain("У Somon нет признака");
    expect(withFilter.indexOf("У Somon нет признака")).toBeGreaterThan(withFilter.indexOf("Как считаем"));
    expect(render(data([seg({})]))).not.toContain("У Somon нет признака");
  });

  it("список ограничен: лишнее за «Показать ещё»; пусто — понятная фраза и «Сбросить»", () => {
    const many = Array.from({ length: 5 }, (_, i) => seg({ key: `k${i}`, rooms: i + 1 }));
    const html = render(data(many), 3);
    expect(html.match(/market-segment-card/g)?.length).toBe(3);
    expect(html).toContain("Показать ещё · 2");
    const empty = render(data([]), 30, { onReset: () => {} });
    expect(empty).toContain("По этим условиям объявлений нет");
    expect(empty).toContain("Сбросить");
  });
});
