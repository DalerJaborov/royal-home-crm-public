import { describe, expect, it } from "vitest";
import { gifQueryAllowed, parseGiphy } from "../src/lib/shabnamLife/giphy.js";
import { memeSvg } from "../src/lib/shabnamLife/meme.js";
import { LIFE_REACTIONS, parseLifeDecision } from "../src/lib/shabnamLife/wake.js";

// «Жизнь Шабнам», выразительность (29.11.2026): гифки GIPHY, мемы, реакции. Сеть и растр не нужны.

describe("гифки GIPHY", () => {
  it("запрос: политика, взрослое, алкоголь — не ищем", () => {
    expect(gifQueryAllowed("happy dance")).toBe(true);
    expect(gifQueryAllowed("ура пятница")).toBe(true);
    expect(gifQueryAllowed("president speech")).toBe(false);
    expect(gifQueryAllowed("пьяный кот")).toBe(false);
    expect(gifQueryAllowed("x")).toBe(false);
  });
  it("ответ: первые 5, только https, взрослый рейтинг и стоп-слова в названии выбрасываются", () => {
    const item = (title: string, rating = "g", mp4 = "https://media.giphy.com/a.mp4") => ({ title, rating, images: { original: { mp4 } } });
    const out = parseGiphy({ data: [item("Happy Dance"), item("Beer party"), item("Cat", "r"), item("Bad", "g", "http://x"), item("Yay"), item("Sixth")] });
    expect(out.map((g) => g.title)).toEqual(["Happy Dance", "Yay"]);
    expect(parseGiphy({ data: "nope" })).toEqual([]);
  });
});

describe("мем", () => {
  it("подпись сверху и снизу, бренд Royal Home, без слова «Шабнам», текст экранирован", () => {
    const svg = memeSvg({ top: "Когда клиент сказал «беру»", bottom: "А это был понедельник <3", emoji: "😂", seed: 3 });
    expect(svg).toContain("Royal Home");
    expect(svg).not.toMatch(/Шабнам/iu);
    expect(svg).toContain("&lt;3");
    expect(svg).toContain("КОГДА КЛИЕНТ");
  });
});

describe("реакции", () => {
  it("набор широкий, без грубых", () => {
    expect(LIFE_REACTIONS.length).toBeGreaterThan(20);
    expect(LIFE_REACTIONS).not.toContain("💩");
  });
  it("эмодзи не из набора отбрасывается", () => {
    expect(parseLifeDecision({ action: "say", form: "reaction", reaction_emoji: "💩", reaction_message: 5, text: "", topic: "", mood: "", why: "" })?.reaction_emoji).toBeUndefined();
  });
});
