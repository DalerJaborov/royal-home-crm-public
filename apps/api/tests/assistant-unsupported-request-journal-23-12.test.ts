import { afterAll, describe, expect, it } from "vitest";
import { dushanbeDayKey } from "@royal-home/shared";
import { prisma } from "../src/db.js";
import { moneyError } from "../src/ai/assistant/moneyPolicy.js";
import { waitFor } from "./helpers/waitFor.js";

/**
 * ОТКАЗ «ЗАПРОС ВНЕ ПОДДЕРЖАННОГО ВИДА» — С ПРИЧИНОЙ В ЖУРНАЛЕ (23.12.2026, охота на ошибки 22.12: 2 хода Шабнам 13–14.12).
 * Ход помощницы обрывался с unsupported_request, а в журнале ошибок была только общая фраза: какая проверка денежной
 * защиты (ai/assistant/moneyBudget.ts) не пропустила запрос, узнать было неоткуда.
 */
const key = () => `assistant-unsupported_request:${dushanbeDayKey(Date.now())}`;
afterAll(async () => { await prisma.errorLog.deleteMany({ where: { dedupKey: key() } }); await prisma.$disconnect(); });

describe("unsupported_request в журнале ошибок", () => {
  it("журнал называет конкретную проверку, не только общий вид отказа", async () => {
    await prisma.errorLog.deleteMany({ where: { dedupKey: key() } });
    const error = moneyError("Поиск Gemini принимает только текст", "unsupported_request");
    expect(error.reason).toBe("unsupported_request");
    const row = await waitFor(() => prisma.errorLog.findFirst({ where: { dedupKey: key() } }), { label: "строка журнала unsupported_request" });
    expect(row!.message).toContain("Поиск Gemini принимает только текст");
  });
});
