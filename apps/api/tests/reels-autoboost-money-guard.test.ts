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

interface FakeAd { id: string; mediaId: string; adSetId: string; status: "ACTIVE" | "PAUSED" | "DELETED" | "ARCHIVED"; name?: string }
const net = vi.hoisted(() => () => new Error("The operation was aborted due to timeout"));

const fake = vi.hoisted(() => ({
  ads: new Map<string, { id: string; mediaId: string; adSetId: string; status: "ACTIVE" | "PAUSED" | "DELETED" | "ARCHIVED"; name?: string }>(),
  seq: 0,
  token: "test-token" as string | null,
  currency: "USD" as string | null,
  /** Статус объявления и список объявлений группы не читаются. */
  statusError: null as Error | null,
  listError: null as Error | null,
  /** Группы, которые Meta не отдаёт вовсе. */
  brokenGroups: new Set<string>(),
  onStatus: null as null | (() => Promise<void> | void),
  statusCalls: 0,
  instagram: "ig-1" as string | null,
  adSet: { accountId: "act_1", effectiveStatus: "ACTIVE" as string | null, dailyBudget: 10 as number | null },
  adSetError: null as Error | null,
  spend: { today: 0, month: 0 } as { today: number; month: number; todayStart?: string; monthStart?: string },
  spendError: null as Error | null,
  stats: new Map<string, { spend: number; conversations: number }>(),
  statsError: null as Error | null,
  /** Объявления, на паузу которых Meta отвечает отказом. */
  refusePause: new Set<string>(),
  onCreative: null as null | (() => Promise<void> | void),
  onCreate: null as null | (() => Promise<void> | void),
  onActivate: null as null | ((id: string) => Promise<void> | void),
  /** Meta уже поставила на паузу, ответ ещё не дошёл до CRM. */
  onPause: null as null | ((id: string) => Promise<void> | void),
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
  fetchAccountInfo: async () => ({ currency: fake.currency, timezone: "Asia/Dushanbe" }),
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
    else await fake.onPause?.(id);
  },
  fetchAdStatus: async (_c: unknown, id: string) => {
    fake.statusCalls++;
    await fake.onStatus?.();
    if (fake.statusError) throw fake.statusError;
    return fake.ads.get(id)?.status ?? "DELETED";
  },
  fetchAdSetAds: async (_c: unknown, adSetId: string) => {
    if (fake.listError || fake.brokenGroups.has(adSetId)) throw fake.listError ?? net();
    return [...fake.ads.values()]
      .filter((a) => a.adSetId === adSetId && a.status !== "DELETED" && a.status !== "ARCHIVED")
      .map((a) => ({ id: a.id, name: a.name ?? `Reels 1 ${a.mediaId}`, status: a.status }));
  },
  fetchAdSetAdStats: async () => {
    if (fake.statsError) throw fake.statsError;
    return fake.stats;
  },
  fetchAdSetSpend: async (_c: unknown, adSetId: string) => {
    if (fake.spendError || fake.brokenGroups.has(adSetId)) throw fake.spendError ?? net();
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
const NEXT_DAY = new Date(NOW.getTime() + 24 * HOUR);
let saved: Record<string, unknown> = {};
let districtId = "";
let directorToken = "";
let marketingToken = "";
const agentIds: string[] = [];
const propertyIds: string[] = [];
const media = (tag: string) => `igm-guard-${runId}-${tag}`;
const row = (tag: string) => prisma.reelAutoBoostAd.findUnique({ where: { instagramMediaId: media(tag) } });
const enabledInMeta = () => [...fake.ads.values()].filter((a) => a.status === "ACTIVE").map((a) => a.id).sort();
const alarms = (tag = REEL_ADS_STOP_ALARM_TAG) => prisma.pendingDirectorAlert.count({ where: { tag } });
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
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: "reels-autoboost" } } });
  await prisma.reelAutoBoostControl.deleteMany();
  await prisma.reelAutoBoostReleasedAd.deleteMany();
  fake.ads.clear();
  fake.stats = new Map();
  fake.refusePause.clear();
  fake.brokenGroups.clear();
  Object.assign(fake, {
    token: "test-token", currency: "USD", instagram: "ig-1", statusError: null, listError: null, adSetError: null, spendError: null, statsError: null,
    adSet: { accountId: "act_1", effectiveStatus: "ACTIVE", dailyBudget: 10 }, spend: { today: 0, month: 0 },
    onCreative: null, onCreate: null, onActivate: null, onPause: null, onStatus: null, statusCalls: 0, createdCount: 0,
  });
  await live();
});

afterAll(async () => {
  await prisma.reelAutoBoostAd.deleteMany();
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.reelAutoBoostControl.deleteMany();
  await prisma.reelAutoBoostReleasedAd.deleteMany();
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

  it("Meta молчит → настройка сохранена, ответ раньше 20 секунд, пауза доводится в фоне", async () => {
    const { id } = await makeActive("bg");
    let release = () => {};
    fake.onPause = () => new Promise<void>((resolve) => { release = resolve; setTimeout(resolve, 22_000); });
    const started = Date.now();
    const res = await patch(directorToken, { enabled: false });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(res.body).toMatchObject({ settings: { enabled: false }, health: { stopping: 1 } });
    release();
    await expect.poll(async () => (await row("bg"))?.status, { timeout: 5_000 }).toBe("PAUSED");
    expect(fake.ads.get(id)?.status).toBe("PAUSED");
  }, 30_000);

  it.each([["без идущих", "PAUSED", 1], ["с идущим", "ACTIVE", 0]] as const)(
    "старая группа %s не читается → новых создано: %s, %i",
    async (_name, status, created) => {
      const old = "120000000000333";
      await makeActive("oldgroup", {}, { metaAdSetId: old, status });
      fake.ads.get((await row("oldgroup"))!.metaAdId!)!.adSetId = old;
      fake.ads.get((await row("oldgroup"))!.metaAdId!)!.status = status;
      if (status === "ACTIVE") fake.refusePause.add((await row("oldgroup"))!.metaAdId!);
      await makeProperty("new");
      fake.brokenGroups.add(old);
      await runReelsAutoBoostGuarded();
      expect(fake.createdCount).toBe(created);
    }
  );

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

      // Внутри тех же суток траты не падают: день сменяется, у месяца поднимают потолок.
      if (name === "дня") fake.spend = { today: 0, month: 20 };
      await control({ maxNewPerRun: 1, monthlyCapUsd: 200 });
      await runReelsAutoBoostGuarded(name === "дня" ? NEXT_DAY : NOW);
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

describe("пауза по потолку включается обратно только если остановила CRM", () => {
  const FULL = { today: 10, month: 20 };
  /** Новые сутки, запас снова есть. */
  const nextDay = async () => {
    fake.spend = { today: 0, month: 20 };
    fake.statusError = null;
    await runReelsAutoBoostGuarded(NEXT_DAY);
  };

  it("человек поставил на паузу в Ads Manager до потолка → назавтра не включается", async () => {
    const { id } = await makeActive("hand");
    fake.ads.get(id)!.status = "PAUSED";
    fake.spend = FULL;
    await runReelsAutoBoostGuarded();
    expect(await row("hand")).toMatchObject({ status: "PAUSED", pausedByCap: false });
    await nextDay();
    expect(enabledInMeta()).toEqual([]);
  });

  it("статус перед паузой не прочитан → пауза окончательная", async () => {
    await makeActive("unknown");
    fake.spend = FULL;
    fake.statusError = net();
    await runReelsAutoBoostGuarded();
    expect(await row("unknown")).toMatchObject({ status: "PAUSED", pausedByCap: false });
    await nextDay();
    expect(enabledInMeta()).toEqual([]);
  });

  const back = { status: "AVAILABLE", deletedAt: null, publishedOnSite: true };
  it.each([
    ["продан", { status: "SOLD" }], ["в брони", { status: "RESERVED" }], ["снят", { status: "WITHDRAWN" }], ["в Корзине", { deletedAt: new Date() }],
  ])("после паузы по потолку объект %s, потом вернулся → реклама сама не возобновляется", async (_name, over) => {
    const { p } = await makeActive("capgone");
    fake.spend = FULL;
    await runReelsAutoBoostGuarded();
    expect((await row("capgone"))?.pausedByCap).toBe(true);
    await prisma.property.update({ where: { id: p.id }, data: over as never });
    await runReelsAutoBoostGuarded();
    await prisma.property.update({ where: { id: p.id }, data: back as never });
    await nextDay();
    expect(enabledInMeta()).toEqual([]);
  });

  it.each([
    ["выключили", { enabled: false }, { enabled: true }],
    ["вернули пробный режим", { dryRun: true }, { dryRun: false }],
    ["сменили группу", { adSetId: "120000000000777" }, { adSetId: SET }],
  ])("после паузы по потолку %s и вернули назад → не возобновляется", async (_name, off, on) => {
    await makeActive("capoff");
    fake.spend = FULL;
    await runReelsAutoBoostGuarded();
    expect((await patch(directorToken, off)).status).toBe(200);
    expect((await patch(directorToken, on)).status).toBe(200);
    await nextDay();
    expect(enabledInMeta()).toEqual([]);
  });
});

describe("траты не прочитаны", () => {
  const spendUnread = async (tag: string) => {
    const { id } = await makeActive(tag);
    fake.stats = new Map([[id, { spend: 1, conversations: 1 }]]);
    fake.spendError = net();
    return id;
  };

  it("есть активные → срочная тревога, не чаще раза в час", async () => {
    await spendUnread("sp1");
    await runReelsAutoBoostGuarded();
    await runReelsAutoBoostGuarded();
    expect(await alarms()).toBe(1);
  });

  it("нет активных → тревоги нет", async () => {
    fake.spendError = net();
    await runReelsAutoBoostGuarded();
    expect(await alarms()).toBe(0);
  });

  it("два часа подряд → временная пауза; прочитали снова → то же объявление включается", async () => {
    const id = await spendUnread("sp2");
    await runReelsAutoBoostGuarded(NOW);
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + 1.5 * HOUR));
    expect(enabledInMeta()).toEqual([id]);
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + 2 * HOUR));
    expect(enabledInMeta()).toEqual([]);
    expect(await row("sp2")).toMatchObject({ status: "PAUSED", pausedByCap: true });
    fake.spendError = null;
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + 2.5 * HOUR));
    expect(enabledInMeta()).toEqual([id]);
  });

  it("между отказами была удачная проверка → отсчёт двух часов начинается заново", async () => {
    const id = await spendUnread("sp3");
    await runReelsAutoBoostGuarded(NOW);
    fake.spendError = null;
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + HOUR));
    fake.spendError = net();
    await runReelsAutoBoostGuarded(new Date(NOW.getTime() + 2.5 * HOUR));
    expect(enabledInMeta()).toEqual([id]);
  });

  it.each([
    ["список дня пришёл пустым", { today: 0, month: 50 }],
    ["оба списка пришли пустыми", { today: 0, month: 0 }],
  ])("%s внутри тех же суток → недочитано: новых нет, тревога, на экране прежняя большая сумма", async (_name, spend) => {
    const { id } = await makeActive("drop");
    fake.stats = new Map([[id, { spend: 1, conversations: 1 }]]);
    fake.spend = { today: 5, month: 50 };
    await runReelsAutoBoostGuarded();
    await makeProperty("new");
    fake.spend = spend;
    const res = await runReelsAutoBoostGuarded();
    expect(res?.note).toBeTruthy();
    expect(fake.createdCount).toBe(0);
    expect(await alarms()).toBe(1);
    const saved = await prisma.reelAutoBoostControl.findUnique({ where: { id: "singleton" } });
    expect([Number(saved?.spentTodayUsd), Number(saved?.spentMonthUsd)]).toEqual([5, 50]);
  });

  it("месяц 100 → 98 держится: два чтения верим большей сумме, третье принимает новую; тревог нет", async () => {
    const { id } = await makeActive("low");
    const at = (h: number) => new Date(NOW.getTime() + h * HOUR);
    const day = { todayStart: "2026-12-25", monthStart: "2026-12-01" };
    fake.stats = new Map([[id, { spend: 1, conversations: 1 }]]);
    fake.spend = { today: 1, month: 100, ...day };
    await runReelsAutoBoostGuarded(NOW);
    fake.spend = { today: 1, month: 98, ...day };
    for (const h of [1, 2]) {
      expect((await runReelsAutoBoostGuarded(at(h)))?.note).toContain("потолок месяца: потрачено 100.00");
      expect(enabledInMeta()).toEqual([]);
    }
    expect(await runReelsAutoBoostGuarded(at(3))).toMatchObject({ note: null });
    expect(enabledInMeta()).toEqual([id]);
    expect(await alarms()).toBe(0);
  });

  it("день 0,30 → 0,20: проход идёт дальше, новые создаются, тревоги нет", async () => {
    const { id } = await makeActive("cents");
    fake.stats = new Map([[id, { spend: 0.2, conversations: 0 }]]);
    fake.spend = { today: 0.3, month: 5, todayStart: "2026-12-25", monthStart: "2026-12-01" };
    await runReelsAutoBoostGuarded();
    await makeProperty("new");
    fake.spend = { ...fake.spend, today: 0.2 };
    expect(await runReelsAutoBoostGuarded()).toMatchObject({ created: 1, note: null });
    expect(await alarms()).toBe(0);
  });

  it("пустой список после 9 $ два часа → временная пауза; список вернулся → включается сам", async () => {
    const { id } = await makeActive("nine");
    fake.stats = new Map([[id, { spend: 1, conversations: 1 }]]);
    fake.spend = { today: 9, month: 9 };
    await runReelsAutoBoostGuarded(NOW);
    fake.spend = { today: 0, month: 0 };
    // Те же сутки: сдвигаем не часы прохода, а начало слепоты.
    await runReelsAutoBoostGuarded(NOW);
    expect(await alarms()).toBe(1);
    await control({ spendUnreadSince: new Date(NOW.getTime() - 2 * HOUR) });
    await runReelsAutoBoostGuarded(NOW);
    expect(enabledInMeta()).toEqual([]);
    fake.spend = { today: 9, month: 9 };
    await runReelsAutoBoostGuarded(NOW);
    expect(enabledInMeta()).toEqual([id]);
  });

  it("время прохода вышло посреди опроса статусов → остальные ждут следующего прохода", async () => {
    for (const tag of ["t1", "t2", "t3"]) await makeActive(tag, {}, { spendUsd: 3, conversations: 1 });
    const real = Date.now.bind(Date);
    let shift = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + shift);
    try {
      fake.onStatus = () => { shift = 9 * 60_000; };
      await runReelsAutoBoostGuarded();
    } finally {
      clock.mockRestore();
    }
    expect(fake.statusCalls).toBe(1);
  });

  it("потолок дня достигнут, список опустел → потолок держится по большей сумме", async () => {
    fake.spend = { today: 10, month: 20 };
    await runReelsAutoBoostGuarded();
    const { id } = await makeActive("drop2");
    fake.stats = new Map([[id, { spend: 1, conversations: 1 }]]);
    fake.spend = { today: 0, month: 0 };
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toEqual([]);
  });

  it("новые сутки: сумма дня обнулилась → это норма", async () => {
    fake.spend = { today: 5, month: 50 };
    await runReelsAutoBoostGuarded();
    await makeProperty("fresh");
    fake.spend = { today: 0, month: 50 };
    expect(await runReelsAutoBoostGuarded(NEXT_DAY)).toMatchObject({ created: 1, note: null });
  });
});

describe("объявление пропало из отчёта Meta", () => {
  it.each(["DELETED", "ARCHIVED", "PAUSED"] as const)("в Meta %s → «пауза», новые создаются, тревог нет", async (status) => {
    const { id } = await makeActive("hole2", {}, { spendUsd: 3, conversations: 1 });
    fake.ads.get(id)!.status = status;
    await makeProperty("new");
    expect(await runReelsAutoBoostGuarded()).toMatchObject({ created: 1, note: null });
    expect(await row("hole2")).toMatchObject({ status: "PAUSED", pausedByCap: false });
    expect(await alarms()).toBe(0);
  });
});

describe("гонки после потерянного замка", () => {
  it("Б поставил паузу, А включил и подтвердил, Б дописывает → включённое не остаётся неизвестным", async () => {
    const { id } = await makeActive("ra", { status: "SOLD" });
    fake.onPause = async () => {
      fake.onPause = null;
      fake.ads.get(id)!.status = "ACTIVE";
      await prisma.reelAutoBoostAd.update({ where: { instagramMediaId: media("ra") }, data: { status: "ACTIVE", activationPending: false } });
    };
    await runReelsAutoBoostTick();
    await expectNoUnknownLiveAds();
    expect(enabledInMeta()).toEqual([]);
    expect((await row("ra"))?.status).toBe("PAUSED");
  });

  it("Б ставит паузу, а строку уже занял другой с другим объявлением → чужая запись цела, своё на паузе", async () => {
    const { id } = await makeActive("rc", { status: "SOLD" });
    fake.onPause = async () => {
      fake.onPause = null;
      fake.ads.set("other", { id: "other", mediaId: media("rc"), adSetId: SET, status: "ACTIVE" });
      await prisma.reelAutoBoostAd.update({ where: { instagramMediaId: media("rc") }, data: { metaAdId: "other", attempts: 2 } });
    };
    await runReelsAutoBoostTick();
    expect(fake.ads.get(id)?.status).toBe("PAUSED");
    expect((await row("rc"))?.metaAdId).toBe("other");
    await expectNoUnknownLiveAds();
  });

  it("А ждёт креатив, Б создал и включил своё, А падает по тайм-ауту → запись Б цела", async () => {
    await makeProperty("rb");
    fake.onCreative = async () => {
      fake.onCreative = null;
      await runReelsAutoBoostTick();
      throw net();
    };
    await runReelsAutoBoostTick();
    expect(enabledInMeta()).toHaveLength(1);
    expect(await row("rb")).toMatchObject({ status: "ACTIVE", metaAdId: enabledInMeta()[0] });
    await expectNoUnknownLiveAds();
  });
});

describe("сверка с Meta", () => {
  it.each(["PAUSED", "FAILED", "SKIPPED"] as const)("наше включено, а в CRM %s → на паузу", async (status) => {
    const { id } = await makeActive("ghost", {}, { status, attempts: 3 });
    await runReelsAutoBoostGuarded();
    expect(fake.ads.get(id)?.status).toBe("PAUSED");
    expect((await row("ghost"))?.status).not.toBe("ACTIVE");
  });

  it("наше включено без записанного номера (узнаём по имени) → на паузу", async () => {
    const { id } = await makeActive("noid", {}, { status: "FAILED", metaAdId: null, attempts: 3 });
    await runReelsAutoBoostGuarded();
    expect(fake.ads.get(id)?.status).toBe("PAUSED");
  });

  it("наше включено, пауза не проходит → строка снова ACTIVE, тревога, новых нет", async () => {
    const { id } = await makeActive("ghost2", {}, { status: "PAUSED" });
    await makeProperty("new");
    fake.refusePause.add(id);
    await runReelsAutoBoostGuarded();
    await expectNoUnknownLiveAds();
    expect(await alarms()).toBe(1);
    expect(fake.createdCount).toBe(0);
  });

  it("выключено, а наше включено в Meta → всё равно на паузу", async () => {
    const { id } = await makeActive("ghost3", {}, { status: "PAUSED" });
    await live({ reelsAutoBoostEnabled: false });
    await runReelsAutoBoostGuarded();
    expect(fake.ads.get(id)?.status).toBe("PAUSED");
  });

  it("объект удалён навсегда, а его объявление включили → узнаём по имени и ставим на паузу", async () => {
    fake.ads.set("purged", { id: "purged", mediaId: "x", adSetId: SET, status: "ACTIVE", name: "Reels 5 17890000000000001" });
    expect(await runReelsAutoBoostGuarded()).toMatchObject({ paused: 1 });
    expect(enabledInMeta()).toEqual([]);
  });

  it("человек остановил идущее в Ads Manager → в CRM тоже «пауза»", async () => {
    const { id } = await makeActive("byhand");
    fake.ads.get(id)!.status = "PAUSED";
    await runReelsAutoBoostGuarded();
    expect((await row("byhand"))?.status).toBe("PAUSED");
  });

  it("чужое в группе → не трогаем, тревога раз в сутки, число на экране", async () => {
    fake.ads.set("foreign", { id: "foreign", mediaId: "x", adSetId: SET, status: "ACTIVE", name: "Реклама новостройки" });
    await runReelsAutoBoostGuarded();
    await runReelsAutoBoostGuarded();
    expect(enabledInMeta()).toEqual(["foreign"]);
    expect(await alarms("reels-autoboost-foreign")).toBe(1);
    const res = await request(app).get("/api/v1/ads/reels-autoboost").set({ Authorization: `Bearer ${directorToken}` });
    expect(res.body.health.foreignAds).toBe(1);
  });

  it("список не прочитан → новых не создаём, идущие продолжают", async () => {
    const { id } = await makeActive("goes");
    await makeProperty("new");
    fake.listError = net();
    expect((await runReelsAutoBoostGuarded())?.note).toMatch(/список/);
    expect(fake.createdCount).toBe(0);
    expect(enabledInMeta()).toEqual([id]);
  });
});

describe("вытеснение старого", () => {
  it("старое не встало на паузу → новое в этом проходе не создаётся", async () => {
    const { id } = await makeActive("old", { publishedPostIds: { INSTAGRAM: media("old"), RAW_VIDEO_PUBLISHED_AT: new Date(NOW.getTime() - 48 * HOUR).toISOString() } });
    await makeProperty("new");
    await live({ reelsAutoBoostMaxActive: 1 });
    fake.refusePause.add(id);
    const res = await runReelsAutoBoostGuarded();
    expect(fake.createdCount).toBe(0);
    expect(res?.note).toMatch(/не ставит на паузу/);
  });
});

describe("удалить навсегда, когда Meta недоступна", () => {
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const purge = (id: string) => request(app).delete(`/api/v1/properties/${id}/permanent`).set(as(directorToken));
  const byHand = (id: string, token: string) => request(app).post(`/api/v1/properties/${id}/reel-ad-stopped`).set(as(token)).send({});

  it("отказ с кодом → директор подтвердил остановку → журнал, удаление проходит, тревог больше нет", async () => {
    const { p, id } = await makeActive("down", { deletedAt: new Date() });
    fake.refusePause.add(id);
    fake.statusError = net();
    const refused = await purge(p.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("REEL_AD_LIVE");
    expect((await byHand(p.id, marketingToken)).status).toBe(403);
    expect((await byHand(p.id, directorToken)).status).toBe(200);
    expect(await prisma.reelAutoBoostReleasedAd.findUnique({ where: { metaAdId: id } })).toMatchObject({ metaAdSetId: SET, confirmedAt: null });
    await expect.poll(() => prisma.auditLog.count({ where: { action: "REEL_AD_STOPPED_BY_HAND", entityId: p.id } })).toBe(1);
    await prisma.pendingDirectorAlert.deleteMany({ where: { tag: REEL_ADS_STOP_ALARM_TAG } });
    expect((await purge(p.id)).status).toBeLessThan(300);
    expect(await prisma.property.findUnique({ where: { id: p.id } })).toBeNull();
    fake.listError = net();
    await runReelsAutoBoostGuarded();
    expect(await alarms()).toBe(0);
  });

  /** Удалить объект по слову директора, пока Meta молчит. */
  const releaseBlind = async (tag: string) => {
    const { p, id } = await makeActive(tag, { deletedAt: new Date() });
    fake.statusError = net();
    expect((await byHand(p.id, directorToken)).status).toBe(200);
    expect((await purge(p.id)).status).toBeLessThan(300);
    fake.statusError = null;
    return id;
  };
  const released = (id: string) => prisma.reelAutoBoostReleasedAd.findUnique({ where: { metaAdId: id } });

  it("Meta говорит «включено» → отказ, строка остаётся ACTIVE; уже стоит → закрыто без проверки на будущее", async () => {
    const { p, id } = await makeActive("lie", { deletedAt: new Date() });
    const refused = await byHand(p.id, directorToken);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: "Объявление ещё идёт, остановите его в Ads Manager", code: "REEL_AD_LIVE" });
    expect((await row("lie"))?.status).toBe("ACTIVE");
    fake.ads.get(id)!.status = "PAUSED";
    expect((await byHand(p.id, directorToken)).status).toBe(200);
    expect(await released(id)).toBeNull();
  });

  it("статус не отвечает → ждём не дольше 5 секунд и разрешаем", async () => {
    const { p, id } = await makeActive("mute", { deletedAt: new Date() });
    let release = () => {};
    fake.onStatus = () => new Promise<void>((resolve) => { release = resolve; setTimeout(resolve, 9_000); });
    const started = Date.now();
    expect((await byHand(p.id, directorToken)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(8_000);
    release();
    expect(await released(id)).not.toBeNull();
  }, 20_000);

  it.each([["боевой режим", {}], ["выключено", { reelsAutoBoostEnabled: false }], ["пробный режим", { reelsAutoBoostDryRun: true }]])(
    "%s: подтвердили, а объявление шло → на паузу и срочная тревога, потом больше не спрашиваем",
    async (_name, mode) => {
      const id = await releaseBlind("wrong");
      // Имя сменили, группу опустошили: узнать объявление можно только по записанному номеру.
      Object.assign(fake.ads.get(id)!, { name: "Без имени", adSetId: "120000000000555" });
      await live(mode);
      await runReelsAutoBoostGuarded();
      expect(fake.ads.get(id)?.status).toBe("PAUSED");
      expect(await prisma.pendingDirectorAlert.count({ where: { tag: { startsWith: "reels-autoboost" }, urgent: true } })).toBe(1);
      expect((await released(id))?.confirmedAt).not.toBeNull();
      fake.statusCalls = 0;
      await runReelsAutoBoostGuarded();
      expect(fake.statusCalls).toBe(0);
    }
  );

  it("Meta всё ещё молчит → запись ждёт; ответила «на паузе» → закрыта без тревоги", async () => {
    const id = await releaseBlind("wait");
    fake.statusError = net();
    await runReelsAutoBoostGuarded();
    expect((await released(id))?.confirmedAt).toBeNull();
    fake.statusError = null;
    fake.ads.get(id)!.status = "PAUSED";
    await runReelsAutoBoostGuarded();
    expect((await released(id))?.confirmedAt).not.toBeNull();
    expect(await alarms()).toBe(0);
  });

  it("идёт проверка рекламы → свой код и «подождите минуту», а не «остановите сами»", async () => {
    const { p } = await makeActive("locked", { deletedAt: new Date() });
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${REELS_AUTOBOOST_LOCK_ID}::bigint)::text AS locked`;
      const res = await purge(p.id);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "REEL_AD_BUSY", error: expect.stringMatching(/подождите минуту/i) });
    }, { timeout: 25_000 });
  }, 30_000);

  it("объект не в Корзине → подтверждать нечего, строка остаётся ACTIVE", async () => {
    const { p } = await makeActive("notrash");
    expect((await byHand(p.id, directorToken)).status).toBe(404);
    expect((await row("notrash"))?.status).toBe("ACTIVE");
  });

  it("Meta молчит → понятный отказ раньше 25 секунд, объект цел", async () => {
    const { p } = await makeActive("slow", { deletedAt: new Date() });
    let release = () => {};
    fake.onPause = () => new Promise<void>((resolve) => { release = resolve; });
    const started = Date.now();
    const res = await purge(p.id);
    expect(Date.now() - started).toBeLessThan(25_000);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: expect.stringMatching(/Meta не отвечает, попробуйте позже/), code: "REEL_AD_LIVE" });
    expect(await prisma.property.findUnique({ where: { id: p.id } })).not.toBeNull();
    release();
    // Пауза, начатая до ответа, доводится до конца в фоне.
    await expect.poll(async () => (await row("slow"))?.status, { timeout: 5_000 }).toBe("PAUSED");
  }, 40_000);
});

describe("ослабить защиту может только директор", () => {
  const base = { reelsAutoBoostStopLossSpendUsd: 4, reelsAutoBoostMaxActive: 10, reelsAutoBoostMaxAgeDays: 10 };
  const weaker = [
    { stopLossSpendUsd: 9 }, { stopLossSpendUsd: 0 }, { maxActive: 11 }, { maxAgeDays: 11 }, { adSetId: "120000000000777" },
    { dailyCapUsd: 50 }, { monthlyCapUsd: 500 }, { maxCostPerConversationUsd: 9 }, { dryRun: false },
  ];
  it.each([["выключено", { reelsAutoBoostEnabled: false, reelsAutoBoostDryRun: true }], ["пробный режим", { reelsAutoBoostDryRun: true }], ["боевой режим", {}]])(
    "%s: ослабить — 403 маркетологу и 200 директору, усилить — и маркетологу",
    async (name, mode) => {
      await live({ ...base, ...mode });
      const bodies = name === "боевой режим" ? weaker.filter((b) => !("dryRun" in b)) : weaker;
      for (const body of bodies) expect((await patch(marketingToken, body)).status, JSON.stringify(body)).toBe(403);
      for (const body of [{ stopLossSpendUsd: 2 }, { maxActive: 5 }, { maxAgeDays: 5 }, { dailyCapUsd: 5 }]) {
        expect((await patch(marketingToken, body)).status, JSON.stringify(body)).toBe(200);
      }
      expect((await patch(directorToken, { stopLossSpendUsd: 0 })).status).toBe(200);
      // Стоп-лосс был выключен: включить его — усилить.
      expect((await patch(marketingToken, { stopLossSpendUsd: 6 })).status).toBe(200);
    }
  );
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
