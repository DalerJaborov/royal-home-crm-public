import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import request from "supertest";

/**
 * АВТОПРОДВИЖЕНИЕ НЕ ТРАТИТ БЕСКОНТРОЛЬНО (25.12.2026).
 *
 * Meta здесь — заглушка с памятью: у каждого объявления есть настоящий статус. Поэтому проверяется главное
 * правило денег целиком, а не отдельные вызовы: включённого в Meta объявления, о котором CRM не знает как
 * об ACTIVE, не бывает ни после обрыва, ни после двух проходов разом, ни после выключателя.
 */

interface FakeAd { id: string; mediaId: string; adSetId: string; status: "ACTIVE" | "PAUSED" }
const net = () => new Error("The operation was aborted due to timeout");

const fake = vi.hoisted(() => ({
  ads: new Map<string, { id: string; mediaId: string; adSetId: string; status: "ACTIVE" | "PAUSED" }>(),
  seq: 0,
  token: "test-token" as string | null,
  currency: "USD" as string | null,
  instagram: "ig-1" as string | null,
  adSet: { accountId: "act_1", effectiveStatus: "ACTIVE" as string | null, dailyBudget: 10 as number | null },
  adSetError: null as Error | null,
  spend: { today: 0, month: 0 },
  spendError: null as Error | null,
  stats: new Map<string, { spend: number; conversations: number }>(),
  statsError: null as Error | null,
  /** Объявления, на паузу которых Meta отвечает отказом. */
  refusePause: new Set<string>(),
  onCreative: null as null | (() => Promise<void> | void),
  onCreate: null as null | (() => Promise<void> | void),
  onActivate: null as null | ((id: string) => Promise<void> | void),
  createdCount: 0,
}));

vi.mock("../src/lib/ads/metaAdsApi.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/ads/metaAdsApi.js")>()),
  loadMetaAdsCredentials: vi.fn(async () => ({ enabled: true, token: fake.token, adAccountIds: ["act_1"] })),
}));
vi.mock("../src/lib/ads/reelsAutoBoostMeta.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/ads/reelsAutoBoostMeta.js")>()),
  fetchAdSetInfo: async () => {
    if (fake.adSetError) throw fake.adSetError;
    return fake.adSet;
  },
  fetchAccountCurrency: async () => fake.currency,
  fetchConnectedInstagramUserId: async () => fake.instagram,
  fetchBoostEligibility: async () => ({ eligible: true, reason: null }),
  createBoostCreative: async (_c: unknown, p: { mediaId: string }) => {
    await fake.onCreative?.();
    return `creative:${p.mediaId}`;
  },
  createBoostAd: async (_c: unknown, p: { adSetId: string; creativeId: string }) => {
    const id = `ad-${++fake.seq}`;
    fake.ads.set(id, { id, mediaId: p.creativeId.replace("creative:", ""), adSetId: p.adSetId, status: "PAUSED" });
    fake.createdCount++;
    await fake.onCreate?.();
    return id;
  },
  findAdByMediaId: async (_c: unknown, adSetId: string, mediaId: string) =>
    [...fake.ads.values()].find((a) => a.adSetId === adSetId && a.mediaId === mediaId)?.id ?? null,
  setAdStatus: async (_c: unknown, id: string, status: "ACTIVE" | "PAUSED") => {
    if (status === "PAUSED" && fake.refusePause.has(id)) throw new Error("Marketing API: (#2) сервис недоступен");
    const ad = fake.ads.get(id);
    if (ad) ad.status = status;
    if (status === "ACTIVE") await fake.onActivate?.(id);
  },
  fetchAdIsStopped: async (_c: unknown, id: string) => fake.ads.get(id)?.status === "PAUSED",
  fetchAdSetAdStats: async () => {
    if (fake.statsError) throw fake.statsError;
    return fake.stats;
  },
  fetchAdSetSpend: async () => {
    if (fake.spendError) throw fake.spendError;
    return fake.spend;
  },
}));

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { runReelsAutoBoostGuarded, runReelsAutoBoostTick } = await import("../src/lib/ads/reelsAutoBoost.js");
const { REELS_AUTOBOOST_LOCK_ID } = await import("../src/lib/ads/reelsAutoBoostControl.js");
const { REEL_ADS_STOP_ALARM_TAG } = await import("../src/lib/ads/reelsAutoBoostStop.js");

const runId = Date.now();
const SET = "120000000000001";
const NOW = new Date();
const HOUR = 3_600_000;
let saved: Record<string, unknown> = {};
let districtId = "";
let directorToken = "";
let marketingToken = "";
const agentIds: string[] = [];
const propertyIds: string[] = [];
const media = (tag: string) => `igm-guard-${runId}-${tag}`;
const row = (tag: string) => prisma.reelAutoBoostAd.findUnique({ where: { instagramMediaId: media(tag) } });
const enabledInMeta = () => [...fake.ads.values()].filter((a) => a.status === "ACTIVE").map((a) => a.id).sort();
const alarms = () => prisma.pendingDirectorAlert.count({ where: { tag: REEL_ADS_STOP_ALARM_TAG } });
const control = (data: Record<string, unknown>) =>
  prisma.reelAutoBoostControl.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });

/** Главное правило: всё включённое в Meta числится в CRM как ACTIVE. */
async function expectNoUnknownLiveAds() {
  const known = new Set((await prisma.reelAutoBoostAd.findMany({ where: { status: "ACTIVE" } })).map((r) => r.metaAdId));
  expect(enabledInMeta().filter((id) => !known.has(id))).toEqual([]);
}

async function makeProperty(tag: string, over: Record<string, unknown> = {}, hoursAgo = 1) {
  const p = await prisma.property.create({
    data: {
      title: `Страж-${tag}-${runId}`, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 50000, currency: "USD", districtId,
      address: `Проверочная, ${tag}`, condition: "GOOD", status: "AVAILABLE", publishedOnSite: true, offSite: false,
      publishedChannels: ["INSTAGRAM"],
      publishedPostIds: { INSTAGRAM: media(tag), RAW_VIDEO_PUBLISHED_AT: new Date(NOW.getTime() - hoursAgo * HOUR).toISOString() },
      ...over,
    } as never,
  });
  propertyIds.push(p.id);
  return p;
}

/** Объект с роликом, который уже идёт и в CRM, и в Meta. */
async function makeActive(tag: string, over: Record<string, unknown> = {}, rec: Record<string, unknown> = {}) {
  const p = await makeProperty(tag, over);
  const id = `ad-${++fake.seq}`;
  fake.ads.set(id, { id, mediaId: media(tag), adSetId: SET, status: "ACTIVE" } satisfies FakeAd);
  await prisma.reelAutoBoostAd.create({
    data: { propertyId: p.id, instagramMediaId: media(tag), status: "ACTIVE", metaAdId: id, metaAdSetId: SET, reason: "тест", attempts: 1, ...rec },
  });
  return { p, id };
}

async function live(over: Record<string, unknown> = {}) {
  await prisma.settings.update({
    where: { id: "singleton" },
    data: {
      reelsAutoBoostEnabled: true, reelsAutoBoostDryRun: false, reelsAutoBoostAdSetId: SET, reelsAutoBoostMaxActive: 30,
      reelsAutoBoostMaxAgeDays: 10, reelsAutoBoostStopLossSpendUsd: 4, metaPageId: "page-1", ...over,
    },
  });
}
const patch = (token: string, body: object) =>
  request(app).patch("/api/v1/ads/reels-autoboost").set({ Authorization: `Bearer ${token}` }).send(body);

beforeAll(async () => {
  const settings = (await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } })) as Record<string, unknown>;
  saved = Object.fromEntries(
    ["reelsAutoBoostEnabled", "reelsAutoBoostDryRun", "reelsAutoBoostAdSetId", "reelsAutoBoostMaxActive", "reelsAutoBoostMaxAgeDays",
      "reelsAutoBoostStopLossSpendUsd", "metaPageId"].map((k) => [k, settings[k]])
  );
  districtId = (await prisma.district.create({ data: { name: `Район-страж-${runId}` } })).id;
  const passwordHash = await bcrypt.hash("testpass123", 10);
  const login = async (role: "DIRECTOR" | "MARKETING", prefix: string) => {
    const agent = await prisma.agent.create({ data: { fullName: `Страж ${role}`, phone: `+992${prefix}${String(runId).slice(-6)}`, role, passwordHash } });
    agentIds.push(agent.id);
    const res = await request(app).post("/api/v1/auth/login").send({ phone: agent.phone, password: "testpass123" });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  };
  directorToken = await login("DIRECTOR", "973");
  marketingToken = await login("MARKETING", "974");
});

beforeEach(async () => {
  await prisma.reelAutoBoostAd.deleteMany();
  await prisma.property.deleteMany({ where: { id: { in: propertyIds.splice(0) } } });
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: REEL_ADS_STOP_ALARM_TAG } });
  await prisma.reelAutoBoostControl.deleteMany();
  fake.ads.clear();
  fake.stats = new Map();
  fake.refusePause.clear();
  Object.assign(fake, {
    token: "test-token", currency: "USD", instagram: "ig-1", adSetError: null, spendError: null, statsError: null,
    adSet: { accountId: "act_1", effectiveStatus: "ACTIVE", dailyBudget: 10 }, spend: { today: 0, month: 0 },
    onCreative: null, onCreate: null, onActivate: null, createdCount: 0,
  });
  await live();
});

afterAll(async () => {
  await prisma.reelAutoBoostAd.deleteMany();
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.reelAutoBoostControl.deleteMany();
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: REEL_ADS_STOP_ALARM_TAG } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
  await prisma.$disconnect();
});

describe("обрыв посреди создания", () => {
  it("Meta создала, ответ потерялся → объявление на паузе; объект продали → оно так и не включается", async () => {
    const p = await makeProperty("lost");
    fake.onCreate = () => { throw net(); };
    await runReelsAutoBoostGuarded();
    expect(await row("lost")).toMatchObject({ status: "FAILED", metaAdId: null });
    expect(enabledInMeta()).toEqual([]);
    await prisma.property.update({ where: { id: p.id }, data: { status: "SOLD" } });
    fake.onCreate = null;
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + 7 * HOUR));
    expect(enabledInMeta()).toEqual([]);
  });

  it("потерянное объявление на повторе находится по имени, второе не создаётся", async () => {
    await makeProperty("found");
    fake.onCreate = () => { throw net(); };
    await runReelsAutoBoostGuarded();
    fake.onCreate = null;
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + 7 * HOUR));
    expect(fake.createdCount).toBe(1);
    expect(await row("found")).toMatchObject({ status: "ACTIVE", activationPending: false });
    expect(enabledInMeta()).toHaveLength(1);
  });

  it("номер записан ДО включения: в момент включения база уже считает объявление идущим", async () => {
    await makeProperty("order");
    let seen: unknown = null;
    fake.onActivate = async (id) => { seen = await prisma.reelAutoBoostAd.findFirst({ where: { metaAdId: id } }); };
    await runReelsAutoBoostGuarded();
    expect(seen).toMatchObject({ status: "ACTIVE", activationPending: true, metaAdSetId: SET });
  });

  it("включение оборвалось на ответе → сразу на паузу, строка «ошибка»", async () => {
    await makeProperty("cut");
    fake.onActivate = () => { throw net(); };
    const res = await runReelsAutoBoostGuarded();
    expect(res).toMatchObject({ created: 0, failed: 1 });
    expect(await row("cut")).toMatchObject({ status: "FAILED", activationPending: false });
    expect(enabledInMeta()).toEqual([]);
  });

  it("включение оборвалось и пауза не прошла → строка остаётся ACTIVE, тревога, следующий проход добивает", async () => {
    await makeProperty("cut2");
    fake.onActivate = (id) => { fake.refusePause.add(id); throw net(); };
    await runReelsAutoBoostGuarded();
    expect(await row("cut2")).toMatchObject({ status: "ACTIVE", activationPending: true });
    expect(enabledInMeta()).toHaveLength(1);
    await expectNoUnknownLiveAds();
    expect(await alarms()).toBe(1);
    fake.refusePause.clear();
    fake.onActivate = null;
    await runReelsAutoBoostGuarded();
    expect(await row("cut2")).toMatchObject({ status: "FAILED" });
    expect(enabledInMeta()).toEqual([]);
  });

  it("процесс упал между записью и подтверждением → следующий проход ставит на паузу, даже если всё подходит", async () => {
    const { id } = await makeActive("crash", {}, { activationPending: true });
    await runReelsAutoBoostGuarded();
    expect(fake.ads.get(id)?.status).toBe("PAUSED");
    expect(await row("crash")).toMatchObject({ status: "FAILED", activationPending: false });
  });
});

describe("кнопка и крон одновременно", () => {
  it("замок в базе: второй проход пропущен, объявление одно", async () => {
    await makeProperty("race");
    const results = await Promise.all([runReelsAutoBoostGuarded(), runReelsAutoBoostGuarded()]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(fake.createdCount).toBe(1);
  });

  it("замок держит другой процесс → проход не начинается, кнопка отвечает 409", async () => {
    await makeProperty("busy");
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${REELS_AUTOBOOST_LOCK_ID}::bigint)::text AS locked`;
      expect(await runReelsAutoBoostGuarded()).toBeNull();
      const res = await request(app).post("/api/v1/ads/reels-autoboost/run").set({ Authorization: `Bearer ${directorToken}` }).send({});
      expect(res.status).toBe(409);
    }, { timeout: 15_000 });
    expect(fake.createdCount).toBe(0);
  });

  it("замок потерян посреди прохода: два прохода разом не оставляют неизвестного включённого", async () => {
    await makeProperty("nolock");
    await Promise.all([runReelsAutoBoostTick(), runReelsAutoBoostTick()]);
    expect(enabledInMeta().length).toBeLessThanOrEqual(1);
    await expectNoUnknownLiveAds();
  });

  it("замок потерян: второй проход занял ролик и включил своё → первое остаётся на паузе, номер не затёрт", async () => {
    await makeProperty("fence");
    fake.onCreative = async () => {
      fake.onCreative = null;
      await runReelsAutoBoostTick();
    };
    await runReelsAutoBoostTick();
    expect(fake.createdCount).toBe(2);
    expect(enabledInMeta()).toEqual([(await row("fence"))?.metaAdId]);
    await expectNoUnknownLiveAds();
  });

  it("другой проход остановил строку прямо перед нашим включением → включённое не остаётся неизвестным", async () => {
    await makeProperty("overtake");
    fake.onActivate = async (id) => {
      await prisma.reelAutoBoostAd.updateMany({ where: { metaAdId: id }, data: { status: "FAILED", activationPending: false } });
    };
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toEqual([]);
    expect((await row("overtake"))?.status).toBe("FAILED");
  });
});

describe("выключатель, пробный режим, смена группы", () => {
  it("выключили при 3 активных, одна пауза отказала → 2 стоят, экран «останавливаю 1», тревога одна, следующий проход добивает", async () => {
    const [a, b, c] = [await makeActive("s1"), await makeActive("s2"), await makeActive("s3")];
    fake.refusePause.add(b.id);
    const res = await patch(marketingToken, { enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.settings.enabled).toBe(false);
    expect(res.body.health.stopping).toBe(1);
    expect(res.body.counts).toMatchObject({ ACTIVE: 1, PAUSED: 2 });
    expect([a, c].map((x) => fake.ads.get(x.id)?.status)).toEqual(["PAUSED", "PAUSED"]);
    expect(await alarms()).toBe(1);

    // Крон при выключенном автопродвижении всё равно продолжает останавливать; тревога не чаще раза в час.
    await runReelsAutoBoostGuarded();
    expect(await alarms()).toBe(1);
    fake.refusePause.clear();
    expect(await runReelsAutoBoostGuarded()).toMatchObject({ ran: false, note: "выключено", paused: 1 });
    expect(enabledInMeta()).toEqual([]);
  });

  it("прошёл час, реклама всё ещё идёт → тревога повторяется", async () => {
    const { id } = await makeActive("hour");
    fake.refusePause.add(id);
    await live({ reelsAutoBoostEnabled: false });
    await runReelsAutoBoostGuarded();
    await prisma.pendingDirectorAlert.updateMany({ where: { tag: REEL_ADS_STOP_ALARM_TAG }, data: { createdAt: new Date(Date.now() - 61 * 60_000) } });
    await runReelsAutoBoostGuarded();
    expect(await alarms()).toBe(2);
    expect((await prisma.pendingDirectorAlert.findFirst({ where: { tag: REEL_ADS_STOP_ALARM_TAG } }))?.urgent).toBe(true);
  });

  it("вернули пробный режим → на паузу", async () => {
    await makeActive("dry");
    expect((await patch(marketingToken, { dryRun: true })).body.health.stopping).toBe(0);
    expect(enabledInMeta()).toEqual([]);
  });

  it("сменили группу → старые на паузу, в том числе без записанной группы", async () => {
    await makeActive("g1");
    await makeActive("g2", {}, { metaAdSetId: null });
    expect((await patch(directorToken, { adSetId: "120000000000777" })).status).toBe(200);
    expect(enabledInMeta()).toEqual([]);
    expect((await row("g1"))?.reason).toMatch(/группа/);
  });

  it("настройки поменяли мимо экрана → проход останавливает сам", async () => {
    await makeActive("db");
    await live({ reelsAutoBoostDryRun: true });
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toEqual([]);
  });

  it("выключили, пока объявление создавалось → не включается; выключили в миг включения → конец прохода останавливает", async () => {
    await makeProperty("mid");
    fake.onCreate = () => live({ reelsAutoBoostEnabled: false });
    await runReelsAutoBoostGuarded();
    expect(fake.createdCount).toBe(1);
    expect(enabledInMeta()).toEqual([]);

    fake.onCreate = null;
    await live();
    fake.onActivate = () => live({ reelsAutoBoostEnabled: false });
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toEqual([]);
    expect((await row("mid"))?.status).toBe("PAUSED");
  });

  it("объект продали, пока объявление создавалось → не включается", async () => {
    const p = await makeProperty("midsold");
    fake.onCreate = async () => { await prisma.property.update({ where: { id: p.id }, data: { status: "SOLD" } }); };
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toEqual([]);
  });
});

describe("пауза и стоп-лосс не зависят от подготовки", () => {
  const broken: Array<[string, () => Promise<void> | void]> = [
    ["к кабинету не подключён Instagram", () => { fake.instagram = null; }],
    ["кабинет не в долларах", () => { fake.currency = "TJS"; }],
    ["валюта не прочитана", () => { fake.currency = null; }],
    ["группа не читается", () => { fake.adSetError = net(); }],
    ["стёрт номер Страницы", () => live({ metaPageId: "" })],
    ["траты не читаются", () => { fake.spendError = net(); }],
  ];
  it.each(broken)("%s → проданный и без переписок всё равно на паузе, новых нет", async (_name, breakIt) => {
    await makeActive("sold", { status: "SOLD" });
    const loss = await makeActive("loss");
    const fine = await makeActive("fine");
    await makeProperty("new");
    fake.stats = new Map([[loss.id, { spend: 4, conversations: 0 }], [fine.id, { spend: 3, conversations: 1 }]]);
    await breakIt();
    const res = await runReelsAutoBoostGuarded();
    expect(res?.note).toBeTruthy();
    expect(enabledInMeta()).toEqual([fine.id]);
    expect((await row("sold"))?.reason).toMatch(/продан/);
    expect((await row("loss"))?.reason).toMatch(/стоп-лосс/);
    expect(fake.createdCount).toBe(0);
  });

  it.each([["снят", { status: "WITHDRAWN" }], ["в Корзине", { deletedAt: new Date() }], ["ушёл с сайта", { publishedOnSite: false }]])(
    "объект %s → пауза",
    async (_name, over) => {
      await makeActive("gone", over);
      await runReelsAutoBoostGuarded();
      expect(enabledInMeta()).toEqual([]);
    }
  );

  it("расход не читается → прежние цифры целы, новых нет, срочная тревога, пока есть активные", async () => {
    await makeActive("blind", {}, { spendUsd: 2, conversations: 1 });
    await makeProperty("new");
    fake.statsError = net();
    await runReelsAutoBoostGuarded();
    expect(Number((await row("blind"))?.spendUsd)).toBe(2);
    expect(fake.createdCount).toBe(0);
    expect(await alarms()).toBe(1);
  });

  it("объявление с расходом пропало из ответа → это недочитанный ответ, а не ноль", async () => {
    await makeActive("hole", {}, { spendUsd: 3, conversations: 1 });
    await makeProperty("new");
    const res = await runReelsAutoBoostGuarded();
    expect(Number((await row("hole"))?.spendUsd)).toBe(3);
    expect(res?.note).toMatch(/расход/);
    expect(fake.createdCount).toBe(0);
  });

  it("маркер пропал при активных → срочная тревога, а не тишина", async () => {
    await makeActive("notoken", { status: "SOLD" });
    fake.token = null;
    await runReelsAutoBoostGuarded();
    expect((await row("notoken"))?.status).toBe("ACTIVE");
    expect(await alarms()).toBe(1);
  });

  it("переписка дороже 4 $ → пауза", async () => {
    const { id } = await makeActive("dear");
    fake.stats = new Map([[id, { spend: 4.5, conversations: 1 }]]);
    await runReelsAutoBoostGuarded();
    expect((await row("dear"))?.reason).toMatch(/одна переписка/);
    expect(enabledInMeta()).toEqual([]);
  });
});

describe("потолок трат и предел новых", () => {
  it("не больше двух новых за проход, следующий проход продолжает", async () => {
    for (const tag of ["n1", "n2", "n3", "n4", "n5"]) await makeProperty(tag);
    expect(await runReelsAutoBoostGuarded()).toMatchObject({ created: 2, note: null });
    expect(enabledInMeta()).toHaveLength(2);
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toHaveLength(4);
    await expectNoUnknownLiveAds();
  });

  it.each([["дня", { today: 10, month: 20 }], ["месяца", { today: 1, month: 100 }]])(
    "потолок %s → все на паузу, новых нет; запас появился → включается то же объявление",
    async (name, spend) => {
      const { id } = await makeActive("cap");
      await makeProperty("new", {}, 2);
      fake.spend = spend;
      const res = await runReelsAutoBoostGuarded();
      expect(res?.note).toContain(`потолок ${name}`);
      expect(enabledInMeta()).toEqual([]);
      expect(await row("cap")).toMatchObject({ status: "PAUSED", pausedByCap: true });
      expect(fake.createdCount).toBe(0);

      fake.spend = { today: 0, month: 20 };
      await control({ maxNewPerRun: 1 });
      await runReelsAutoBoostGuarded();
      expect(enabledInMeta()).toEqual([id]);
      expect(await row("cap")).toMatchObject({ status: "ACTIVE", pausedByCap: false, attempts: 1 });
      expect(fake.createdCount).toBe(0);
    }
  );

  it("чуть ниже потолка → работает", async () => {
    await makeProperty("under");
    fake.spend = { today: 9.99, month: 99.99 };
    expect(await runReelsAutoBoostGuarded()).toMatchObject({ created: 1 });
  });

  it.each([
    ["бюджет не прочитан", { dailyBudget: null }, /бюджет/],
    ["бюджет группы выше потолка", { dailyBudget: 20 }, /20\.00 \$ в день, это выше потолка/],
    ["группа на паузе в Meta", { effectiveStatus: "CAMPAIGN_PAUSED" }, /не активна/],
    ["статус группы неизвестен", { effectiveStatus: null }, /не активна/],
  ])("%s → новых не создаём, идущие продолжают", async (_name, over, note) => {
    const { id } = await makeActive("goes");
    await makeProperty("new");
    fake.adSet = { ...fake.adSet, ...over };
    expect((await runReelsAutoBoostGuarded())?.note).toMatch(note);
    expect(fake.createdCount).toBe(0);
    expect(enabledInMeta()).toEqual([id]);
  });

  it("пауза не проходит → новых не добавляем", async () => {
    const { id } = await makeActive("stuck", { status: "SOLD" });
    await makeProperty("new");
    fake.refusePause.add(id);
    await runReelsAutoBoostGuarded();
    expect(fake.createdCount).toBe(0);
    expect(await alarms()).toBe(1);
  });
});

describe("удалить навсегда", () => {
  const purge = (id: string) => request(app).delete(`/api/v1/properties/${id}/permanent`).set({ Authorization: `Bearer ${directorToken}` });

  it("пауза не прошла → отказ понятным текстом, объект и номер объявления целы; прошла → удалён", async () => {
    const { p, id } = await makeActive("purge", { deletedAt: new Date() });
    fake.refusePause.add(id);
    const refused = await purge(p.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/ещё в рекламе/);
    expect((await row("purge"))?.metaAdId).toBe(id);
    fake.refusePause.clear();
    expect((await purge(p.id)).status).toBeLessThan(300);
    expect(enabledInMeta()).toEqual([]);
    expect(await prisma.property.findUnique({ where: { id: p.id } })).toBeNull();
  });

  it("автопродвижение выключено, а объявление ещё идёт → тоже сначала пауза", async () => {
    const { p } = await makeActive("purge2", { deletedAt: new Date() });
    await live({ reelsAutoBoostEnabled: false });
    expect((await purge(p.id)).status).toBeLessThan(300);
    expect(enabledInMeta()).toEqual([]);
  });
});

describe("экран и права", () => {
  it("сверху причина, потолок и траты; в пробном режиме старая причина не висит", async () => {
    fake.instagram = null;
    fake.spend = { today: 1.5, month: 12 };
    await runReelsAutoBoostGuarded(NOW);
    const get = () => request(app).get("/api/v1/ads/reels-autoboost").set({ Authorization: `Bearer ${directorToken}` });
    const res = await get();
    expect(res.body.settings).toMatchObject({ dailyCapUsd: 10, monthlyCapUsd: 100, maxNewPerRun: 2, maxCostPerConversationUsd: 4 });
    expect(res.body.health).toMatchObject({
      problem: "К рекламному кабинету не подключён Instagram", lastRunAt: NOW.toISOString(), spentTodayUsd: 1.5, spentMonthUsd: 12, stopping: 0,
    });
    await live({ reelsAutoBoostDryRun: true });
    expect((await get()).body.health.problem).toBeNull();
  });

  it("поднять потолок может только директор (и в пробном режиме), опустить — и маркетолог", async () => {
    await live({ reelsAutoBoostDryRun: true });
    for (const body of [{ dailyCapUsd: 50 }, { monthlyCapUsd: 500 }, { maxNewPerRun: 5 }, { maxCostPerConversationUsd: 9 }]) {
      expect((await patch(marketingToken, body)).status, JSON.stringify(body)).toBe(403);
    }
    expect((await patch(marketingToken, { dailyCapUsd: 5 })).body.settings.dailyCapUsd).toBe(5);
    expect((await patch(directorToken, { dailyCapUsd: 15 })).body.settings.dailyCapUsd).toBe(15);
    expect((await patch(directorToken, { dailyCapUsd: 0 })).status).toBe(400);
  });
});

describe("сторож: одна дверь", () => {
  const src = path.resolve(__dirname, "../src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (e.name === "generated" ? [] : files(path.join(dir, e.name))) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []);
  const using = (re: RegExp) =>
    files(src).filter((f) => re.test(readFileSync(f, "utf8"))).map((f) => path.relative(src, f).split(path.sep).join("/")).sort();

  it("включает рекламу одно место, останавливает одно место", () => {
    expect(using(/await setAdStatus\([^)]*"ACTIVE"\)/)).toEqual(["lib/ads/reelsAutoBoost.ts"]);
    expect(using(/await setAdStatus\([^)]*"PAUSED"\)/)).toEqual(["lib/ads/reelsAutoBoostStop.ts"]);
  });

  it("проход зовут только под замком", () => {
    expect(using(/runReelsAutoBoostTick\(/)).toEqual(["lib/ads/reelsAutoBoost.ts"]);
  });

  it("объект стирают только там, где сначала останавливают его рекламу", () => {
    for (const f of using(/\bproperty\.delete(Many)?\(/)) {
      expect(readFileSync(path.join(src, f), "utf8"), f).toMatch(/stopReelAdsBeforePurge\(/);
    }
  });
});
