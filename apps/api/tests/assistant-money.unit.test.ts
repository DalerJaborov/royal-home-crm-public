vi.mock("../src/db.js", () => ({ prisma: { $disconnect: vi.fn(), $queryRaw: vi.fn(() => { throw new Error("Unexpected database access"); }) } }));
import { describe, expect, it, vi } from "vitest";
import { createAssistantEmbeddingMoneyGuard, createAssistantMoneyGuard, createAssistantMoneyWallet } from "../src/ai/assistant/moneyBudget.js";
import { dollarLimit, generationReservation, groundedReservation, groundedExtraMicroUsd, MAX_ASSISTANT_INPUT_TOKENS, MONEY_POLICY_EXPIRES } from "../src/ai/assistant/moneyPolicy.js";

const now = () => Date.UTC(2026, 10, 3, 12);
const attempt = () => ({ model: "gemini-3.1-pro-preview", apiKey: "test-key", kind: "generate" as const,
  body: { contents: [{ role: "user", parts: [{ text: "Салом" }] }], systemInstruction: { parts: [{ text: "Simple words" }] },
    tools: [{ functionDeclarations: [{ name: "lookup", description: "CRM" }] }], generationConfig: { maxOutputTokens: 8192 } } });
const fakeFetch = (tokens = 32768) => vi.fn(async () => new Response(JSON.stringify({ totalTokens: tokens }))) as unknown as typeof fetch;

describe("conservative monetary policy", () => {
  it("uses exact upper bounds including output thoughts without free-tier assumptions", () => {
    expect(generationReservation("gemini-3.1-pro-preview",32768,8192,now())).toBe(163840);
    expect(generationReservation("gemini-3.6-flash",32768,8192,now())).toBe(55296);
    expect(dollarLimit("0.300001")).toBe(300001);
  });
  it("с 01.01.2027 flash вдвое дороже (прайс Google), Pro прежний; окно тарифов открыто ещё ≥ 30 дней (ревью #548)", () => {
    const jan = Date.UTC(2027, 0, 1);
    expect(generationReservation("gemini-3.6-flash",32768,8192,jan - 1)).toBe(55296);
    expect(generationReservation("gemini-3.6-flash",32768,8192,jan)).toBe(110592);
    expect(generationReservation("gemini-3.1-pro-preview",32768,8192,jan)).toBe(163840);
    expect(() => generationReservation("gemini-3.6-flash",1,1,Date.UTC(2027,5,30,23))).not.toThrow();
    expect(MONEY_POLICY_EXPIRES - Date.now()).toBeGreaterThan(30 * 86_400_000);
  });
  it.each(["0", "-1", "NaN", "Infinity", "0.0000001", "2148", "1e3"])("rejects invalid config %s", value => {
    expect(() => dollarLimit(value)).toThrow();
  });
  it("fails closed for unknown models and price expiration", () => {
    expect(() => generationReservation("gemini-unknown",1,1,now())).toThrow(/Неизвестный тариф/);
    expect(() => generationReservation("gemini-3.6-flash",1,1,Date.UTC(2027,6,1))).toThrow(/повторной проверки/);
  });
  it("reserves local budget synchronously across concurrent calls", async () => {
    const daily = vi.fn(async () => true);
    const wallet = createAssistantMoneyWallet({now,turnUsd:"0.30",dailyUsd:"3",reserveDaily:daily});
    const results = await Promise.allSettled(Array.from({length:10}, () => wallet.reserve(100000)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(3);
    expect(daily).toHaveBeenCalledTimes(3);
  });
  it("defaults: $1 per turn, $100 per day when env is unset (29.11.2026, owner: «поставь дневной 100 долларов»; was $2000 since 24.11)", async () => {
    vi.stubEnv("ASSISTANT_GEMINI_DAILY_USD", ""); vi.unstubAllEnvs();
    delete process.env.ASSISTANT_GEMINI_DAILY_USD; delete process.env.ASSISTANT_GEMINI_TURN_USD;
    const daily = vi.fn(async () => true);
    const wallet = createAssistantMoneyWallet({ now, reserveDaily: daily });
    await wallet.reserve(1_000_000); // $1 fits the turn envelope
    await expect(wallet.reserve(1)).rejects.toThrow(/лимит/);
    expect(daily).toHaveBeenCalledWith(1_000_000, expect.any(String), 100_000_000);
  });
  it("empty env strings (docker-compose `${VAR:-}`) fall back to the defaults", async () => {
    vi.stubEnv("ASSISTANT_GEMINI_DAILY_USD", ""); vi.stubEnv("ASSISTANT_GEMINI_TURN_USD", "  ");
    const daily = vi.fn(async () => true);
    const wallet = createAssistantMoneyWallet({ now, reserveDaily: daily });
    await wallet.reserve(1_000_000);
    expect(daily).toHaveBeenCalledWith(1_000_000, expect.any(String), 100_000_000);
    vi.unstubAllEnvs();
  });
  it("does not refund an uncertain database outcome", async () => {
    const daily = vi.fn(async () => { throw new Error("uncertain"); });
    const wallet = createAssistantMoneyWallet({now,turnUsd:"0.10",dailyUsd:"3",reserveDaily:daily});
    await expect(wallet.reserve(100000)).rejects.toMatchObject({code:"assistant_attempt_limit",status:402});
    await expect(wallet.reserve(1)).rejects.toThrow();
    expect(daily).toHaveBeenCalledTimes(1);
  });
  it("rejects daily and day-rollover limits", async () => {
    let clock = now(); const daily = vi.fn(async () => true);
    const wallet = createAssistantMoneyWallet({now:()=>clock,turnUsd:"3",dailyUsd:"0.1",reserveDaily:daily});
    await expect(wallet.reserve(100001)).rejects.toThrow();
    clock += 86400000;
    await expect(wallet.reserve(1)).rejects.toThrow();
    expect(daily).not.toHaveBeenCalled();
  });
});

describe("count and reserve before every generation", () => {
  it("charges every retry and refuses an already aborted request", async () => {
    const reserve = vi.fn(async()=>{}); const fetch = fakeFetch();
    const guard = createAssistantMoneyGuard({now,fetch,wallet:{reserve}});
    await guard(attempt()); await guard(attempt());
    expect(reserve).toHaveBeenCalledTimes(2);
    const abort = new AbortController(); abort.abort();
    await expect(guard({...attempt(),signal:abort.signal})).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("counts full request including system, tools and output config, then reserves", async () => {
    const reserve = vi.fn(async () => {}); const fetch = fakeFetch(); const request = attempt();
    await createAssistantMoneyGuard({now,fetch,wallet:{reserve}})(request);
    const init = vi.mocked(fetch).mock.calls[0]![1]!;
    expect(JSON.parse(init.body as string)).toEqual({generateContentRequest:{...request.body,model:`models/${request.model}`}});
    expect(init.redirect).toBe("error"); expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(reserve).toHaveBeenCalledWith(163840,expect.any(AbortSignal));
  });
  it.each([0, -1, 65537, 1.5, "20", null])("rejects invalid count %s before reserving", async tokens => {
    const reserve = vi.fn(async () => {});
    const fetch = vi.fn(async()=>new Response(JSON.stringify({totalTokens:tokens}))) as unknown as typeof globalThis.fetch;
    await expect(createAssistantMoneyGuard({now,fetch,wallet:{reserve}})(attempt())).rejects.toMatchObject({status:402});
    expect(reserve).not.toHaveBeenCalled();
  });
  // 19.11.2026: «велик вход», «конверт хода», «дневной предел» и «учёт недоступен» —
  // разные причины одного кода assistant_attempt_limit (человеку — разные тексты).
  it("input above the limit is input_too_large with the exact count, before any reservation", async () => {
    expect(MAX_ASSISTANT_INPUT_TOKENS).toBe(65_536);
    const reserve = vi.fn(async () => {});
    const request = attempt();
    const error = await createAssistantMoneyGuard({ now, fetch: fakeFetch(70_000), wallet: { reserve } })(request).catch(e => e);
    expect(error).toMatchObject({ code: "assistant_attempt_limit", status: 402, reason: "input_too_large",
      measure: { inputTokens: 70_000, requestChars: JSON.stringify(request.body).length, limitTokens: 65_536 } });
    expect(reserve).not.toHaveBeenCalled();
    await expect(createAssistantMoneyGuard({ now, fetch: fakeFetch(65_536), wallet: { reserve } })(attempt())).resolves.toBeUndefined();
  });
  it("names the wallet refusal: turn envelope, daily limit, accounting outage", async () => {
    const turn = createAssistantMoneyWallet({ now, turnUsd: "0.10", dailyUsd: "3", reserveDaily: async () => true });
    await turn.reserve(100_000);
    await expect(turn.reserve(1)).rejects.toMatchObject({ reason: "money_turn" });
    const daily = createAssistantMoneyWallet({ now, turnUsd: "1", dailyUsd: "3", reserveDaily: async () => false });
    await expect(daily.reserve(10)).rejects.toMatchObject({ reason: "money_daily" });
    // Один вызов дороже всего дня — это настройка, а не «день исчерпан» (ревью 19.11.2026).
    const tiny = createAssistantMoneyWallet({ now, turnUsd: "1", dailyUsd: "0.01", reserveDaily: async () => true });
    await expect(tiny.reserve(20_000)).rejects.toMatchObject({ reason: "policy_expired" });
    const down = createAssistantMoneyWallet({ now, turnUsd: "1", dailyUsd: "3", reserveDaily: async () => { throw new Error("db"); } });
    await expect(down.reserve(10)).rejects.toMatchObject({ reason: "accounting_unavailable" });
    expect(() => generationReservation("gemini-3.6-flash", 1, 1, Date.UTC(2027, 6, 1))).toThrow(expect.objectContaining({ reason: "policy_expired" }));
  });
  it("rejects oversized and failed count responses", async () => {
    for (const response of [new Response("x".repeat(20000)),new Response("{}",{status:500})]) {
      const reserve = vi.fn(async()=>{});
      await expect(createAssistantMoneyGuard({now,wallet:{reserve},fetch:(async()=>response) as typeof fetch})(attempt())).rejects.toThrow();
      expect(reserve).not.toHaveBeenCalled();
    }
  });
  it("rejects unbounded search and unknown models before any network call", async () => {
    const fetch = fakeFetch(); const guard = createAssistantMoneyGuard({now,fetch,wallet:{reserve:async()=>{}}});
    await expect(guard({...attempt(),kind:"grounded"})).rejects.toThrow(); // функции вместо google_search — отказ
    await expect(guard({...attempt(),model:"unknown"})).rejects.toThrow(/Неизвестный тариф/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects request mutation during count and after reservation", async () => {
    const first = attempt(); const reserve = vi.fn(async()=>{});
    const fetch = (async()=>{first.body.contents[0]!.parts[0]!.text="changed";return new Response('{"totalTokens":10}');}) as typeof globalThis.fetch;
    await expect(createAssistantMoneyGuard({now,fetch,wallet:{reserve}})(first)).rejects.toThrow(/изменился/);
    expect(reserve).not.toHaveBeenCalled();
    const second = attempt();
    await expect(createAssistantMoneyGuard({now,fetch:fakeFetch(),wallet:{reserve:async()=>{second.body.generationConfig.maxOutputTokens=10000;}}})(second)).rejects.toThrow(/изменился/);
  });
  it("allows bounded inline Pro PDF but rejects remote files", async () => {
    const guard = createAssistantMoneyGuard({now,fetch:fakeFetch(),wallet:{reserve:async()=>{}}});
    await expect(guard({...attempt(),body:{...attempt().body,contents:[{parts:[{inline_data:{mime_type:"application/pdf",data:"AA=="}}]}]}})).resolves.toBeUndefined();
    await expect(guard({...attempt(),body:{...attempt().body,contents:[{parts:[{fileData:{fileUri:"https://remote"}}]}]}})).rejects.toThrow();
  });
  it("shares wallet across generation and embedding", async () => {
    const daily = vi.fn(async()=>true);
    const wallet = createAssistantMoneyWallet({now,turnUsd:"0.164",dailyUsd:"3",reserveDaily:daily});
    await createAssistantEmbeddingMoneyGuard({now,wallet})({model:"gemini-embedding-001",inputCharacters:1112,taskType:"RETRIEVAL_DOCUMENT",outputDimensions:768});
    await expect(createAssistantMoneyGuard({now,wallet,fetch:fakeFetch()})(attempt())).rejects.toThrow();
    expect(daily).toHaveBeenCalledTimes(1);expect(daily.mock.calls[0]).toEqual([308,"2026-11-03",3000000]);
  });
  it("rejects unknown embedding models, oversized inputs and changed vector spaces", async () => {
    const reserve = vi.fn(async()=>{});
    const guard = createAssistantEmbeddingMoneyGuard({now,wallet:{reserve}});
    const baseline = {model:"gemini-embedding-001",inputCharacters:200,taskType:"RETRIEVAL_QUERY" as const,outputDimensions:768};
    for (const change of [{model:"gemini-embedding-2"},{inputCharacters:1201},{outputDimensions:3072}]) {
      await expect(guard({...baseline,...change})).rejects.toThrow();
    }
    expect(reserve).not.toHaveBeenCalled();
  });
  it("поиск Google: резерв = токены + 5 запросов по 14 $/1000, без похода в сеть", async () => {
    const reserve = vi.fn(async (_n: number) => {}); const fetch = fakeFetch();
    const guard = createAssistantMoneyGuard({ now, fetch, wallet: { reserve } });
    const body = { contents: [{ role: "user", parts: [{ text: "налог" }] }], systemInstruction: { parts: [{ text: "кратко" }] },
      tools: [{ google_search: {} }], generationConfig: { maxOutputTokens: 2048 } };
    await guard({ model: "gemini-3.1-pro-preview", apiKey: "k", kind: "grounded", body });
    const bytes = Buffer.byteLength(JSON.stringify(body));
    expect(reserve.mock.calls[0]![0]).toBe(groundedReservation("gemini-3.1-pro-preview", bytes, 2048, now()));
    expect(reserve.mock.calls[0]![0]).toBeGreaterThanOrEqual(70_000);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("поиск Google: чужие инструменты, медиа и лишние поля отвергаются до денег", async () => {
    const reserve = vi.fn(async (_n: number) => {}); const guard = createAssistantMoneyGuard({ now, wallet: { reserve } });
    const ok = () => ({ contents: [{ role: "user", parts: [{ text: "q" }] }], tools: [{ google_search: {} }], generationConfig: { maxOutputTokens: 2048 } });
    const bad = [
      { ...ok(), tools: [{ google_search: {} }, { functionDeclarations: [] }] },
      { ...ok(), tools: [{ google_search: { x: 1 } }] },
      { ...ok(), tools: [{ code_execution: {} }] },
      { ...ok(), contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AA" } }] }] },
      { ...ok(), cachedContent: "x" },
      { ...ok(), generationConfig: {} },
    ];
    for (const body of bad) await expect(guard({ model: "gemini-3.1-pro-preview", apiKey: "k", kind: "grounded", body })).rejects.toThrow();
    expect(reserve).not.toHaveBeenCalled();
  });
  it("доплата за запросы сверх резерва", () => {
    expect(groundedExtraMicroUsd(0)).toBe(0);
    expect(groundedExtraMicroUsd(5)).toBe(0);
    expect(groundedExtraMicroUsd(8)).toBe(3 * 14_000);
  });
});

describe("charge: уже случившийся расход пишется без проверки пределов", () => {
  it("пишет в дневной счётчик даже при пустом конверте хода и не бросает отказ", async () => {
    const chargeDaily = vi.fn(async () => {});
    const wallet = createAssistantMoneyWallet({ now, turnUsd: "0.01", dailyUsd: "3", reserveDaily: async () => true, chargeDaily });
    await wallet.reserve(10_000);
    await expect(wallet.charge!(42_000)).resolves.toBeUndefined();
    expect(chargeDaily).toHaveBeenCalledWith(42_000, expect.any(String));
    await expect(wallet.reserve(1)).rejects.toMatchObject({ reason: "money_turn" });
  });
});
