import { describe, expect, it } from "vitest";
import { ApiError } from "../apiError";
import { dealCurrencyQuestion } from "../dealCurrencyQuestion";

const error = "По объекту идёт сделка в сомони.";
const fail = (data: object, status = 409) => new ApiError(error, status, { error, ...data });

describe("dealCurrencyQuestion", () => {
  it("спрашивает с суммами, если человек их видит", () => {
    const text = dealCurrencyQuestion(fail({ code: "DEAL_CURRENCY_CONFIRM", before: { commissionAmount: 2148, currency: "TJS" }, after: { commissionAmount: 2148, currency: "USD" } }))!;
    expect(text.replace(/\s/g, " ")).toBe(`${error} Комиссия сделки была 2 148 с., станет $2 148.`);
  });
  it("без сумм остаётся текст сервера, другие отказы не трогает", () => {
    expect(dealCurrencyQuestion(fail({ code: "DEAL_CURRENCY_CONFIRM" }))).toBe(error);
    expect(dealCurrencyQuestion(fail({}))).toBeNull();
    expect(dealCurrencyQuestion(new Error("сеть"))).toBeNull();
  });
});
