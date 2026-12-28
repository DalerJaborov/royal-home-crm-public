import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { waitFor } from "./helpers/waitFor.js";

/**
 * ОПИСАНИЕ, ОБЛОЖКА, ОЗВУЧКА — ПРИ ЛЮБОЙ СМЕНЕ ЦЕНЫ (28.12.2026, правило владельца: «когда цену меняешь, чтобы и в
 * описании менялось, и в обложке, и в озвучке. Все 3 момента должны быть всегда соблюдены»).
 *
 * Каждый вход смены цены (правка карточки, заявка «Цена изменилась» — её же зовёт Шабнам и откат Шабнам, правка цены с
 * сайта, «Принять правку сайта») проходит одну дверь: подпись переписана, версия выросла, а после фиксации поставлены
 * обложка с новой ценой и итоговая проверка трёх пунктов (lib/priceChangeFollowUp.ts). Цена на картинке ролика — по
 * кадрам самого ролика, а не по заданию монтажёру (№184: «Цена:» в задании, а на картинке цены нет).
 */
const pushes: Array<{ ids: string[]; title: string; body: string }> = [];
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: vi.fn(async (ids: string[], p: { title: string; body: string }) => { pushes.push({ ids, title: p.title, body: p.body }); }),
}));

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { buildPriceDisplay } = await import("../src/lib/reelsCaptionTemplate.js");
const { loadMoneyContext } = await import("../src/lib/money.js");
const { checkedFrameVerdict, clipHasPriceInFrame, framePriceTjs } = await import("../src/lib/clipPriceInFrame.js");
const { checkClipFramePrice, parseFramePriceAnswer } = await import("../src/lib/clipFramePrice.js");
const { picturePriceOf } = await import("../src/lib/narrationClipRoute.js");
const { priceSyncReport, PRICE_CHANGE_CHECK_JOB_TYPE, PRICE_CHANGE_COVER_JOB_TYPE } = await import("../src/lib/priceChangeFollowUp.js");
const { approvePropertyChangeRequest } = await import("../src/routes/properties/changeRequestExecutor.js");
const { priceChangeCheckJob, clipFramePriceJob } = await import("../src/jobs/priceChangeFollowUp.js");

const runId = `${Date.now()}`.slice(-8);
const API_KEY = `price-sync-${runId}`;
let districtId = "";
let directorId = "";
let directorToken = "";
const propertyIds: string[] = [];
const agentIds: string[] = [];

async function makeProperty(extra: Record<string, unknown> = {}) {
  const money = await loadMoneyContext();
  const siteListingId = 930_000_000 + Math.floor(Math.random() * 9_000_000);
  const p = await prisma.property.create({
    data: {
      title: `Цена-три-${runId}-${propertyIds.length}`,
      type: "APARTMENT", rooms: 3, areaSqm: 90, floor: 5, totalFloors: 12,
      price: 500_000, currency: "TJS", districtId, address: `Улица ${siteListingId}`, condition: "GOOD", status: "AVAILABLE",
      publishedOnSite: true, siteListingId, createdById: directorId,
      reelsCaption: `Квартира 3 комнаты. Цена: ${buildPriceDisplay(500_000, "TJS", money)}`,
      publishedChannels: ["FACEBOOK", "TIKTOK"],
      socialCoverSquareUrl: "/uploads/cover-sq.jpg", socialCoverStoryUrl: "/uploads/cover-st.jpg",
      socialCoverInputHash: "abc", socialCoverPriceTjs: 500_000,
      ...extra,
    },
  });
  propertyIds.push(p.id);
  return p;
}

const jobsOf = (propertyId: string, type: string) => prisma.backgroundJob.findMany({ where: { type, dedupeKey: `${type}:${propertyId}` } });
const followUpQueued = (propertyId: string) =>
  waitFor(async () => (await jobsOf(propertyId, PRICE_CHANGE_CHECK_JOB_TYPE)).length > 0 && (await jobsOf(propertyId, PRICE_CHANGE_COVER_JOB_TYPE)).length > 0, { timeoutMs: 8000 });

beforeAll(async () => {
  process.env.WEBSITE_LEAD_API_KEY = API_KEY;
  districtId = (await prisma.district.create({ data: { name: `Цена-три-${runId}` } })).id;
  const director = await prisma.agent.create({ data: { fullName: `Директор цены ${runId}`, phone: `+99291${runId.slice(-7)}`, role: "DIRECTOR", passwordHash: "x" } });
  directorId = director.id;
  agentIds.push(director.id);
  directorToken = signAccessToken({ sub: director.id, role: "DIRECTOR" });
});

afterAll(async () => {
  delete process.env.WEBSITE_LEAD_API_KEY;
  await prisma.backgroundJob.deleteMany({ where: { OR: propertyIds.map((id) => ({ dedupeKey: { endsWith: id } })) } });
  await prisma.siteEditNotification.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.propertyChangeRequest.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.priceChange.deleteMany({ where: { propertyId: { in: propertyIds } } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.district.deleteMany({ where: { id: districtId } });
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } }).catch(() => undefined);
});

describe("цена на картинке ролика — по кадрам, а не по заданию монтажёру", () => {
  const legacy = { videoHandoffLastFactsText: "Комнат: 4\nЦена: 1 367 000 с.", videoHandoffFinalPath: "/uploads/handoff/clip-184.mp4", price: 1_290_000, currency: "TJS" };

  it("№184: «Цена:» в задании, кадры не смотрели — цена на картинке «неизвестна» и ролик не блокирует", () => {
    expect(framePriceTjs(legacy)).toBe("unknown");
    expect(picturePriceOf(legacy, null)).toEqual({ status: "UNKNOWN" });
    // Для истории «цена снижена» осторожный ответ остаётся: без проверки считаем, что цена может быть в кадре.
    expect(clipHasPriceInFrame(legacy)).toBe(true);
  });

  it("проверенный ответ для ЭТОГО ролика решает; для другого ролика не годится", () => {
    const none = { ...legacy, clipFramePriceFor: legacy.videoHandoffFinalPath, clipFramePriceStatus: "NONE" };
    expect(picturePriceOf(none, null)).toEqual({ status: "NONE" });
    expect(clipHasPriceInFrame(none)).toBe(false);
    const old = { ...legacy, clipFramePriceFor: legacy.videoHandoffFinalPath, clipFramePriceStatus: "PRICE", clipFramePriceTjs: 1_367_000 };
    expect(picturePriceOf(old, null)).toEqual({ status: "OLD", amount: 1_367_000 });
    expect(checkedFrameVerdict({ ...old, videoHandoffFinalPath: "/uploads/handoff/new.mp4" })).toBeNull();
  });

  it("ответ модели разбирается строго; доллары суммой в сомони не считаются", () => {
    expect(parseFramePriceAnswer({ price_shown: false })).toEqual({ status: "NONE" });
    expect(parseFramePriceAnswer([{ price_shown: true, amount: "1 367 000", currency: "TJS" }])).toEqual({ status: "PRICE", amount: 1_367_000 });
    expect(parseFramePriceAnswer({ price_shown: true, amount: "95 000", currency: "USD" })).toEqual({ status: "PRICE", amount: null });
    expect(parseFramePriceAnswer({ maybe: true })).toBeNull();
  });

  it("кадры смотрятся один раз на ролик; новый ролик — новая проверка", async () => {
    const p = await makeProperty({ videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: `/uploads/handoff/frames-${runId}.mp4` });
    const ask = vi.fn(async () => ({ price_shown: false }));
    const frames = vi.fn(async () => [{ mediaType: "image/jpeg", data: "AAAA" }]);
    expect(await checkClipFramePrice(p.id, { ask, frames })).toEqual({ status: "NONE" });
    expect(await checkClipFramePrice(p.id, { ask, frames })).toEqual({ status: "NONE" });
    expect(ask).toHaveBeenCalledTimes(1);
    await prisma.property.update({ where: { id: p.id }, data: { videoHandoffFinalPath: `/uploads/handoff/frames-${runId}-2.mp4` } });
    await checkClipFramePrice(p.id, { ask: async () => ({ price_shown: true, amount: "450000", currency: "TJS" }), frames });
    const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.clipFramePriceStatus).toBe("PRICE");
    expect(after.clipFramePriceTjs).toBe(450_000);
  });

  it("модель не ответила — ответа нет, ничего не записано", async () => {
    const p = await makeProperty({ videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: `/uploads/handoff/silent-${runId}.mp4` });
    expect(await checkClipFramePrice(p.id, { ask: async () => null, frames: async () => [{ mediaType: "image/jpeg", data: "AAAA" }] })).toBeNull();
    expect((await prisma.property.findUniqueOrThrow({ where: { id: p.id } })).clipFramePriceStatus).toBeNull();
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

  it("правка цены с сайта: подпись, версия, обложка и проверка; назад на сайт не шлём", async () => {
    const p = await makeProperty();
    const res = await request(app).post("/api/v1/webhooks/site-listing-upserted").set("X-Api-Key", API_KEY)
      .send({ siteListingId: p.siteListingId, action: "upserted", title: p.title, location: p.address, price: 450_000, area: 90 });
    expect(res.status).toBe(200);
    await assertDoor(p.id, 450_000, p.version);
    expect(await prisma.backgroundJob.count({ where: { type: "site-resync", payload: { path: ["propertyId"], equals: p.id } } })).toBe(0);
  });

  it("«Принять правку сайта» с новой ценой: дверь и история цен от того, кто принял", async () => {
    const p = await makeProperty();
    const n = await prisma.siteEditNotification.create({ data: { propertyId: p.id, action: "UPDATED", changes: { price: 430_000 } } });
    const res = await request(app).post(`/api/v1/site-notifications/${n.id}/resolve`).set("Authorization", `Bearer ${directorToken}`).send({ resolution: "ACCEPTED" });
    expect(res.status).toBe(200);
    await assertDoor(p.id, 430_000, p.version);
    const history = await prisma.priceChange.findFirst({ where: { propertyId: p.id } });
    expect(history?.changedById).toBe(directorId);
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

  it("обложку, поставленную руками, CRM не перерисовывает, а говорит об этом", async () => {
    const p = await makeProperty({ socialCoverInputHash: "manual:xyz", socialCoverPriceTjs: null }); // своя обложка цены не знает
    await request(app).patch(`/api/v1/properties/${p.id}`).set("Authorization", `Bearer ${directorToken}`).send({ price: 460_000 });
    await waitFor(async () => (await jobsOf(p.id, PRICE_CHANGE_CHECK_JOB_TYPE)).length > 0, { timeoutMs: 8000 });
    expect(await jobsOf(p.id, PRICE_CHANGE_COVER_JOB_TYPE)).toHaveLength(0);
    const report = await priceSyncReport(p.id, { afterChange: true });
    expect(report.issues.map((i) => i.code)).toContain("COVER_MANUAL");
  });
});

describe("что не сделалось само — не молча", () => {
  it("обложка со старой ценой и TikTok: строки с кнопкой и одно уведомление", async () => {
    const p = await makeProperty({ price: 420_000, socialCoverPriceTjs: 500_000 });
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
  });

  it("всё совпадает — тишина", async () => {
    const p = await makeProperty({ publishedChannels: ["FACEBOOK"] });
    pushes.length = 0;
    await priceChangeCheckJob.run({ propertyId: p.id }, { attempt: 1 } as never);
    expect(pushes).toHaveLength(0);
  });

  it("цена на картинке старая: ролик сам уходит монтажёру без новых исходников, агенту — понятное сообщение", async () => {
    const montajer = await prisma.agent.create({ data: { fullName: `Монтажёр цены ${runId}`, phone: `+99292${runId.slice(-7)}`, role: "AGENT", passwordHash: "x" } });
    agentIds.push(montajer.id);
    const saved = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { videoHandoffEnabled: true, videoMontajerAgentId: true } });
    await prisma.settings.upsert({ where: { id: "singleton" }, update: { videoHandoffEnabled: true, videoMontajerAgentId: montajer.id }, create: { id: "singleton", videoHandoffEnabled: true, videoMontajerAgentId: montajer.id } });
    try {
      const path = `/uploads/handoff/old-price-${runId}.mp4`;
      const p = await makeProperty({ price: 1_290_000, videoHandoffStatus: "RECEIVED", videoHandoffFinalPath: path,
        clipFramePriceFor: path, clipFramePriceStatus: "PRICE", clipFramePriceTjs: 1_367_000 });
      expect((await priceSyncReport(p.id)).issues.find((i) => i.code === "PICTURE_OLD_PRICE")?.action).toBe("REMAKE");
      pushes.length = 0;
      await clipFramePriceJob.run({ propertyId: p.id, actorId: directorId }, { attempt: 1 } as never);
      const after = await prisma.property.findUniqueOrThrow({ where: { id: p.id } });
      expect(["QUEUED", "SENT_TO_EDITOR"]).toContain(after.videoHandoffStatus);
      const remake = await prisma.videoRemakeRequest.findFirst({ where: { propertyId: p.id }, orderBy: { createdAt: "desc" } });
      expect(remake?.reason).toBe("PRICE_IN_PICTURE");
      expect(remake?.comment).toContain("1 290 000");
      expect(remake?.comment).toContain("прошлой передачи");
      const toAgent = pushes.find((x) => x.title.includes("перемонтаж"));
      expect(toAgent?.body).toContain("шумо");
      expect(toAgent?.body).not.toContain("—");
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { videoHandoffEnabled: saved?.videoHandoffEnabled ?? true, videoMontajerAgentId: saved?.videoMontajerAgentId ?? null } });
    }
  });
});
