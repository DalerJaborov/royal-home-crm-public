import { describe, expect, it } from "vitest";
import { PUSH_KINDS } from "@royal-home/shared";
import { KIND_WORDS, kindFromWords } from "../src/telegram/staffNotice.js";

/**
 * Сторож: у каждого вида уведомлений, который человек может выключить, есть слова в разборе фразы
 * «не присылай мне …» (telegram/staffNotice.ts, KIND_WORDS). Новый вид без слов молча не выключается голосом.
 * Исключение — виды Шабнам (shabnam_*): они идут отдельным путём подписок на темы, не через эти слова.
 */
describe("KIND_WORDS покрывает виды уведомлений", () => {
  it("каждый PushKind из PUSH_KINDS (кроме shabnam_*) назван словами", () => {
    const covered = new Set(KIND_WORDS.map((k) => k.kind));
    const missing = PUSH_KINDS.map((k) => k.key).filter((k) => !k.startsWith("shabnam_") && !covered.has(k));
    expect(missing).toEqual([]);
  });

  it("«цена выше рынка» и «снизить цену» называют вид market_price_review", () => {
    expect(kindFromWords("уведомления о цене объекта выше рынка")).toBe("market_price_review");
    expect(kindFromWords("не присылай просьбы снизить цену")).toBe("market_price_review");
    expect(kindFromWords("цена выше рынка")).toBe("market_price_review");
  });
});
