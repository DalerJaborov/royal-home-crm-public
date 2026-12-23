import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { SellerObjectSummary } from "@royal-home/shared";

/** BRIEF-N N1.5 (24.12.2026): продавец всё рассказал боту, а полоса писала «пока не присылал фото и параметры». */
const h = vi.hoisted(() => ({ data: null as SellerObjectSummary | null }));
vi.mock("../../hooks/useSellerObject", async (orig) => ({
  ...(await orig<typeof import("../../hooks/useSellerObject")>()),
  useSellerObject: () => ({ data: h.data, isLoading: false }),
}));
const { SellerObjectStrip } = await import("./SellerObjectStrip");

const base: SellerObjectSummary = { clientId: "c", isSeller: true, photoCount: 0, planCount: 0, videoCount: 0, facts: null, properties: [] };
const render = () => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(SellerObjectStrip, { clientId: "c" })));

describe("SellerObjectStrip", () => {
  it("то, что продавец рассказал боту, видно в полосе", () => {
    h.data = { ...base, chatSummary: "Продаёт 3к · Сино · 55 тыс. $" };
    const html = render();
    expect(html).toContain("Продаёт 3к · Сино · 55 тыс. $");
    expect(html).not.toContain("пока не присылал");
  });
  it("совсем ничего не известно — прежняя честная строка", () => {
    h.data = { ...base, chatSummary: null };
    expect(render()).toContain("Продавец пока не присылал фото и параметры объекта");
  });
});
