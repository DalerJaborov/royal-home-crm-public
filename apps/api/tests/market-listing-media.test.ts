import { describe, expect, it } from "vitest";
import { phoneSafeText } from "../src/lib/clientPhone.js";
import { isAllowedMarketPhotoUrl, listingMediaFrom, safeListingPhotos, withListingMedia } from "../src/lib/market/listingMedia.js";
import type { MarketBuyerListing } from "@royal-home/shared";

/**
 * Фото и ориентир объявлений в карточке клиента (24.12.2026): в ответ идут только https-адреса двух хранилищ
 * площадок, число фото честное, ориентир с номером маскируется для читателя без права видеть номера.
 */
const OK_PAYDO = "https://cdn.paydo.tj/user-uploads/advertisements/1/a.jpeg";
const OK_SOMON = "https://cdntj.somon.tj/media/cache1/ab/cd/x.webp";

describe("адреса фото", () => {
  it("пропускает только https и только два хранилища", () => {
    expect(isAllowedMarketPhotoUrl(OK_PAYDO)).toBe(true);
    expect(isAllowedMarketPhotoUrl(OK_SOMON)).toBe(true);
    for (const bad of [
      "http://cdn.paydo.tj/a.jpg", "https://evil.example/a.jpg", "https://cdn.paydo.tj.evil.example/a.jpg", "https://user:pw@cdn.paydo.tj/a.jpg",
      "javascript:alert(1)", "data:image/png;base64,AAAA", "//cdn.paydo.tj/a.jpg", "not a url", "",
    ]) expect(isAllowedMarketPhotoUrl(bad), bad).toBe(false);
  });

  it("из сырого ответа берутся строки и объекты с url; чужие адреса отбрасываются; предел 12", () => {
    const images = [OK_PAYDO, { url: OK_SOMON }, "https://evil.example/x.jpg", "http://cdn.paydo.tj/y.jpg", ...Array.from({ length: 30 }, (_, i) => `https://cdn.paydo.tj/p/${i}.jpg`)];
    const out = safeListingPhotos("paydo.tj", { images });
    expect(out).toHaveLength(12);
    expect(out.slice(0, 2)).toEqual([OK_PAYDO, OK_SOMON]);
    expect(out.every(isAllowedMarketPhotoUrl)).toBe(true);
  });

  it("нет raw, нет images, не массив — пусто, без ошибки", () => {
    expect(safeListingPhotos("somon.tj", null)).toEqual([]);
    expect(safeListingPhotos("somon.tj", {})).toEqual([]);
    expect(safeListingPhotos("somon.tj", { images: "x" })).toEqual([]);
  });
});

describe("число фото и ориентир", () => {
  it("число — наибольшее из колонки, счётчика площадки и найденных адресов; без адресов — 0", () => {
    expect(listingMediaFrom({ source: "paydo.tj", raw: { images: [OK_PAYDO], img_count: 9 }, photoCount: 4, landmark: " Садбарг " })).toEqual({ photos: [OK_PAYDO], photoCount: 9, landmark: "Садбарг" });
    expect(listingMediaFrom({ source: "paydo.tj", raw: { images: [] , img_count: 3 }, photoCount: 3, landmark: null }).photoCount).toBe(0);
  });
});

describe("маска номера в ориентире", () => {
  const base = { source: "somon.tj", sourceUrl: "https://somon.tj/adv/1" } as unknown as MarketBuyerListing;
  const media = new Map([["https://somon.tj/adv/1", { photos: [OK_SOMON], photoCount: 5, landmark: "рядом с парком, звоните +992 93 123 45 67" }]]);

  it("без права видеть номера — номер скрыт, с правом — как есть", () => {
    const hidden = withListingMedia([base], media, (t) => phoneSafeText(t, false))[0];
    expect(hidden.landmark).not.toMatch(/123 45 67|1234567/);
    const shown = withListingMedia([base], media, (t) => phoneSafeText(t, true))[0];
    expect(shown.landmark).toContain("123 45 67");
    expect(hidden.photos).toEqual([OK_SOMON]);
    expect(hidden.photoCount).toBe(5);
  });

  it("нет записи в каталоге — объявление остаётся как есть", () => {
    expect(withListingMedia([base], new Map(), (t) => t)[0]).toBe(base);
  });
});
