import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MarketOverpricedItem, MarketOverpricedResponse } from "@royal-home/shared";
import { MarketOverpricedView } from "./MarketOverpriced";

const item = (i: number, over: Partial<MarketOverpricedItem> = {}): MarketOverpricedItem => ({
  propertyId: `id-${i}`, shortId: 100 + i, title: `Квартира ${i}`, districtName: "Сино", rooms: 2, areaSqm: 60, askingPriceTjs: 900000,
  estimatedPriceTjs: 627000, diffPercent: 43, sampleSize: 12, basis: "Сино, 2-комнатные", coverThumbUrl: null, reviewRecipientId: "agent-other", ...over,
});
const data = (items: MarketOverpricedItem[], over: Partial<MarketOverpricedResponse> = {}): MarketOverpricedResponse => ({
  minSample: 8, thresholdPercent: 10, checked: 20, withoutData: 4, truncated: false, items, ...over,
});
const render = (d: MarketOverpricedResponse, opts: { shown?: number; myAgentId?: string | null; canPropose?: boolean } = {}) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <MarketOverpricedView data={d} shown={opts.shown} onMore={() => {}} myAgentId={opts.myAgentId ?? null} canPropose={opts.canPropose ?? false} />
      </MemoryRouter>
    </QueryClientProvider>
  );

describe("MarketOverpricedView (наши объекты дороже рынка)", () => {
  it("карточка: ссылка на объект, фото, значок процента, номер, район, комнаты, цена и ориентир рынка", () => {
    const html = render(data([item(1, { coverThumbUrl: "/uploads/t.jpg" })]));
    expect(html).toContain('href="/properties/101"');
    expect(html).toContain('src="/uploads/t.jpg"');
    expect(html).toContain("lazy");
    expect(html).toContain("+43%");
    expect(html).toContain("2 комн. · Сино");
    expect(html).toMatch(/900[\s  ]000/);
    expect(html).toMatch(/рынок ≈ 627[\s  ]000/);
    expect(html).toContain("по 12 объявл.");
  });

  it("нет фото — заглушка общего компонента фото объекта вместо картинки", () => {
    const html = render(data([item(1)]));
    expect(html).not.toContain("<img");
    expect(html).toContain("Нет фото");
  });

  it("подпись честно говорит про прикидку и что цены объявлений не цены сделок", () => {
    const html = render(data([item(1)]));
    expect(html).toContain("Это прикидка");
    expect(html).toContain("не цены сделок");
    expect(html).toContain("больше чем на 10% выше");
  });

  it("кнопка «Предложить снизить цену» — только с правом и только на чужом объекте; кнопка не внутри ссылки", () => {
    const withRight = render(data([item(1)]), { canPropose: true, myAgentId: "me" });
    expect(withRight).toContain("Предложить снизить цену");
    expect(withRight.match(/<a [^>]*>[\s\S]*?<\/a>/g)?.some((a) => a.includes("<button"))).toBe(false);
    expect(render(data([item(1)]), { canPropose: false, myAgentId: "me" })).not.toContain("Предложить снизить цену");
  });

  it("свой объект: вместо кнопки ссылка «Разобрать цену»", () => {
    const html = render(data([item(1, { reviewRecipientId: "me" })]), { canPropose: true, myAgentId: "me" });
    expect(html).not.toContain("Предложить снизить цену");
    expect(html).toContain("Разобрать цену");
  });

  it("suspect: «Проверьте карточку» и ссылка проверить, БЕЗ кнопки «снизить цену» и без процента; идут после обычных", () => {
    const html = render(data([item(1, { suspect: true, diffPercent: 160 }), item(2, { diffPercent: 20 })]), { canPropose: true, myAgentId: "me" });
    expect(html).toContain("Проверьте карточку");
    expect(html).toContain("Проверить карточку");
    expect(html).not.toContain("+160%");
    expect(html).toContain("+20%");
    expect(html.indexOf("/properties/102")).toBeLessThan(html.indexOf("/properties/101"));
    // Кнопка одна — у обычного объекта, у suspect её нет.
    expect(html.match(/Предложить снизить цену/g)?.length).toBe(1);
  });

  it("порция: первые шесть, «Все N →», число в заголовке; пометка о пределе выборки", () => {
    const many = Array.from({ length: 8 }, (_, i) => item(i));
    const html = render(data(many), { shown: 6 });
    expect(html.match(/market-overpriced-card/g)?.length).toBe(6);
    expect(html).toContain("Все 8 →");
    expect(render(data(many, { truncated: true }), { shown: 8 })).toContain("проверены самые свежие");
    expect(render(data(many), { shown: 8 })).not.toContain("Все 8 →");
  });

  it("пусто — блок не рисуется вовсе", () => {
    expect(render(data([]))).toBe("");
  });
});
