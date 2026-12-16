import { describe, expect, it } from "vitest";
import { geminiUsageToSpent } from "../src/ai/shared.js";
import { estimateCostUsd } from "../src/ai/pricing.js";

/**
 * РАЗМЫШЛЕНИЯ GEMINI — ЭТО ВЫХОД, И ЖУРНАЛ ОБЯЗАН ИХ ВИДЕТЬ (17.12.2026).
 * Счёт Google за 17.11–16.12: выход Pro 8,79 млн токенов ($105), почти всё — размышления при расшифровке
 * звонков; журнал CRM брал только candidatesTokenCount и показывал в разы меньше.
 */
describe("geminiUsageToSpent", () => {
  it("складывает ответ и размышления в выход", () => {
    const spent = geminiUsageToSpent({ promptTokenCount: 1000, candidatesTokenCount: 300, thoughtsTokenCount: 5000 });
    expect(spent).toEqual({ inputTokens: 1000, outputTokens: 5300, cacheWriteTokens: 0, cacheReadTokens: 0 });
    // Pro: 1000 × $2 + 5300 × $12 за миллион.
    expect(estimateCostUsd("gemini-3.1-pro-preview", spent)).toBeCloseTo(0.002 + 0.0636, 6);
  });

  it("без размышлений и без usageMetadata — не падает", () => {
    expect(geminiUsageToSpent({ promptTokenCount: 10, candidatesTokenCount: 5 }).outputTokens).toBe(5);
    expect(geminiUsageToSpent(undefined)).toEqual({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 });
  });

  it("у рисующей модели есть цена — обложки больше не «бесплатные»", () => {
    expect(estimateCostUsd("gemini-3-pro-image", { inputTokens: 0, outputTokens: 1120 })).toBeCloseTo(0.1344, 6);
    // Размышления рисующей модели по цене картинки не идут (у Google они стоят как текст).
    expect(geminiUsageToSpent({ candidatesTokenCount: 1120, thoughtsTokenCount: 400 }, { imageOutput: true }).outputTokens).toBe(1120);
  });
});
