import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBoostAd,
  fetchAdSetAds,
  fetchAdStatus,
  fetchAdSetAdStats,
  fetchAdSetInfo,
  fetchAdSetSpend,
  isStoppedStatus,
  mediaIdOfBoostAdName,
  boostAdName,
  setAdStatus,
} from "../src/lib/ads/reelsAutoBoostMeta.js";

/** Вызовы Meta автопродвижения на уровне сети: что именно уходит и что считается «не прочитали». Сеть подменена. */

const creds = { enabled: true, token: "test-token", adAccountIds: ["act_1"] };
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("запись", () => {
  it("объявление создаётся только на паузе", async () => {
    fetchMock.mockImplementation(async () => reply({ id: "ad-1" }));
    expect(await createBoostAd(creds, { accountId: "act_1", adSetId: "s1", creativeId: "c1", name: "n" })).toBe("ad-1");
    const form = new URLSearchParams(String(fetchMock.mock.calls[0][1]?.body));
    expect(form.get("status")).toBe("PAUSED");
  });

  it.each([[{}], [{ success: false }]])("смена статуса без подтверждения (%j) — ошибка", async (body) => {
    fetchMock.mockImplementation(async () => reply(body));
    await expect(setAdStatus(creds, "ad-1", "PAUSED")).rejects.toThrow(/не подтвердила/);
  });

  it("success: true — принято", async () => {
    fetchMock.mockImplementation(async () => reply({ success: true }));
    await expect(setAdStatus(creds, "ad-1", "PAUSED")).resolves.toBeUndefined();
  });

  it.each([["PAUSED", true], ["DELETED", true], ["ARCHIVED", true], ["ACTIVE", false], [undefined, false]])(
    "статус %s → остановлено: %s",
    async (status, stopped) => {
      fetchMock.mockImplementation(async () => reply({ status }));
      expect(isStoppedStatus(await fetchAdStatus(creds, "ad-1"))).toBe(stopped);
    }
  );
});

describe("бюджет группы", () => {
  const info = async (over: object) => {
    fetchMock.mockImplementation(async () => reply({ account_id: "1", effective_status: "ACTIVE", ...over }));
    return (await fetchAdSetInfo(creds, "s1")).dailyBudget;
  };
  it("Meta отдаёт центы: 2000 → 20 долларов; у группы пусто → бюджет кампании; нигде нет → null", async () => {
    expect(await info({ daily_budget: "2000" })).toBe(20);
    expect(await info({ daily_budget: "0", campaign: { daily_budget: "1500" } })).toBe(15);
    expect(await info({ daily_budget: "0" })).toBeNull();
    expect(await info({})).toBeNull();
  });
});

describe("траты", () => {
  it("сутки и месяц отдаёт Meta по поясу кабинета (today / this_month), своих дат не передаём", async () => {
    fetchMock.mockImplementation(async (url) => reply({ data: [{ spend: url.includes("date_preset=today") ? "3.5" : "42" }] }));
    expect(await fetchAdSetSpend(creds, "s1")).toEqual({ today: 3.5, month: 42 });
    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls.some((u) => u.includes("date_preset=today"))).toBe(true);
    expect(urls.some((u) => u.includes("date_preset=this_month"))).toBe(true);
    expect(urls.some((u) => /time_range|since|until/.test(u))).toBe(false);
  });

  it("пустой список — честный ноль; месяц не меньше сегодняшнего дня", async () => {
    fetchMock.mockImplementation(async () => reply({ data: [] }));
    expect(await fetchAdSetSpend(creds, "s1")).toEqual({ today: 0, month: 0 });
    fetchMock.mockImplementation(async (url) => reply({ data: url.includes("date_preset=today") ? [{ spend: "7" }] : [] }));
    expect(await fetchAdSetSpend(creds, "s1")).toEqual({ today: 7, month: 7 });
  });

  it("ответ без списка или без суммы — ошибка, а не ноль", async () => {
    fetchMock.mockImplementation(async () => reply({}));
    await expect(fetchAdSetSpend(creds, "s1")).rejects.toThrow(/без данных/);
    fetchMock.mockImplementation(async () => reply({ data: [{}] }));
    await expect(fetchAdSetSpend(creds, "s1")).rejects.toThrow(/расход/);
  });

  it("расход по объявлениям, обрезанный на пределе страниц, — ошибка, а не часть цифр", async () => {
    fetchMock.mockImplementation(async () => reply({ data: [{ ad_id: "a", spend: "1" }], paging: { next: "https://graph.facebook.com/next?access_token=x" } }));
    await expect(fetchAdSetAdStats(creds, "s1")).rejects.toThrow(/не дочитана/);
  });
});

describe("сверка с группой", () => {
  it("список объявлений с именами и статусами; строка без статуса или обрезанный список — ошибка", async () => {
    fetchMock.mockImplementation(async () => reply({ data: [{ id: "1", name: "Reels 7 178", status: "ACTIVE" }] }));
    expect(await fetchAdSetAds(creds, "s1")).toEqual([{ id: "1", name: "Reels 7 178", status: "ACTIVE" }]);
    fetchMock.mockImplementation(async () => reply({ data: [{ id: "1", name: "Reels 7 178" }] }));
    await expect(fetchAdSetAds(creds, "s1")).rejects.toThrow(/статус/);
    fetchMock.mockImplementation(async () => reply({ data: [], paging: { next: "https://graph.facebook.com/next?access_token=x" } }));
    await expect(fetchAdSetAds(creds, "s1")).rejects.toThrow(/не дочитана/);
  });

  it("своё имя узнаём, чужое и копию — нет", () => {
    expect(mediaIdOfBoostAdName(boostAdName(17, "178000"))).toBe("178000");
    for (const name of ["Reels 17 178000 — копия", "Реклама новостройки", ""]) expect(mediaIdOfBoostAdName(name)).toBeNull();
  });

  it("первый день периода называет Meta", async () => {
    fetchMock.mockImplementation(async (url) =>
      reply({ data: [{ spend: "1", date_start: url.includes("date_preset=today") ? "2026-12-25" : "2026-12-01" }] })
    );
    expect(await fetchAdSetSpend(creds, "s1")).toEqual({ today: 1, month: 1, todayStart: "2026-12-25", monthStart: "2026-12-01" });
  });
});
