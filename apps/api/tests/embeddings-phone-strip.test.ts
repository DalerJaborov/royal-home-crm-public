/**
 * РЕВЬЮ 3, п.5 (30.11.2026): текст объекта уходил в Google-эмбеддинги без маски номеров
 * (propertyEmbeddingText — название, адрес, описание; память и «сны» Шабнам тоже). Теперь маска стоит
 * в самой точке отправки — embedText / embedTextsBatch (ai/embeddings.ts) — для любого вызывающего.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/ai/geminiSettings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiSettings.js")>()),
  resolveGeminiRuntime: async () => ({ keys: ["test-key"], model: "gemini-test", fallbackModel: null }),
}));

import { embedText, embedTextsBatch, propertyEmbeddingText } from "../src/ai/embeddings.js";

const sent: string[] = [];
const PHONE_DIGITS = /9\D{0,3}3\D{0,3}5\D{0,3}5\D{0,3}5\D{0,3}1\D{0,3}2\D{0,3}3\D{0,3}4/u;

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
    sent.push(String(init.body));
    const body = JSON.parse(String(init.body)) as { requests?: unknown[] };
    const one = { values: [0.1, 0.2, 0.3] };
    return new Response(JSON.stringify(body.requests ? { embeddings: body.requests.map(() => one) } : { embedding: one }), { status: 200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const property = {
  title: "3-комн Сино, хозяин 93 555 12 34",
  type: "APARTMENT",
  rooms: 3,
  areaSqm: 85,
  price: 650000,
  currency: "TJS",
  district: { name: "Сино" },
  address: "Рудаки 45, тел +992935551234",
  condition: "GOOD",
  amenities: [],
  description: "9 этаж из 16, дом 2019 года. Звоните: девять три пять пять пять один два три четыре, t.me/ali_rent",
};

describe("эмбеддинги: номер не уходит в Google", () => {
  it("propertyEmbeddingText — без номера, ника и ссылки; этаж, год, адрес целы", () => {
    const text = propertyEmbeddingText(property);
    expect(text).not.toMatch(PHONE_DIGITS);
    expect(text).not.toMatch(/ali_rent|пять пять/);
    expect(text).toContain("9 этаж из 16, дом 2019 года");
    expect(text).toContain("Рудаки 45");
  });

  it("embedText: тело запроса к Google без номера (память, сны, запрос — любой вызывающий)", async () => {
    await embedText("Агент в группе: собственник просил звонить 93-555-12-34 после 18:00", "RETRIEVAL_DOCUMENT");
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toMatch(PHONE_DIGITS);
    expect(sent[0]).toContain("после 18:00");
  });

  it("embedTextsBatch: тоже", async () => {
    await embedTextsBatch(["тел 935551234", "обычный текст 5/9 этаж"], "RETRIEVAL_DOCUMENT");
    expect(sent.join("\n")).not.toMatch(PHONE_DIGITS);
    expect(sent.join("\n")).toContain("5/9 этаж");
  });
});
