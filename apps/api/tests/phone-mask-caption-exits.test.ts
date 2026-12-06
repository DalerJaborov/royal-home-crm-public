import { describe, expect, it } from "vitest";
import { groupShareText } from "../src/lib/facebookGroupShare.js";
import { buildContactFooter } from "../src/lib/reelsCaptionTemplate.js";
import { planPublicationMetadata } from "../src/lib/publicationMetadataPolicy.js";

/**
 * Ревью 7, блокер 1: выходы сохранённой подписи наружу (модули тянут базу, поэтому отдельно от *.unit.test.ts).
 * Группы Facebook и правка вышедших постов — через одну дверь маски подписи.
 */
const AGENT = { fullName: "Зарина Тестова", phone: "+992 93 777 66 55" };
const stored = [
  "🏛 Продаётся квартира:",
  "",
  "✅Адрес: Рудаки 45, хозяин 93 555 12 34",
  "✅Цена: 350 000 сомони",
  "",
  buildContactFooter(AGENT),
  "",
  "Объект №112",
].join("\n");
const digits = (s: string) => s.replace(/\D/gu, "");

describe("ревью 7: сохранённая подпись на выходах", () => {
  it("текст для группы Facebook: номера собственника нет, номер агента есть", () => {
    const text = groupShareText(
      {
        id: "p1", publishedOnSite: false, siteListingId: null, shortId: 112, reelsCaption: stored, type: "APARTMENT", rooms: 3,
        areaSqm: 85, floor: 5, totalFloors: 9, price: 350000, currency: "TJS", condition: "EURO", address: "Рудаки 45",
        districtName: "Сино", ownerContact: "+992935551234",
      },
      AGENT,
      0
    );
    expect(digits(text)).not.toContain("935551234");
    expect(digits(text)).toContain("992937776655");
    expect(text).toContain("Рудаки 45");
  });

  it("правка вышедших постов (подпись и цена): в плане — подпись без номера, с агентом", () => {
    const plans = planPublicationMetadata({
      caption: stored, coverKey: null, coverDigest: null, channels: ["FACEBOOK", "TELEGRAM"],
      postIds: { FACEBOOK: "1", TELEGRAM: "2" }, telegramChatId: "-100",
    });
    for (const plan of plans) {
      expect(digits(plan.payload.caption)).not.toContain("935551234");
      expect(plan.payload.caption).toContain(buildContactFooter(AGENT));
    }
  });
});
