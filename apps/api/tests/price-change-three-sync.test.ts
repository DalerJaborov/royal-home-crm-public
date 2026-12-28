import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { dushanbeDayKey } from "@royal-home/shared";
import { waitFor } from "./helpers/waitFor.js";

/**
 * ОПИСАНИЕ, ОБЛОЖКА, ОЗВУЧКА — ПРИ ЛЮБОЙ СМЕНЕ ЦЕНЫ (28.12.2026, правило владельца: «когда цену меняешь, чтобы и в
 * описании менялось, и в обложке, и в озвучке. Все 3 момента должны быть всегда соблюдены»).
 *
 * Каждый вход смены цены (правка карточки, заявка «Цена изменилась» — её же зовёт Шабнам и откат Шабнам, правка цены с
 * сайта, «Принять правку сайта») проходит одну дверь: подпись переписана, версия выросла, а после фиксации поставлены
 * обложка с новой ценой и итоговая проверка трёх пунктов (lib/priceChangeFollowUp.ts). Цена на картинке ролика — по
 * кадрам самого ролика, а не по заданию монтажёру (№184: «Цена:» в задании, а на картинке цены нет).
 *
 * Ревью #678: перемонтаж без исходников досылается и передаётся новому монтажёру с причиной; цена с сайта в пределах
 * курса — не смена цены; доллары сверяются долларами; «не проверено» не проходит молча; автоперемонтаж — от системы,
 * с пределом в сутки и без повтора за сутки; одно сообщение на смену цены, на языке человека.
 */
const pushes: Array<{ ids: string[]; title: string; body: string }> = [];
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: vi.fn(async (ids: string[], p: { title: string; body: string }) => { pushes.push({ ids, title: p.title, body: p.body }); }),
}));
const toMontajer: Array<{ chatId: string; text: string }> = [];
vi.mock("../src/lib/montageObservers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/montageObservers.js")>()),
  sendToMontajer: vi.fn(async (chatId: string, text: string) => { toMontajer.push({ chatId, text }); }),
}));

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { buildPriceDisplay } = await import("../src/lib/reelsCaptionTemplate.js");
const { loadMoneyContext } = await import("../src/lib/money.js");
const { checkedFrameVerdict, clipHasPriceInFrame, framePrice, frameUnverified } = await import("../src/lib/clipPriceInFrame.js");
const { checkClipFramePrice, checkClipFramePriceDetailed, parseFramePriceAnswer } = await import("../src/lib/clipFramePrice.js");
const { picturePriceOf } = await import("../src/lib/narrationClipRoute.js");
const { frameCheckAndAutoRemake, priceSyncReport, priceSourceOf, schedulePriceChangeFollowUp, PRICE_CHANGE_CHECK_JOB_TYPE, PRICE_CHANGE_COVER_JOB_TYPE } =
  await import("../src/lib/priceChangeFollowUp.js");
const { approvePropertyChangeRequest } = await import("../src/routes/properties/changeRequestExecutor.js");
const { priceChangeCheckJob, clipFramePriceJob } = await import("../src/jobs/priceChangeFollowUp.js");
const { buildMontajerDelivery, dispatchToEditor } = await import("../src/lib/videoHandoff.js");
const { previousMontajerOf } = await import("../src/lib/montajerHandover.js");
const { sitePriceUnchanged } = await import("../src/lib/siteEditFields.js");

const runId = `${Date.now()}`.slice(-8);
const API_KEY = `price-sync-${runId}`;
let districtId = "";
let directorId = "";
let directorToken = "";
let montajerId = "";
const montajerChat = `77${runId}`;
const propertyIds: string[] = [];
const agentIds: string[] = [];
const alertTags: string[] = [];

// Общие Настройки: закрепляем на время файла и возвращаем ровно как было (параллельные прогоны, ревью #678).
const PINNED = ["videoHandoffEnabled", "videoMontajerAgentId", "priceChangeAutoRemakeEnabled", "priceChangeAutoRemakeDailyLimit",
  "priceChangeCheckEnabled", "priceChangeCoverRefreshEnabled", "coverGenerationEnabled", "montajerQueueControlEnabled"] as const;
let savedSettings: Record<string, unknown> | null = null;
const setSettings = (data: Record<string, unknown>) => prisma.settings.update({ where: { id: "singleton" }, data });

async function makeProperty(extra: Record<string, unknown> = {}) {
  const money = await loadMoneyContext();
  const siteListingId = 930_000_000 + Math.floor(Math.random() * 9_000_000);
  const price = (extra.price as number | undefined) ?? 500_000;
  const currency = (extra.currency as string | undefined) ?? "TJS";
  const p = await prisma.property.create({
    data: {
      title: `Цена-три-${runId}-${propertyIds.length}`,
      type: "APARTMENT", rooms: 3, areaSqm: 90, floor: 5, totalFloors: 12,
      price: 500_000, currency: "TJS", districtId, address: `Улица ${siteListingId}`, condition: "GOOD", status: "AVAILABLE",
      publishedOnSite: true, siteListingId, createdById: directorId,
      reelsCaption: `Квартира 3 комнаты. Цена: ${buildPriceDisplay(price, currency, money)}`,
      publishedChannels: ["FACEBOOK", "TIKTOK"],
      socialCoverSquareUrl: "/uploads/cover-sq.jpg", socialCoverStoryUrl: "/uploads/cover-st.jpg",
      socialCoverInputHash: "abc", socialCoverPriceTjs: 500_000, socialCoverPriceSource: `${price} ${currency}`,
      ...extra,
    },
  });
  propertyIds.push(p.id);
  return p;
}

const jobsOf = (propertyId: string, type: string) => prisma.backgroundJob.findMany({ where: { type, dedupeKey: `${type}:${propertyId}` } });
const followUpQueued = (propertyId: string) =>
  waitFor(async () => (await jobsOf(propertyId, PRICE_CHANGE_CHECK_JOB_TYPE)).length > 0 && (await jobsOf(propertyId, PRICE_CHANGE_COVER_JOB_TYPE)).length > 0, { timeoutMs: 8000 });
const clipFile = (name: string) => `/uploads/handoff/${name}-${runId}.mp4`;
/** Ролик с проверенной старой ценой на картинке: CRM уже знает, что там 1 367 000 сомони. */
const oldPictureProperty = (name: string, extra: Record<string, unknown> = {}) => {
  const path = clipFile(name);
  return makeProperty({ price: 1_290_000, videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: path, videoHandoffReceivedAt: new Date(),
    clipFramePriceFor: path, clipFramePriceStatus: "PRICE", clipFramePriceAmount: 1_367_000, clipFramePriceCurrency: "TJS", ...extra });
};

beforeAll(async () => {
  process.env.WEBSITE_LEAD_API_KEY = API_KEY;
  districtId = (await prisma.district.create({ data: { name: `Цена-три-${runId}` } })).id;
  const director = await prisma.agent.create({ data: { fullName: `Директор цены ${runId}`, phone: `+99291${runId.slice(-7)}`, role: "DIRECTOR", passwordHash: "x" } });
  directorId = director.id;
  agentIds.push(director.id);
  directorToken = signAccessToken({ sub: director.id, role: "DIRECTOR" });
  const montajer = await prisma.agent.create({ data: { fullName: `Монтажёр цены ${runId}`, phone: `+99292${runId.slice(-7)}`, role: "AGENT", passwordHash: "x", telegramChatId: montajerChat } });
  montajerId = montajer.id;
  agentIds.push(montajer.id);
  const select = Object.fromEntries(PINNED.map((k) => [k, true]));
  savedSettings = (await prisma.settings.findUnique({ where: { id: "singleton" }, select })) as Record<string, unknown> | null;
  if (!savedSettings) await prisma.settings.create({ data: { id: "singleton" } });
  await setSettings({ videoHandoffEnabled: true, videoMontajerAgentId: montajer.id, priceChangeAutoRemakeEnabled: true, priceChangeAutoRemakeDailyLimit: 100,
    priceChangeCheckEnabled: true, priceChangeCoverRefreshEnabled: true, coverGenerationEnabled: true, montajerQueueControlEnabled: true });
});

afterAll(async () => {
  delete process.env.WEBSITE_LEAD_API_KEY;
  if (savedSettings) await setSettings(savedSettings);
  await prisma.backgroundJob.deleteMany({ where: { OR: propertyIds.map((id) => ({ dedupeKey: { endsWith: id } })) } });
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { in: alertTags } } });
  await prisma.siteEditNotification.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.propertyChangeRequest.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.priceChange.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.videoRemakeRequest.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } }).catch(() => undefined);
  await prisma.district.deleteMany({ where: { id: districtId } }).catch(() => undefined);
  await prisma.telegramChatLanguage.deleteMany({ where: { chatId: { startsWith: `77${runId}` } } });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } }).catch(() => undefined);
});

describe("цена на картинке ролика — по кадрам, а не по заданию монтажёру", () => {
  const legacy = { videoHandoffLastFactsText: "Комнат: 4\nЦена: 1 367 000 с.", videoHandoffFinalPath: "/uploads/handoff/clip-184.mp4", price: 1_290_000, currency: "TJS" };

  it("№184: «Цена:» в задании, кадры не смотрели — «неизвестно», ролик не блокирует, но это видно", () => {
    expect(framePrice(legacy)).toBe("unknown");
    expect(picturePriceOf(legacy, null)).toEqual({ status: "UNKNOWN" });
    expect(frameUnverified(legacy)).toBe(true);
    expect(frameUnverified({ ...legacy, videoHandoffLastFactsText: null })).toBe(true); // фактов нет вовсе — тоже не проверено
    expect(frameUnverified({ ...legacy, videoHandoffLastFactsText: "Комнат: 4" })).toBe(false);
    expect(clipHasPriceInFrame(legacy)).toBe(true);
  });

  it("проверенный ответ для ЭТОГО ролика решает; для другого ролика не годится", () => {
    const none = { ...legacy, clipFramePriceFor: legacy.videoHandoffFinalPath, clipFramePriceStatus: "NONE" };
    expect(picturePriceOf(none, null)).toEqual({ status: "NONE" });
    expect(clipHasPriceInFrame(none)).toBe(false);
    const old = { ...legacy, clipFramePriceFor: legacy.videoHandoffFinalPath, clipFramePriceStatus: "PRICE", clipFramePriceAmount: 1_367_000, clipFramePriceCurrency: "TJS" };
    expect(picturePriceOf(old, null)).toEqual({ status: "OLD", amount: 1_367_000, currency: "TJS" });
    expect(checkedFrameVerdict({ ...old, videoHandoffFinalPath: "/uploads/handoff/new.mp4" })).toBeNull();
  });

  it("доллары: на картинке те же доллары — совпадает при любом курсе; сомони по старому курсу — в допуске", () => {
    const usd = { videoHandoffLastFactsText: null, videoHandoffFinalPath: "/uploads/handoff/usd.mp4", clipFramePriceFor: "/uploads/handoff/usd.mp4",
      clipFramePriceStatus: "PRICE", clipFramePriceAmount: 95_000, clipFramePriceCurrency: "USD", price: 95_000, currency: "USD" };
    expect(picturePriceOf(usd, 10.9).status).toBe("SAME");
    expect(picturePriceOf(usd, 11.4).status).toBe("SAME");
    expect(picturePriceOf({ ...usd, price: 90_000 }, 10.9)).toEqual({ status: "OLD", amount: 95_000, currency: "USD" });
    // На картинке сомони, посчитанные в день монтажа по 10,90; сегодня курс 11,05 (+1,4 %) — та же цена.
    const tjsOnPicture = { ...usd, clipFramePriceAmount: 1_035_500, clipFramePriceCurrency: "TJS" };
    expect(picturePriceOf(tjsOnPicture, 11.05).status).toBe("SAME");
    expect(picturePriceOf(tjsOnPicture, null).status).toBe("UNKNOWN"); // курса нет — не гадаем
  });

  it("ответ модели разбирается строго; валюта сохраняется", () => {
    expect(parseFramePriceAnswer({ price_shown: false })).toEqual({ status: "NONE" });
    expect(parseFramePriceAnswer([{ price_shown: true, amount: "1 367 000", currency: "TJS" }])).toEqual({ status: "PRICE", amount: 1_367_000, currency: "TJS" });
    expect(parseFramePriceAnswer({ price_shown: true, amount: "95 000", currency: "USD" })).toEqual({ status: "PRICE", amount: 95_000, currency: "USD" });
    expect(parseFramePriceAnswer({ maybe: true })).toBeNull();
  });

  it("кадры смотрятся один раз на ролик; новый ролик — новая проверка", async () => {
    const p = await makeProperty({ videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: clipFile("frames") });
    const ask = vi.fn(async () => ({ price_shown: false }));
    const frames = vi.fn(async () => [{ mediaType: "image/jpeg", data: "AAAA" }]);
    expect(await checkClipFramePrice(p.id, { ask, frames })).toEqual({ status: "NONE" });
    expect(await checkClipFramePrice(p.id, { ask, frames })).toEqual({ status: "NONE" });
    expect(ask).toHaveBeenCalledTimes(1);
    await prisma.property.update({ where: { id: p.id }, data: { videoHandoffFinalPath: clipFile("frames-2") } });
    await checkClipFramePrice(p.id, { ask: async () => ({ price_shown: true, amount: "$4 500", currency: "USD" }), frames });
    const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.clipFramePriceStatus).toBe("PRICE");
    expect([after.clipFramePriceAmount, after.clipFramePriceCurrency]).toEqual([4_500, "USD"]);
  });

  it("модель не ответила — «неизвестно», повторить позже; ничего не записано", async () => {
    const p = await makeProperty({ videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: clipFile("silent") });
    const deps = { ask: async () => null, frames: async () => [{ mediaType: "image/jpeg", data: "AAAA" }] };
    expect(await checkClipFramePriceDetailed(p.id, deps)).toEqual({ verdict: null, unknown: "AI", retry: true });
    expect((await frameCheckAndAutoRemake(p.id, deps)).retry).toBe(true);
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).clipFramePriceStatus).toBeNull();
  });

  it("задание проверки кадров само по себе людям не пишет и при «неизвестно» просится на повтор", async () => {
    const p = await makeProperty({ videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: clipFile("no-file") }); // файла нет — кадров нет
    pushes.length = 0;
    await expect(clipFramePriceJob.run({ propertyId: p.id }, { attempt: 1 } as never)).rejects.toThrow();
    await clipFramePriceJob.run({ propertyId: p.id }, { attempt: 4 } as never); // последняя попытка — без броска
    expect(pushes).toHaveLength(0);
  });
});

describe("каждый вход смены цены проходит дверь", () => {
  const assertDoor = async (id: string, newPrice: number, versionBefore: number) => {
    const money = await loadMoneyContext();
    const after = await prisma.property.findUniqueOrThrow({ where: { id } });
    expect(Number(after.price)).toBe(newPrice);
    expect(after.version).toBeGreaterThan(versionBefore);
    expect(after.reelsCaption).toContain(buildPriceDisplay(newPrice, "TJS", money));
    await followUpQueued(id);
  };
  const siteUpsert = (p: { siteListingId: number | null; title: string; address: string | null }, price: number) =>
    request(app).post("/api/v1/webhooks/site-listing-upserted").set("X-Api-Key", API_KEY)
      .send({ siteListingId: p.siteListingId, action: "upserted", title: p.title, location: p.address, price, area: 90 });

  it("правка цены с сайта: подпись, версия, обложка и проверка; история цен — «сайт»; назад на сайт не шлём", async () => {
    const p = await makeProperty();
    expect((await siteUpsert(p, 450_000)).status).toBe(200);
    await assertDoor(p.id, 450_000, p.version);
    expect(await prisma.backgroundJob.count({ where: { type: "site-resync", payload: { path: ["propertyId"], equals: p.id } } })).toBe(0);
    const history = await prisma.priceChange.findFirst({ where: { propertyId: p.id } });
    expect([history?.changedById, history?.source]).toEqual([null, "SITE"]);
  });

  it("сайт прислал ту же цену долларового объекта в сомони по сегодняшнему курсу (±3 сомони) — это не смена цены", async () => {
    const money = await loadMoneyContext();
    const p = await makeProperty({ price: 95_000, currency: "USD" });
    expect(sitePriceUnchanged(p, Math.round(95_000 * money.usdToTjs) + 3, money)).toBe(true);
    expect(sitePriceUnchanged(p, Math.round(95_000 * money.usdToTjs * 1.02), money)).toBe(false);
    expect((await siteUpsert(p, Math.round(95_000 * money.usdToTjs) + 3)).status).toBe(200);
    const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(Number(after.price)).toBe(95_000);
    expect(await prisma.priceChange.count({ where: { propertyId: p.id } })).toBe(0);
    expect(await jobsOf(p.id, PRICE_CHANGE_CHECK_JOB_TYPE)).toHaveLength(0);
  });

  it("проданный объект: цена с сайта не пишется, посты и обложка не трогаются", async () => {
    const p = await makeProperty({ status: "SOLD" });
    expect((await siteUpsert(p, 410_000)).status).toBe(200);
    expect(Number((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).price)).toBe(500_000);
    expect(await jobsOf(p.id, PRICE_CHANGE_COVER_JOB_TYPE)).toHaveLength(0);
  });

  it("«Принять правку сайта» с новой ценой: дверь и история цен от того, кто принял; та же цена — ничего", async () => {
    const p = await makeProperty();
    const n = await prisma.siteEditNotification.create({ data: { propertyId: p.id, action: "UPDATED", changes: { price: 430_000 } } });
    const res = await request(app).post(`/api/v1/site-notifications/${n.id}/resolve`).set("Authorization", `Bearer ${directorToken}`).send({ resolution: "ACCEPTED" });
    expect(res.status).toBe(200);
    await assertDoor(p.id, 430_000, p.version);
    const history = await prisma.priceChange.findFirst({ where: { propertyId: p.id } });
    expect([history?.changedById, history?.source]).toEqual([directorId, "SITE"]);

    const same = await makeProperty();
    const m = await prisma.siteEditNotification.create({ data: { propertyId: same.id, action: "UPDATED", changes: { price: 500_000.4 } } });
    expect((await request(app).post(`/api/v1/site-notifications/${m.id}/resolve`).set("Authorization", `Bearer ${directorToken}`).send({ resolution: "ACCEPTED" })).status).toBe(200);
    expect(await prisma.priceChange.count({ where: { propertyId: same.id } })).toBe(0);
  });

  it("правка карточки: дверь", async () => {
    const p = await makeProperty();
    const res = await request(app).patch(`/api/v1/properties/${p.id}`).set("Authorization", `Bearer ${directorToken}`).send({ price: 470_000 });
    expect(res.status).toBe(200);
    await assertDoor(p.id, 470_000, p.version);
  });

  it("заявка «Цена изменилась» (её же зовут Шабнам и откат Шабнам): дверь", async () => {
    const p = await makeProperty();
    const req = await prisma.propertyChangeRequest.create({ data: { propertyId: p.id, authorId: directorId, kind: "PRICE_CHANGE", payload: { newPrice: 440_000 } } });
    const out = await approvePropertyChangeRequest({ requestId: req.id, actorId: directorId, note: null });
    expect(out.ok).toBe(true);
    await assertDoor(p.id, 440_000, p.version);
  });

  it("вторая смена цены за 30 секунд: обложка снова «в очереди», а не ложное «выключено»", async () => {
    const p = await makeProperty();
    expect((await schedulePriceChangeFollowUp(p.id)).cover).toBe("QUEUED");
    expect((await schedulePriceChangeFollowUp(p.id)).cover).toBe("QUEUED");
    expect(await jobsOf(p.id, PRICE_CHANGE_COVER_JOB_TYPE)).toHaveLength(1);
  });

  it("обложку, поставленную руками, CRM не перерисовывает, а говорит об этом", async () => {
    const p = await makeProperty({ socialCoverInputHash: "manual:xyz", socialCoverPriceTjs: null, socialCoverPriceSource: null });
    await request(app).patch(`/api/v1/properties/${p.id}`).set("Authorization", `Bearer ${directorToken}`).send({ price: 460_000 });
    await waitFor(async () => (await jobsOf(p.id, PRICE_CHANGE_CHECK_JOB_TYPE)).length > 0, { timeoutMs: 8000 });
    expect(await jobsOf(p.id, PRICE_CHANGE_COVER_JOB_TYPE)).toHaveLength(0);
    const report = await priceSyncReport(p.id, { afterChange: true });
    expect(report.issues.map((i) => i.code)).toContain("COVER_MANUAL");
  });
});

describe("что не сделалось само — не молча, и одним сообщением", () => {
  it("обложка со старой ценой и TikTok: строки с кнопкой и одно уведомление", async () => {
    const p = await makeProperty({ price: 420_000, socialCoverPriceSource: "500000 TJS" });
    const report = await priceSyncReport(p.id, { afterChange: true });
    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain("COVER_STALE");
    expect(codes).toContain("CAPTION_MANUAL");
    expect(report.issues.find((i) => i.code === "COVER_STALE")?.action).toBe("REDRAW_COVER");
    pushes.length = 0;
    await priceChangeCheckJob.run({ propertyId: p.id, actorId: directorId }, { attempt: 1 } as never);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.ids).toContain(directorId);
    expect(pushes[0]!.body).toContain("Перерисовать обложку");
    expect(pushes[0]!.body).toContain("TikTok");
    expect(pushes[0]!.body).not.toContain("—");
  });

  it("долларовый объект: курс сдвинулся — подпись и обложка не «устарели»", async () => {
    const p = await makeProperty({ price: 95_000, currency: "USD", publishedChannels: ["FACEBOOK"], socialCoverPriceTjs: 1_035_500 });
    const codes = (await priceSyncReport(p.id, { afterChange: true })).issues.map((i) => i.code);
    expect(codes).not.toContain("CAPTION_STALE");
    expect(codes).not.toContain("COVER_STALE");
    expect(priceSourceOf(p)).toBe("95000 USD");
    await prisma.property.update({ where: { id: p.id }, data: { price: 90_000 } }); // а настоящая смена цены видна
    expect((await priceSyncReport(p.id)).issues.map((i) => i.code)).toContain("COVER_STALE");
  });

  it("итог — на языке человека: кто пишет по-таджикски, получает по-таджикски", async () => {
    const chat = `77${runId}1`;
    await prisma.telegramChatLanguage.upsert({ where: { chatId: chat }, create: { chatId: chat, lang: "tg" }, update: { lang: "tg" } });
    const agent = await prisma.agent.create({ data: { fullName: `Агент тадж ${runId}`, phone: `+99293${runId.slice(-7)}`, role: "AGENT", passwordHash: "x", telegramChatId: chat } });
    agentIds.push(agent.id);
    const p = await makeProperty({ price: 420_000, socialCoverPriceSource: "500000 TJS", assignedAgentId: agent.id });
    pushes.length = 0;
    await priceChangeCheckJob.run({ propertyId: p.id, actorId: directorId }, { attempt: 1 } as never);
    expect(pushes).toHaveLength(2);
    expect(pushes.find((x) => x.ids.includes(agent.id))?.body).toContain("муқова");
    expect(pushes.find((x) => x.ids.includes(directorId))?.body).toContain("обложке");
  });

  it("всё совпадает — тишина", async () => {
    const p = await makeProperty({ publishedChannels: ["FACEBOOK"] });
    pushes.length = 0;
    await priceChangeCheckJob.run({ propertyId: p.id }, { attempt: 1 } as never);
    expect(pushes).toHaveLength(0);
  });

  it("картинку проверить не удалось после смены цены — «картинка не проверена» с кнопкой, а не тишина", async () => {
    const p = await makeProperty({ videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: clipFile("unchecked"), videoHandoffReceivedAt: new Date(Date.now() - 3_600_000),
      videoHandoffLastFactsText: "Цена: 500 000 с.", publishedChannels: ["FACEBOOK"] });
    expect((await priceSyncReport(p.id)).issues.map((i) => i.code)).not.toContain("PICTURE_UNCHECKED"); // цену не меняли — не шумим
    await prisma.priceChange.create({ data: { propertyId: p.id, oldPrice: 520_000, oldCurrency: "TJS", newPrice: 500_000, newCurrency: "TJS", changedById: directorId } });
    const issue = (await priceSyncReport(p.id)).issues.find((i) => i.code === "PICTURE_UNCHECKED");
    expect(issue?.action).toBe("REMAKE");
  });
});

describe("старая цена на картинке: перемонтаж от системы, с пределом", () => {
  it("ролик сам уходит монтажёру от имени системы; посты не снимаются; людям — одно сообщение итогом", async () => {
    const p = await oldPictureProperty("old-price");
    expect((await priceSyncReport(p.id)).issues.find((i) => i.code === "PICTURE_OLD_PRICE")?.action).toBe("REMAKE");
    pushes.length = 0;
    await clipFramePriceJob.run({ propertyId: p.id, actorId: directorId }, { attempt: 1 } as never);
    expect(pushes).toHaveLength(0); // отдельного сообщения больше нет
    const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(["QUEUED", "SENT_TO_EDITOR"]).toContain(after.videoHandoffStatus);
    expect(after.publishedChannels).toEqual(["FACEBOOK", "TIKTOK"]);
    const remake = await prisma.videoRemakeRequest.findFirst({ where: { propertyId: p.id }, orderBy: { createdAt: "desc" } });
    expect([remake?.reason, remake?.requestedById]).toEqual(["PRICE_IN_PICTURE", null]);
    expect(remake?.comment).toContain("1 290 000");
    expect(remake?.comment).toContain("прошлой передачи"); // исходников на сервере нет
    await waitFor(async () => (await prisma.auditLog.count({ where: { entityId: p.id, action: "PROPERTY_SENT_BACK_TO_MONTAJER", agentId: null } })) > 0, { timeoutMs: 5000 });
    const report = await priceSyncReport(p.id, { afterChange: true });
    const sent = report.issues.find((i) => i.code === "PICTURE_REMAKE_SENT");
    expect(sent?.text).toContain("монтажёру");
    expect(sent?.text).toContain("Вышедшие посты пока остаются");
    expect(sent?.tg).toContain("монтажёр");
    await priceChangeCheckJob.run({ propertyId: p.id, actorId: directorId }, { attempt: 4 } as never);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.body).toContain("монтажёру");
  });

  it("исходники на сервере есть — задание не отсылает «в прошлую передачу»", async () => {
    const { priceInPictureComment } = await import("../src/lib/priceInPictureRemake.js");
    const p = await oldPictureProperty("with-sources");
    await prisma.propertyVideo.create({ data: { propertyId: p.id, storageKey: `raw-${runId}.mp4`, filename: "raw.mp4", sizeBytes: 1000, uploadedById: directorId } });
    try {
      expect(await priceInPictureComment(p.id)).not.toContain("прошлой передачи");
    } finally {
      await prisma.propertyVideo.deleteMany({ where: { propertyId: p.id } });
    }
  });

  it("дверь системы: вышедшие посты не снимает (снятие — решение человека)", async () => {
    const { sendPropertyBackAsSystem } = await import("../src/lib/propertySendBack.js");
    const p = await oldPictureProperty("no-removal");
    const out = await sendPropertyBackAsSystem({ propertyId: p.id, reason: "PRICE_IN_PICTURE", comment: "тест", cause: "тест" });
    expect(out.ok).toBe(true);
    expect(out.ok && "social" in out.result).toBe(false);
  });

  it("тот же ролик по той же причине второй раз за сутки сам не уходит", async () => {
    const p = await oldPictureProperty("recent");
    await prisma.videoRemakeRequest.create({ data: { propertyId: p.id, reason: "PRICE_IN_PICTURE", requestedById: null } });
    const out = await frameCheckAndAutoRemake(p.id);
    expect(out.remake).toBe("RECENT");
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).videoHandoffStatus).toBe("RECEIVED");
  });

  it("предел в сутки исчерпан — не отправляет, руководству одно сообщение на день", async () => {
    const tag = `price-auto-remake-limit:${dushanbeDayKey(new Date())}`;
    alertTags.push(tag);
    await prisma.pendingDirectorAlert.deleteMany({ where: { tag } });
    await setSettings({ priceChangeAutoRemakeDailyLimit: 0 });
    try {
      const a = await oldPictureProperty("limit-a");
      const b = await oldPictureProperty("limit-b");
      expect((await frameCheckAndAutoRemake(a.id)).remake).toBe("LIMIT");
      expect((await frameCheckAndAutoRemake(b.id)).remake).toBe("LIMIT");
      expect(await prisma.pendingDirectorAlert.count({ where: { tag } })).toBe(1);
      expect((await prisma.property.findUniqueOrThrow({ where: { id: a.id } })).videoHandoffStatus).toBe("RECEIVED");
    } finally {
      await setSettings({ priceChangeAutoRemakeDailyLimit: 100 });
    }
  });

  it("рубильник выключен — ролик не уходит, в карточке кнопка", async () => {
    await setSettings({ priceChangeAutoRemakeEnabled: false });
    try {
      const p = await oldPictureProperty("off");
      expect((await frameCheckAndAutoRemake(p.id)).remake).toBe("OFF");
      expect((await priceSyncReport(p.id)).issues.find((i) => i.code === "PICTURE_OLD_PRICE")?.action).toBe("REMAKE");
    } finally {
      await setSettings({ priceChangeAutoRemakeEnabled: true });
    }
  });
});

describe("перемонтаж без исходников: досылка и смена монтажёра не теряют причину", () => {
  const noSourcesHolder = (name: string, extra: Record<string, unknown> = {}) => makeProperty({
    videoHandoffStatus: "SENT_TO_EDITOR", videoHandoffSentAt: new Date(), videoHandoffRemakeReason: null,
    videoHandoffRoundRemakeReason: "PRICE_IN_PICTURE", videoHandoffRoundRemakeComment: `Цена на картинке старая ${name}`, ...extra });

  it("посылка после захвата отправки собирается с причиной захода, а не «нет сырого видео»", async () => {
    const p = await noSourcesHolder("parcel");
    const delivery = await buildMontajerDelivery(p.id);
    expect(delivery?.videos).toHaveLength(0);
    expect(delivery?.remake?.reason).toBe("PRICE_IN_PICTURE");
  });

  it("повторная досылка и «Прислать заново»: задание уходит снова, тем же текстом", async () => {
    const p = await noSourcesHolder("redeliver");
    toMontajer.length = 0;
    expect(await dispatchToEditor(p.id, montajerId)).toBe(true);
    expect(await dispatchToEditor(p.id, montajerId)).toBe(true);
    const mine = toMontajer.filter((m) => m.chatId === montajerChat);
    expect(mine).toHaveLength(2);
    expect(mine[1]!.text).toBe(mine[0]!.text);
    const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.videoHandoffDeliveredAt).not.toBeNull();
    expect([after.videoHandoffDispatchAttempts, after.videoHandoffTextTaskToId]).toEqual([0, montajerId]);
  });

  it("смена монтажёра: задание без файлов передаётся новому", async () => {
    const p = await noSourcesHolder("handover", { videoHandoffDeliveredAt: new Date(), videoHandoffTextTaskToId: montajerId });
    expect(await previousMontajerOf(p, "someone-new")).toBe(montajerId);
    expect(await previousMontajerOf(p, montajerId)).toBeNull();
  });
});
