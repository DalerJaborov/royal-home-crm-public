import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Тренды обложек зовут платный поиск Google (29.11.2026): резерв до вызова, доплата за лишние запросы,
 * рубильник SOCIAL_TRENDS_SEARCH_ENABLED. Сеть и база не нужны: клиент Gemini и база подменены.
 */
const queryRaw = vi.fn();
const executeRaw = vi.fn();
vi.mock("../src/db.js", () => ({ prisma: { $queryRaw: queryRaw, $executeRaw: executeRaw, $disconnect: vi.fn() } }));
const callGeminiGrounded = vi.fn();
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()), callGeminiGrounded, resolveGeminiKey: vi.fn(async () => "test-key") }));
vi.mock("../src/ai/assistant/groundedUsage.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/ai/assistant/groundedUsage.js")>()), noteGroundedQueries: vi.fn(async () => {}), groundedDayQuotaReached: vi.fn(async () => false) }));
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/lib/systemError.js")>()), logSystemError: vi.fn(async () => {}) }));

const { getSocialVideoTrends, resetSocialVideoTrendsCache } = await import("../src/lib/socialVideoTrends.js");

const groundedAttempt = () => ({
  model: "gemini-3.1-pro-preview", apiKey: "k", kind: "grounded" as const,
  body: { contents: [{ role: "user", parts: [{ text: "тренды" }] }], tools: [{ google_search: {} }], generationConfig: { maxOutputTokens: 1500 } },
});
const answer = (searchQueries: number) => ({
  text: "Тёплые натуральные тона\nКрупный план интерьера\nМягкий дневной свет\nЧистая композиция сверху",
  sources: [{ url: "https://example.com/a", title: "A" }], searchQueries,
});

beforeEach(() => {
  resetSocialVideoTrendsCache();
  queryRaw.mockReset().mockResolvedValue([{ count: 1 }]);
  executeRaw.mockReset().mockResolvedValue(1);
  callGeminiGrounded.mockReset();
  vi.unstubAllEnvs();
});

describe("тренды обложек: денежная охрана поиска", () => {
  it("поиск идёт через охрану: резерв берётся до вызова, ответ принимается", async () => {
    callGeminiGrounded.mockImplementation(async (p: { beforeAttempt: (a: unknown) => Promise<void> }) => {
      await p.beforeAttempt(groundedAttempt());
      return answer(2);
    });
    const trends = await getSocialVideoTrends();
    expect(trends.source).toBe("LIVE");
    expect(queryRaw).toHaveBeenCalledTimes(1); // резерв в дневной счётчик
    expect(executeRaw).not.toHaveBeenCalled(); // 2 запроса укладываются в резерв
  });

  it("запросов больше резерва — доплата пишется в дневной счётчик", async () => {
    callGeminiGrounded.mockImplementation(async (p: { beforeAttempt: (a: unknown) => Promise<void> }) => {
      await p.beforeAttempt(groundedAttempt());
      return answer(8);
    });
    await getSocialVideoTrends();
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it("дневной предел исчерпан — запрос к Google не уходит, честный запасной ответ", async () => {
    queryRaw.mockResolvedValue([]);
    let reachedNetwork = false;
    callGeminiGrounded.mockImplementation(async (p: { beforeAttempt: (a: unknown) => Promise<void> }) => {
      await p.beforeAttempt(groundedAttempt());
      reachedNetwork = true;
      return answer(1);
    });
    const trends = await getSocialVideoTrends();
    expect(reachedNetwork).toBe(false);
    expect(trends.source).toBe("FALLBACK");
  });

  it.each(["false", "0", "off", "No"])("рубильник SOCIAL_TRENDS_SEARCH_ENABLED=%s — платного поиска нет вовсе", async (value) => {
    vi.stubEnv("SOCIAL_TRENDS_SEARCH_ENABLED", value);
    const trends = await getSocialVideoTrends();
    expect(trends.source).toBe("FALLBACK");
    expect(callGeminiGrounded).not.toHaveBeenCalled();
  });
});
