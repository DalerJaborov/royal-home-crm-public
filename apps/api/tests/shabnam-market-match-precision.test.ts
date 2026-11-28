import sharp from "sharp";
import { describe, expect, it } from "vitest";

/**
 * «НАШ ОБЪЕКТ ВИСИТ НА SOMON/PAYDO» — ТОЧНЫЕ СОВПАДЕНИЯ (владелец 28.11.2026: «чтобы много было точных совпадений,
 * а не куча ненужных»). Агенту — только «точно»: телефон собственника или фото + два признака. Дома застройщика с
 * одинаковыми квартирами без фото и телефона совпадением не считаются.
 */
const { scoreOwnMatch, matchConfidence, confidenceWhy } = await import("../src/lib/market/ownMatch.js");
const { dHashOf, hammingHex, photosMatch, listingPhotoUrls, PHOTO_HASH_MAX_DISTANCE } = await import("../src/lib/market/photoHash.js");
const { marketMatchText } = await import("../src/lib/shabnamRoles/marketMatchNotice.js");

const ours = {
  type: "APARTMENT", rooms: 2, areaSqm: 83, floor: 8, totalFloors: 16, priceTjs: 900_000,
  districtName: "И. Сомони", lat: 38.5731, lng: 68.7864, ownerPhoneTails: ["927123456"],
};
const twin = {
  propertyType: "APARTMENT", districtName: "И. Сомони", rooms: 2, areaSqm: 83, floor: 8, totalFloors: 16, priceTjs: 905_000,
  latitude: null, longitude: null, sellerPhone: "+992555000111", isAgency: true, sellerPhoneListings: 300,
};

/** Картинка-«фото»: градиент с пятном; seed меняет сюжет, jpegQuality имитирует пережатие площадкой. */
async function photo(seed: number, quality = 90, width = 800): Promise<Buffer> {
  const w = 160;
  const h = 120;
  const px = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    // Плавный «снимок» (свет и тени крупными пятнами): как у фото комнаты, без мелкой ряби, которая гибнет при сжатии.
    const v = Math.round(128 + 90 * Math.sin(x / 23 + seed * 1.7) * Math.cos(y / 19 + seed * 2.3));
    px[i] = v; px[i + 1] = (v + seed * 30) % 256; px[i + 2] = 255 - v;
  }
  return sharp(px, { raw: { width: w, height: h, channels: 3 } }).resize(width).jpeg({ quality }).toBuffer();
}

describe("оценка совпадения: только опознание, не похожесть", () => {
  it("та же планировка застройщика, тот же дом и этаж, без фото и телефона — НЕ совпадение", () => {
    const v = scoreOwnMatch(ours, twin);
    expect(v.candidate).toBe(false);
    expect(v.confidence).toBeNull();
  });

  it("соседний этаж того же дома — противоречие, даже с совпавшими фото", () => {
    const v = scoreOwnMatch(ours, { ...twin, floor: 9, photoMatched: true });
    expect(v.rejected).toBe("floor");
  });

  it("номер застройщика на сотнях объявлений — не телефон собственника", () => {
    const v = scoreOwnMatch({ ...ours, ownerPhoneTails: ["555000111"] }, twin);
    expect(v.phoneMatched).toBe(false);
    expect(v.candidate).toBe(false);
  });

  it("совпали фото + комнаты, площадь, этаж — «точно», причина словами без номера", () => {
    const v = scoreOwnMatch(ours, { ...twin, photoMatched: true });
    expect(v.candidate).toBe(true);
    expect(v.confidence).toBe("sure");
    expect(confidenceWhy(v.reasons)).toMatch(/совпали фото/);
  });

  it("личный телефон собственника — «точно»", () => {
    const v = scoreOwnMatch(ours, { ...twin, sellerPhone: "+992927123456", isAgency: false, sellerPhoneListings: 1 });
    expect(v.confidence).toBe("sure");
  });

  it("только точка на карте и этаж — «возможно»: агенту не пишем", () => {
    const v = scoreOwnMatch(ours, { ...twin, latitude: 38.5731, longitude: 68.7864 });
    expect(v.candidate).toBe(true);
    expect(v.confidence).toBe("maybe");
  });

  it("фото без двух подтверждений — «возможно»", () => {
    expect(matchConfidence([{ code: "photo" }, { code: "rooms" }])).toBe("maybe");
    expect(matchConfidence([{ code: "photo" }, { code: "rooms" }, { code: "area" }])).toBe("sure");
  });
});

describe("отпечаток фото (dHash)", () => {
  it("то же фото, пережатое и уменьшенное площадкой, совпадает; другое — нет", async () => {
    const a = (await dHashOf(await photo(1, 92, 1200)))!;
    const sameRecompressed = (await dHashOf(await photo(1, 45, 640)))!;
    const other = (await dHashOf(await photo(4, 92, 1200)))!;
    expect(hammingHex(a, sameRecompressed)).toBeLessThanOrEqual(PHOTO_HASH_MAX_DISTANCE);
    expect(hammingHex(a, other)).toBeGreaterThan(PHOTO_HASH_MAX_DISTANCE);
    expect(photosMatch([a], [other, sameRecompressed])).toBe(true);
    expect(photosMatch([a], [other])).toBe(false);
  });

  it("однотонная заглушка «нет фото» отпечатка не даёт", async () => {
    const grey = await sharp({ create: { width: 300, height: 200, channels: 3, background: "#cccccc" } }).png().toBuffer();
    expect(await dHashOf(grey)).toBeNull();
  });

  it("адреса фото из ответа площадки: относительные — к хосту, не https — мимо", () => {
    expect(listingPhotoUrls("paydo", { images: ["https://cdn.paydo.tj/a.jpg", "/b.jpg", "http://x/c.jpg"] }))
      .toEqual(["https://cdn.paydo.tj/a.jpg", "https://paydo.tj/b.jpg"]);
    expect(listingPhotoUrls("somon", { images: [{ url: "//img.somon.tj/1.jpg" }] })).toEqual(["https://img.somon.tj/1.jpg"]);
    expect(listingPhotoUrls("somon", null)).toEqual([]);
  });
});

describe("сообщение агенту", () => {
  it("почему уверены, ссылка, цена там против нашей; без тире", () => {
    const html = marketMatchText({
      matchId: "m1", agentId: "a1", propertyShortId: 120, propertyTitle: "2-комн, И. Сомони", site: "Paydo",
      listingUrl: "https://paydo.tj/ads/1205871", listingPriceTjs: 870_000, ourPriceTjs: 900_000, why: "совпали фото, комнаты, площадь",
    });
    expect(html).toContain("на 30 000 дешевле");
    expect(html).toContain("https://paydo.tj/ads/1205871");
    expect(html).toContain("совпали фото");
    expect(html).not.toMatch(/[—–]/);
  });
});
