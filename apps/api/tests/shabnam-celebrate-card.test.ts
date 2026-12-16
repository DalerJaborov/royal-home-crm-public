import { describe, expect, it } from "vitest";

const { bilingualText, factsLine, soldFacts } = await import("../src/lib/shabnamRoles/celebrate.js");
const { celebrationCardSvg, renderCelebrationCard } = await import("../src/lib/shabnamRoles/celebrateCard.js");
const { textHasPhone } = await import("../src/lib/phoneTextMask.js");

const property = {
  type: "APARTMENT",
  rooms: 3,
  areaSqm: "78.4",
  landAreaSotka: null,
  createdAt: new Date("2026-11-20T10:00:00Z"),
  district: { name: "Сино" },
};

describe("поздравление со сделкой", () => {
  it("факты объекта берутся из базы; дни не пишутся, если сделку занесли задним числом", () => {
    const facts = soldFacts(property, new Date("2026-12-16T10:00:00Z"));
    expect(facts.days).toBe(26);
    expect(factsLine(facts)).toBe("3-хонагӣ / 3-комн. · 78 м² · Сино");
    expect(soldFacts(property, new Date("2026-11-20T12:00:00Z")).days).toBeNull();
    // Строка фактов рядом с кодом объекта не принимается за телефон: иначе дверь группы не пропустит пост.
    expect(textHasPhone(`ОБ-000263 · ${factsLine(facts)}\n⏱ 26 рӯз аз база то фурӯш · дней от базы до сделки: 26`)).toBe(false);
  });

  it("текст на двух языках и не повторяет недавний двуязычный пост", () => {
    const parts = [["Муборак {who}.", "Офарин {who}."]];
    const ru = [["Поздравляем, {who}.", "Гордимся, {who}."]];
    const first = bilingualText(parts, ru, { who: "Илҳом" }, [], () => 0.1);
    const second = bilingualText(parts, ru, { who: "Илҳом" }, [`${first.tj}\n\n${first.ru}`], () => 0.1);
    expect(second.tj).not.toBe(first.tj);
    expect(second.ru).not.toBe(first.ru);
  });

  it("открытка собирается без фото объекта и без портрета: инициалы вместо лица, оба языка", async () => {
    const input = {
      ribbonTj: "АВВАЛИН ФУРӮШ!",
      ribbonRu: "Первая сделка в Royal Home",
      gold: true,
      name: "Сайфуллоев Илҳом",
      lines: ["ОБ-000263"],
      date: "16.12.2026",
      photoUrl: "/uploads/net-takogo.jpg",
      seed: "deal:test",
    };
    const svg = await celebrationCardSvg(input);
    expect(svg).toContain("АВВАЛИН ФУРӮШ!");
    expect(svg).toContain("Первая сделка в Royal Home");
    expect(svg).toContain(">СИ<");
    const png = await renderCelebrationCard(input);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
  });
});
