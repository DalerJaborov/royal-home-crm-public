/**
 * Карточка объекта Шабнам (оба вида: альбом и отдельная карточка с кнопками) — номера в свободном тексте
 * объекта нет ни в подписи, ни в ссылке на карту, ни в кнопке агента, ни в месте «рядом с …».
 * Свободный текст идёт через cardField → единая маска lib/phoneTextMask.ts. Все номера и имена выдуманы.
 */
import { afterEach, describe, expect, it } from "vitest";
import { renderPropertyCard, stripPhoneRuns, type CardProperty } from "../src/telegram/assistantPropertyCardText.js";
import { buildStaffCardButtons } from "../src/telegram/assistantStaffPropertyCard.js";
import { setKnownOwnerPhones } from "../src/lib/phoneTextMask.js";

const DIGITS = "931112233";

function property(over: Partial<CardProperty> = {}): CardProperty {
  return {
    id: "prop-test-1", shortId: 4242, type: "APARTMENT", rooms: 2, areaSqm: 64 as never, landAreaSotka: null, price: 520000 as never,
    currency: "TJS", floor: 4, totalFloors: 9, address: "ул. Айни 12", landmark: null, lat: null, lng: null, stage: null,
    condition: "GOOD", marketType: "SECONDARY", status: "AVAILABLE", instagramUrl: null,
    district: { name: "Сино", nameTj: "Сино", city: "Душанбе" },
    assignedAgent: { fullName: "Тестовый Агент", isActive: true, telegramUserId: "777000111", telegramChatId: "777000111" },
    intakeAgent: null, photos: [],
    ...over,
  } as CardProperty;
}

/** Всё, что уходит в Telegram: подпись и кнопки, с раскрытой URL-кодировкой. */
function everything(text: string, buttons: unknown = []): string {
  const raw = `${text}\n${JSON.stringify(buttons)}`;
  try { return decodeURIComponent(raw.replace(/\+/gu, " ")); } catch { return raw; }
}

function digitsOf(text: string): string {
  return text.replace(/tg:\/\/user\?id=\d+/gu, "").replace(/ОБ-\d+/gu, "").replace(/\D/gu, "");
}

afterEach(() => setKnownOwnerPhones([]));

describe("карточка объекта: номер в тексте объекта не уходит ни в каком виде", () => {
  const variants = [
    ["адрес, через пробелы", { address: "ул. Айни 12, звоните 93 111 22 33" }],
    ["адрес, через точки", { address: "ул. Айни 12, 93.111.22.33" }],
    ["ориентир с плюсом", { landmark: "у цирка +992 93 111 22 33" }],
    ["ориентир словами", { landmark: "у цирка девять три один один один два два три три" }],
    ["имя агента с номером", { assignedAgent: { fullName: "Агент 93 111 22 33", isActive: true, telegramUserId: "777000111", telegramChatId: "777000111" } }],
  ] as const;

  for (const [name, over] of variants) {
    for (const variant of ["album", "card"] as const) {
      it(`${name} (${variant})`, () => {
        const p = property(over as Partial<CardProperty>);
        const html = renderPropertyCard(p, "ru", variant, { distance: { meters: 300, place: "Цирк 93 111 22 33" } });
        const buttons = buildStaffCardButtons(p, "ru", { crmBase: "https://crm.example.test" });
        const out = everything(html, buttons);
        expect(digitsOf(out)).not.toContain(DIGITS);
        // Номер вырезан целиком, а не полумаской.
        expect(out).not.toMatch(/••/u);
        expect(out).not.toMatch(/tel:/u);
      });
    }
  }

  it("ссылка на карту строится из очищенного адреса", () => {
    const html = renderPropertyCard(property({ address: "ул. Айни 12, тел 93-111-22-33" }), "ru", "card");
    const link = /href="(https:\/\/www\.google\.com\/maps[^"]+)"/u.exec(html)?.[1] ?? "";
    expect(link).not.toBe("");
    expect(decodeURIComponent(link).replace(/\D/gu, "")).not.toContain(DIGITS);
    expect(decodeURIComponent(link)).toContain("Айни 12");
  });

  it("известный номер собственника из базы вырезается и без метки, в любой записи", () => {
    setKnownOwnerPhones(["+992 93 111 22 33"]);
    for (const address of ["ул. Айни, дом 12. Рустам 931 11 22 33", "ул. Айни, дом 12. Рустам (93) 111-2233"]) {
      const p = property({ address });
      const out = everything(renderPropertyCard(p, "ru", "card"), buildStaffCardButtons(p, "ru"));
      expect(digitsOf(out)).not.toContain(DIGITS);
      expect(out).toContain("Айни, дом 12");
    }
  });

  it("обычный адрес, этаж и цена не задеты", () => {
    expect(stripPhoneRuns("ул. Пулоди 92, кв 5, 5/18 этаж, 82 мкр")).toBe("ул. Пулоди 92, кв 5, 5/18 этаж, 82 мкр");
    const html = renderPropertyCard(property({ address: "ул. Пулоди 92, кв 5" }), "ru", "card");
    expect(html).toContain("Пулоди 92, кв 5");
  });
});
