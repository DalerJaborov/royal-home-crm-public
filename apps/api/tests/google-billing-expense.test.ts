import { generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findAutoExpenseOverlap } from "@royal-home/shared";
import { prisma } from "../src/db.js";
import { syncGoogleBillingExpenses, upsertAiExpenses } from "../src/lib/ads/adExpenseSync.js";
import { fetchGoogleMonthCosts, readGoogleBillingConfig, type GoogleMonthCost } from "../src/lib/googleBilling.js";

/** Расходы Google из биллинга (23.12.2026). Месяц 2002-го — чтобы не встретить строки других тестов. */
const M = "2002-09";
const monthDate = new Date(`${M}-01T00:00:00.000Z`);
const endpoint = `test-google-billing-${String(Date.now()).slice(-7)}`;
const cost = (amount: number, over: Partial<GoogleMonthCost> = {}): GoogleMonthCost => ({ month: M, amount, currency: "USD", exportedAt: new Date(), startedAt: monthDate, ...over });
const google = () => prisma.expense.findUnique({ where: { autoKey: `google:${M}` } });
const ai = () => prisma.expense.findUnique({ where: { autoKey: `ai:${M}` } });

async function clean() {
  await prisma.expense.deleteMany({ where: { month: monthDate } });
  await prisma.aiLog.deleteMany({ where: { endpoint } });
}
beforeEach(async () => {
  await clean();
  await prisma.aiLog.createMany({ data: [
    { endpoint, provider: "google", model: "gemini-3.5-flash", costUsd: 30, ms: 1, ok: true, createdAt: new Date(`${M}-10T10:00:00.000Z`) },
    { endpoint, provider: null, model: "gpt-image-1", costUsd: 10, ms: 1, ok: true, createdAt: new Date(`${M}-11T10:00:00.000Z`) },
  ] });
});
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(clean);

describe("строка Google за месяц", () => {
  it("сумма из биллинга снимает оценку Gemini, остальной ИИ остаётся; повтор ничего не меняет", async () => {
    await upsertAiExpenses([M]);
    expect(Number((await ai())!.amount)).toBe(40);
    expect(await syncGoogleBillingExpenses([M], async () => [cost(131.24)])).toEqual([M]);
    await upsertAiExpenses([M]);
    expect(await google()).toMatchObject({ vendor: "GEMINI", coversAiUsage: true, currency: "USD", status: "PAID" });
    expect(Number((await google())!.amount)).toBe(131.24);
    expect(Number((await ai())!.amount)).toBe(10);

    expect(await syncGoogleBillingExpenses([M], async () => [cost(131.24)])).toEqual([]);
    expect(await syncGoogleBillingExpenses([M], async () => [cost(140)])).toEqual([M]);
    expect(await prisma.expense.count({ where: { autoKey: `google:${M}` } })).toBe(1);
  });

  it("журнал месяца уже стёрт — прежняя оценка ИИ не обнуляется", async () => {
    await upsertAiExpenses([M]);
    await prisma.aiLog.deleteMany({ where: { endpoint } });
    await syncGoogleBillingExpenses([M], async () => [cost(95)]);
    await upsertAiExpenses([M]);
    expect(Number((await ai())!.amount)).toBe(40);
  });

  it("пустой ответ не обнуляет расход", async () => {
    await syncGoogleBillingExpenses([M], async () => [cost(50)]);
    expect(await syncGoogleBillingExpenses([M], async () => [])).toEqual([]);
    expect(Number((await google())!.amount)).toBe(50);
  });

  it("счёт Gemini за месяц уже внесён руками — вторую строку не заводим", async () => {
    await prisma.expense.create({ data: { month: monthDate, amount: "2000", currency: "TJS", category: "OTHER", vendor: "GEMINI", coversAiUsage: true, note: "ОПЛАТА ИИ" } });
    expect(await syncGoogleBillingExpenses([M], async () => [cost(131)])).toEqual([]);
    expect(await google()).toBeNull();
  });

  it("история догружена не с начала месяца — ждём, оценку не снимаем", async () => {
    expect(await syncGoogleBillingExpenses([M], async () => [cost(12, { startedAt: new Date(`${M}-20T00:00:00.000Z`) })])).toEqual([]);
    expect(await google()).toBeNull();
  });

  it("удалённую и поправленную человеком строку не трогаем", async () => {
    await syncGoogleBillingExpenses([M], async () => [cost(50)]);
    await prisma.expense.update({ where: { autoKey: `google:${M}` }, data: { manualEditedAt: new Date(), amount: "77" } });
    expect(await syncGoogleBillingExpenses([M], async () => [cost(90)])).toEqual([]);
    expect(Number((await google())!.amount)).toBe(77);
    await prisma.expense.update({ where: { autoKey: `google:${M}` }, data: { manualEditedAt: null, deletedAt: new Date() } });
    expect(await syncGoogleBillingExpenses([M], async () => [cost(90)])).toEqual([]);
    expect((await google())!.deletedAt).not.toBeNull();
  });

  it("чужая валюта или две валюты сразу — не пишем", async () => {
    expect(await syncGoogleBillingExpenses([M], async () => [cost(50, { currency: "EUR" })])).toEqual([]);
    expect(await syncGoogleBillingExpenses([M], async () => [cost(50), cost(5, { currency: "TJS" })])).toEqual([]);
    expect(await google()).toBeNull();
  });

  it("не подключено — ничего не делает", async () => {
    expect(await syncGoogleBillingExpenses([M], null)).toEqual([]);
  });
});

describe("ручной расход при строке Google", () => {
  const auto = [{ autoKey: `google:${M}`, category: "OTHER", amount: 131, currency: "USD", vendor: "GEMINI" }];
  const manual = (note: string, category = "OTHER") => findAutoExpenseOverlap({ category, note, amount: 500, currency: "TJS" }, auto, 10);
  it("пополнение Google и оплата Gemini — «уже учтено»", () => {
    for (const note of ["Оплата Gemini", "Пополнил гугл", "Google Cloud", "ОПЛАТА ИИ"]) expect(manual(note)?.kind, note).toBe("google_billing");
  });
  it("Google Ads, другой ИИ и посторонние расходы не задеты", () => {
    for (const note of ["Google Ads", "гугл реклама", "Google Workspace", "Google Play", "Подписка ChatGPT", "Claude Max", "Аренда офиса"]) expect(manual(note), note).toBeNull();
    expect(manual("Google", "ADVERTISING")).toBeNull();
  });
});

describe("чтение биллинга Google", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const b64 = (value: string) => Buffer.from(value).toString("base64");
  const env = (over: Record<string, string> = {}) => ({
    GOOGLE_BILLING_SA_B64: b64(JSON.stringify({ client_email: "reader@test-project.iam.gserviceaccount.com", private_key: privateKey })),
    GOOGLE_BILLING_TABLE: "test-project.billing_export.gcp_billing_export_v1_X", ...over,
  }) as NodeJS.ProcessEnv;

  it("без ключа выключено; испорченный ключ — ошибка без его содержимого; чужое имя таблицы не проходит", () => {
    expect(readGoogleBillingConfig({} as NodeJS.ProcessEnv)).toBeNull();
    let message = "";
    try { readGoogleBillingConfig(env({ GOOGLE_BILLING_SA_B64: b64("SECRET-VALUE") })); } catch (err) { message = (err as Error).message; }
    expect(message).toContain("GOOGLE_BILLING_SA_B64");
    expect(message).not.toContain("SECRET");
    expect(() => readGoogleBillingConfig(env({ GOOGLE_BILLING_TABLE: "a`; DROP TABLE x" }))).toThrow(/project\.dataset\.table/);
  });

  it("просит нужные месяцы и разбирает ответ", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "t" }))
      .mockResolvedValueOnce(Response.json({ jobComplete: true, rows: [{ f: [{ v: "202612" }, { v: "USD" }, { v: "131.24" }, { v: "1798000000000" }, { v: "1796100000000" }] }] }));
    vi.stubGlobal("fetch", fetchMock);
    const rows = await fetchGoogleMonthCosts(readGoogleBillingConfig(env())!, ["2026-12"]);
    expect(rows).toEqual([{ month: "2026-12", amount: 131.24, currency: "USD", exportedAt: new Date(1798000000000), startedAt: new Date(1796100000000) }]);
    const body = JSON.parse(fetchMock.mock.calls[1]![1].body as string);
    expect(body.queryParameters[0].parameterValue.arrayValues).toEqual([{ value: "202612" }]);
    expect(body.query).toContain("google ads");
  });

  it("отказ и незавершённый запрос — ошибка, а не ноль", async () => {
    const config = readGoogleBillingConfig(env())!;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ access_token: "t" })).mockResolvedValueOnce(Response.json({ error: { message: "Access Denied" } }, { status: 403 })));
    await expect(fetchGoogleMonthCosts(config, ["2026-12"])).rejects.toThrow(/403 Access Denied/);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ access_token: "t" })).mockResolvedValueOnce(Response.json({ jobComplete: false })));
    await expect(fetchGoogleMonthCosts(config, ["2026-12"])).rejects.toThrow(/не успел/);
  });
});
