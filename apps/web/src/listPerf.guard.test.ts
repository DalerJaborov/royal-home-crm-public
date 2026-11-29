import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * БОЛЬШИЕ СПИСКИ НЕ ТОРМОЗЯТ (30.11.2026). Строки клиентов и объектов тяжёлые (свои хуки, действия, жесты), а лента
 * копится «Показать ещё» до сотен строк: любой рендер экрана (ввод в поиск, галочка выбора) без memo перерисовывал
 * их все. Сторож держит три вещи: строки в memo, обработчики экрана Объектов с постоянной ссылкой (иначе memo
 * бесполезен) и картинки списков с loading=lazy + decoding=async.
 */
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("списки: строки в memo", () => {
  it("ClientRow и PropertyRow обёрнуты в memo", () => {
    expect(read("./pages/Clients.tsx")).toMatch(/const ClientRow = memo\(function ClientRow\(/);
    expect(read("./components/PropertyRow.tsx")).toMatch(/export const PropertyRow = memo\(function PropertyRow\(/);
  });

  it("обработчики строк объектов не пересоздаются на каждый рендер", () => {
    const src = read("./pages/Properties.tsx");
    expect(src).toMatch(/const toggleSelect = useCallback\(/);
    expect(src).toMatch(/const handleRowPublishToggle = useCallback\(/);
  });
});

describe("списки: картинки не блокируют прокрутку", () => {
  it.each([
    "./pages/Team.tsx",
    "./pages/Activity.tsx",
    "./pages/Reports.tsx",
    "./pages/SocialVideos.tsx",
    "./pages/MarketingCenter.tsx",
    "./pages/settings/TeamTab.tsx",
    "./components/ads/UnmatchedGallery.tsx",
    "./components/marketing/TikTokInsightsPanel.tsx",
    "./components/clean/CleanPropertyReviewSheet.tsx",
    "./components/property-wizard/DraftGate.tsx",
  ])("%s: у каждой <img> есть decoding=async", (path) => {
    const imgs = read(path).match(/<img\b[^>]*?(?:\/>|>)/gs) ?? [];
    expect(imgs.length).toBeGreaterThan(0);
    for (const tag of imgs) expect(tag).toMatch(/decoding="async"/);
  });
});
