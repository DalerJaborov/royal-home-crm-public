vi.mock("../src/db.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/db.js")>()), prisma: { $disconnect: vi.fn() } }));
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  groundedCacheGet, groundedCacheKey, groundedCachePut, groundedQueryOffLimits, groundedTakeHourlySlot,
  resetGroundedGuard, GROUNDED_CACHE_TTL_MS,
} from "../src/ai/assistant/groundedGuard.js";

const value = { text: "т", sources: [{ url: "https://e.tj" }], searchQueries: 1 };
beforeEach(() => resetGroundedGuard());

describe("защита поиска: кэш, потолки, стоп-список", () => {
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
    for (let i = 0; i < 3; i++) expect(groundedTakeHourlySlot("a", 1000, 3, 9)).not.toBeNull();
    expect(groundedTakeHourlySlot("b", 2000, 3, 9)).toBeNull();
    expect(groundedTakeHourlySlot("b", 1000 + 3_600_001, 3, 9)).not.toBeNull();
  });
  it("предел на сотрудника и возврат слота при сбое", () => {
    expect(groundedTakeHourlySlot("x", 1, 10, 1)).not.toBeNull();
    expect(groundedTakeHourlySlot("x", 2, 10, 1)).toBeNull();
    const slot = groundedTakeHourlySlot("y", 3, 10, 1)!;
    slot.release();
    expect(groundedTakeHourlySlot("y", 4, 10, 1)).not.toBeNull();
  });
  it("стоп-список: погода, политика, крипта, товары", () => {
    for (const q of ["погода в Душанбе", "что нового про выборы", "курс биткоина", "сравни iPhone 17"]) expect(groundedQueryOffLimits(q)).toBe(true);
    for (const q of ["курс доллара в Душанбе", "налог при продаже квартиры"]) expect(groundedQueryOffLimits(q)).toBe(false);
  });
});
