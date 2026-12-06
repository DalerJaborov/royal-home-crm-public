import { afterEach, describe, expect, it } from "vitest";
import { hidePhonesCompletely, maskPhonesInText, propertyTextFor, setKnownOwnerPhones, textHasPhone } from "../src/lib/phoneTextMask.js";
import { buildContactFooter, maskCaptionBody } from "../src/lib/reelsCaptionTemplate.js";
import { cleanedCaption } from "../src/lib/captionPhoneCleanup.js";
import { stagePriceCaptionTargets } from "../src/lib/priceCaptionDelivery.js";
import { CLEAN_MANUAL, CLEAN_MONEY, CLEAN_PROD_LIKE, CLEAN_REVIEW5, CLEAN_REVIEW6, generateDescriptions } from "./fixtures/phone-mask-corpus.js";

/**
 * Ревью 8 (30.11.2026): очередь правки цены писала сырую подпись; группа Telegram не знала известный номер
 * собственника; метка не срабатывала через имя, эмодзи, «Собст.», «Contact» и проигрывала хвосту «000»;
 * номер агента в нестандартной записи пропадал из концовки.
 */
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/gu, "");
const group = { surface: "telegram-group" };

afterEach(() => {
  setKnownOwnerPhones([]);
});

describe("ревью 8, блокер: очередь правки подписи в вышедших постах", () => {
  it.each([
    ["Хозяин: Рустам, 105-31-03-48", "105310348"],
    ["Алишер 011-23-01-68", "011230168"],
    ["Рустам 019.13.05.43", "019130543"],
  ])("%s — в строке очереди номера нет, агент есть", async (body, key) => {
    const rows: Array<{ channel: string; payload?: { caption: string } }> = [];
    const tx = {
      publicationMetadataSync: { updateMany: async () => ({ count: 0 }), createMany: async ({ data }: { data: typeof rows }) => { rows.push(...data); return { count: data.length }; } },
      settings: { findUnique: async () => ({ telegramChannelId: "-1001" }) },
    };
    const agent = { fullName: "Зарина Тестова", phone: "+992937776655" };
    const caption = `Крючок\n✅Адрес: Рудаки 45, ${body}\n✅Цена: 700 000 сомони\n\n${buildContactFooter(agent)}\n\nОбъект №112`;
    await stagePriceCaptionTargets(
      tx as never,
      { id: "p1", version: 3, publishedChannels: ["FACEBOOK", "TELEGRAM"], publishedPostIds: { FACEBOOK: "fb1", TELEGRAM: "55" }, ownerContact: `+992${key}` },
      caption,
    );
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(digits(r.payload?.caption)).not.toContain(key);
      expect(digits(r.payload?.caption)).toContain("937776655");
    }
  });
});

describe("ревью 8, высокое: группа Telegram — метка через имя, эмодзи, «Собст.», «Contact»; сильнее «000»", () => {
  it.each([
    "Хозяин: Рустам, 105-31-03-48",
    "Хозяин (Рустам) 105-31-03-48",
    "📞 105-31-03-48",
    "☎️ 105-31-03-48",
    "Собст. 011-23-01-68",
    "Contact: 105-31-03-48",
    "Тел 93 555 20 000",
    "Хозяин 102 504 000",
    "Звоните 93 683 0000 с 9:00",
  ])("%s — в группе скрыт, маска без цифр номера", (text) => {
    expect(textHasPhone(text)).toBe(true);
    expect(propertyTextFor(text, group)).toBe("[текст скрыт]");
    expect(textHasPhone(hidePhonesCompletely(text))).toBe(false);
  });

  it("«Звоните 93 683 0000 с 9:00» — время после номера цело", () => {
    expect(hidePhonesCompletely("Звоните 93 683 0000 с 9:00")).toBe("Звоните ••• с 9:00");
  });

  it("цена после слова «хозяин просит» — не номер", () => {
    for (const t of ["Хозяин просит 120 000 сомони", "Хозяин хочет 102 504 000", "Тел. офиса, этаж 11, 2019 г.", "Кадастровый номер 0101-0203-04"]) {
      expect(textHasPhone(t)).toBe(false);
    }
  });

  it("известный номер собственника из базы — в группе и в личке без права ловится без метки", () => {
    setKnownOwnerPhones(["Рустам +992 019 13 05 43"], ["+992 44 650 14 14"]);
    expect(textHasPhone("Рустам 019.13.05.43")).toBe(true);
    expect(propertyTextFor("Рустам 019.13.05.43", group)).toBe("[текст скрыт]");
    expect(digits(hidePhonesCompletely("Рустам 019.13.05.43, этаж 5"))).toBe("5");
    expect(digits(maskPhonesInText("Рустам 019.13.05.43", { context: "private", viewerCanSee: false }))).toBe("");
  });

  it("номера сотрудников и агентства в список не попадают", () => {
    setKnownOwnerPhones(["+992 44 650 14 14", "+992 93 777 66 55", "+992 019 13 05 43"], ["+992 44 650 14 14", "+992937776655"]);
    expect(textHasPhone("Агентство: 446501414")).toBe(true); // детектор: номер — номер
    expect(hidePhonesCompletely("Агент 93 777 66 55")).toBe("Агент •••");
    expect(textHasPhone("019.13.05.43")).toBe(true);
  });

  it("чистые корпуса прежних ревью — ноль срабатываний (с метками ревью 8)", () => {
    const clean = [...CLEAN_MANUAL, ...CLEAN_MONEY, ...CLEAN_PROD_LIKE, ...CLEAN_REVIEW5, ...CLEAN_REVIEW6];
    expect(clean.filter((t) => textHasPhone(t))).toEqual([]);
    expect(generateDescriptions(2000, 8008).filter((t) => textHasPhone(t))).toEqual([]);
  });
});

describe("ревью 8, среднее: номер агента в любой записи остаётся в концовке", () => {
  it.each([
    [{ fullName: "Зарина Тестова", phone: "93 777 66 55" }, "937776655"],
    [{ fullName: "Иван Петров", phone: "+7 912 345-67-89" }, "9123456789"],
    [{ fullName: null, phone: "+992937776655" }, "937776655"],
  ])("агент %j — концовка цела, номер собственника вырезан (LF и CRLF)", (agent, keep) => {
    for (const eol of ["\n", "\r\n"]) {
      const stored = ["🏛 Продаётся квартира:", "✅Адрес: Рудаки 45, хозяин 93 555 12 34", buildContactFooter(agent), "", "Объект №112"].join(eol);
      for (const out of [maskCaptionBody(stored), cleanedCaption(stored, "+992935551234")]) {
        expect(digits(out)).toContain(keep);
        expect(digits(out)).not.toContain("935551234");
      }
    }
  });

  it("строка «агента» с известным номером собственника в концовке — номер вырезан", () => {
    const forged = ["Текст", buildContactFooter({ fullName: "Зарина", phone: "93 555 12 34" })].join("\n");
    expect(digits(maskCaptionBody(forged, { ownerContact: "+992935551234" }))).not.toContain("935551234");
    setKnownOwnerPhones(["+992935551234"]);
    expect(digits(maskCaptionBody(forged))).not.toContain("935551234");
  });
});
