import { describe, expect, it } from "vitest";
import * as shared from "@royal-home/shared";
import { founderContributionCreateSchema, founderContributionUpdateSchema } from "@royal-home/shared";

/**
 * ПРАВКА НЕ ПОДСТАВЛЯЕТ УМОЛЧАНИЕ (25.12.2026). `schema.partial()` не убирает `default(...)`: поправили сумму
 * взноса в долларах — валюта молча стала сомони. Пустая правка обязана разбираться в пустой объект.
 */
interface Parser { safeParse: (v: unknown) => { success: boolean; data?: unknown } }
const isParser = (v: unknown): v is Parser => !!v && typeof v === "object" && typeof (v as Parser).safeParse === "function";

/** Схемы, где умолчание в правке выбрано нарочно. Пусто: добавлять только с причиной. */
const ALLOWED: Record<string, string> = {};

describe("схемы правки в packages/shared", () => {
  const patches = Object.entries(shared).filter((e): e is [string, Parser] => /(update|patch)[A-Za-z]*Schema$/i.test(e[0]) && isParser(e[1]));

  it("проверка видит схемы", () => expect(patches.length).toBeGreaterThan(20));

  it("пустая правка ничего не меняет", () => {
    const bad = patches.flatMap(([name, schema]) => {
      const parsed = schema.safeParse({});
      const keys = parsed.success && parsed.data && typeof parsed.data === "object" ? Object.keys(parsed.data) : [];
      return keys.length && !(name in ALLOWED) ? [`${name}: ${keys.join(", ")}`] : [];
    });
    expect(bad).toEqual([]);
  });

  it("правка суммы взноса не трогает валюту, а новый взнос без валюты остаётся в сомони", () => {
    expect(founderContributionUpdateSchema.parse({ amount: 5500 })).toEqual({ amount: 5500 });
    expect(founderContributionCreateSchema.parse({ founderId: "00000000-0000-4000-8000-000000000001", amount: 1, date: "2026-12-01" }).currency).toBe("TJS");
  });
});
