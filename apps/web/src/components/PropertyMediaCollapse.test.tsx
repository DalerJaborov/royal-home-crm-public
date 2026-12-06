import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyMediaCollapse, publishedSummaryText } from "./PropertyMediaCollapse";

describe("монтаж и соцсети свёрнуты в одну строку (06.12.2026)", () => {
  it("подпись: «вышел в N сетях», с правильной формой слова", () => {
    expect(publishedSummaryText(0)).toBe("Ролик: пока не вышел в соцсети");
    expect(publishedSummaryText(1)).toBe("Ролик: вышел в 1 сети");
    expect(publishedSummaryText(2)).toBe("Ролик: вышел в 2 сетях");
    expect(publishedSummaryText(5)).toBe("Ролик: вышел в 5 сетях");
    expect(publishedSummaryText(11)).toBe("Ролик: вышел в 11 сетях");
    expect(publishedSummaryText(21)).toBe("Ролик: вышел в 21 сети");
  });

  it("по умолчанию строка-сводка и «Управлять», содержимое скрыто; число сетей берётся и из ссылки Instagram", () => {
    const html = renderToStaticMarkup(
      <PropertyMediaCollapse property={{ publishedChannels: ["TIKTOK"], instagramUrl: "https://www.instagram.com/reel/abc/" }}>
        <section>Монтаж</section>
      </PropertyMediaCollapse>,
    );
    expect(html).toContain("Ролик: вышел в 2 сетях");
    expect(html).toContain("Управлять");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/id="rh-media-manage"[^>]*hidden/);
    expect(html).toContain("Монтаж");
  });
});
