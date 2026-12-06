import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { MarketSeriesPoint } from "@royal-home/shared";
import { MarketSparkline, sparklinePath, sparklineSummary } from "./MarketSparkline";

const series = (values: number[]): MarketSeriesPoint[] =>
  values.map((v, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, v }));

describe("sparklineSummary", () => {
  it("0 и 1 точка — динамики нет", () => {
    expect(sparklineSummary([]).label).toBe("");
    expect(sparklineSummary(series([8000])).label).toBe("");
    expect(sparklineSummary(series([8000])).diff).toBeNull();
  });

  it("2 точки: рост со знаком «+», падение с настоящим минусом «−» (не дефисом)", () => {
    expect(sparklineSummary(series([8000, 8320])).label).toBe("+4%");
    const down = sparklineSummary(series([8000, 7760])).label;
    expect(down).toBe("−3%");
    expect(down.startsWith("-")).toBe(false);
  });

  it("изменение меньше 1% — «≈»", () => {
    expect(sparklineSummary(series([8000, 8040])).label).toBe("≈");
    expect(sparklineSummary(series([8000, 7960])).label).toBe("≈");
  });

  it("30 точек: считает по первой и последней, не по середине", () => {
    const values = Array.from({ length: 30 }, (_, i) => (i === 15 ? 12000 : 8000 + i * 10));
    const s = sparklineSummary(series(values));
    expect(s.first).toBe(8000);
    expect(s.last).toBe(8290);
    expect(s.label).toBe("+4%");
    expect(s.spanDays).toBe(29);
  });
});

describe("sparklinePath", () => {
  it("меньше двух точек — пустой путь; ровный ряд — горизонтальная линия по центру", () => {
    expect(sparklinePath([])).toBe("");
    expect(sparklinePath(series([8000]))).toBe("");
    const flat = sparklinePath(series([8000, 8000, 8000]));
    expect(flat.match(/ 14\.0/g)?.length).toBe(3);
  });

  it("выше цена — выше точка (меньшая координата Y)", () => {
    const [first, second] = sparklinePath(series([8000, 9000])).split("L");
    const y = (s: string) => Number(s.replace("M", "").trim().split(" ")[1]);
    expect(y(second)).toBeLessThan(y(first));
  });
});

describe("MarketSparkline", () => {
  it("нет ряда или одна точка — «динамика копится», без картинки", () => {
    expect(renderToStaticMarkup(<MarketSparkline points={undefined} />)).toContain("динамика копится");
    const one = renderToStaticMarkup(<MarketSparkline points={series([8000])} />);
    expect(one).toContain("динамика копится");
    expect(one).not.toContain("<svg");
  });

  it("с рядом: SVG с подписью для чтеца «было … стало …», знак изменения и пояснение, что ремонта в ряду нет", () => {
    const html = renderToStaticMarkup(<MarketSparkline points={series([8000, 8100, 8320])} scope="2-комн. района Сино" />);
    expect(html).toContain('role="img"');
    expect(html).toMatch(/Цена за м² за 2 дня: было 8[\s  ]000[\s   ]*с\., стало 8[\s  ]320/);
    expect(html).toContain("+4%");
    expect(html).toContain("Динамика по всем 2-комн. района Сино");
  });

  it("цвет линии задан прямо в разметке (старый вид без CSS нового вида не теряет линию)", () => {
    const html = renderToStaticMarkup(<MarketSparkline points={series([8000, 8320])} />);
    expect(html).toContain('stroke="currentColor"');
    expect(html).toMatch(/<svg[^>]*style="color:/);
  });
});
