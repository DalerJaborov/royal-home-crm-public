vi.mock("../src/db.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/db.js")>()), prisma: { $disconnect: vi.fn() } }));
import { beforeEach, describe, expect, it, vi } from "vitest";
import { groundedCacheGet, groundedCacheKey, groundedCachePut, groundedTakeHourlySlot, resetGroundedGuard, GROUNDED_CACHE_TTL_MS } from "../src/ai/assistant/groundedGuard.js";

const value = { text: "т", sources: [{ url: "https://e.tj" }], searchQueries: 1 };
beforeEach(() => resetGroundedGuard());

describe("защита поиска: кэш и потолок часа", () => {
  it("ключ не зависит от регистра, пробелов и знаков", () => {
    expect(groundedCacheKey("  Курс   ДОЛЛАРА?! ")).toBe(groundedCacheKey("курс доллара"));
  });
  it("кэш живёт 6 часов, ответ без источников не кэшируется", () => {
    groundedCachePut("а б", value, 1000);
    expect(groundedCacheGet("А, Б", 1000 + GROUNDED_CACHE_TTL_MS - 1)).toBe(value);
    expect(groundedCacheGet("а б", 1000 + GROUNDED_CACHE_TTL_MS)).toBeNull();
    groundedCachePut("без", { ...value, sources: [] }, 1000);
    expect(groundedCacheGet("без", 1001)).toBeNull();
  });
  it("потолок: после N поисков в час отказ, через час снова можно", () => {
    for (let i = 0; i < 3; i++) expect(groundedTakeHourlySlot(1000, 3)).toBe(true);
    expect(groundedTakeHourlySlot(2000, 3)).toBe(false);
    expect(groundedTakeHourlySlot(1000 + 3_600_001, 3)).toBe(true);
  });
});
