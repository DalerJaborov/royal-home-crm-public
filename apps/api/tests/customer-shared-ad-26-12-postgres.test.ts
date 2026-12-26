import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.mock("../src/loadEnv.js", () => ({}));
import { prisma } from "../src/db.js";
import { customerPropertyRegistry } from "../src/lib/customerPropertyRegistry.js";
import { resolveCustomerPropertyEvidence } from "../src/lib/customerPropertyResolver.js";

/**
 * КЛИЕНТ ПЕРЕСЛАЛ НАШУ РЕКЛАМУ (26.12.2026): номер рекламной публикации лежит только в `Ad`, и ядро его не узнавало
 * («missing»), хотя старый путь (messengers/sharedMedia.ts) узнавал. Плюс ссылка на пост из журналов публикаций и рекламы.
 */
const tag = randomUUID().replaceAll("-", "").slice(0, 12), ads: string[] = [], properties: string[] = [], digests: string[] = [];
const code = (name: string) => `${name}${tag}`;
async function property(data: Record<string, unknown> = {}): Promise<string> {
  const row = await prisma.property.create({ data: { title: "Synthetic", type: "APARTMENT", status: "AVAILABLE", publishedOnSite: true, price: 500_000, currency: "TJS",
    areaSqm: 60, address: "Synthetic", condition: "GOOD", ...data } as never });
  properties.push(row.id); return row.id;
}
async function ad(data: Record<string, unknown>, links: string[] = []): Promise<void> {
  const row = await prisma.ad.create({ data: { externalId: `ad-${randomUUID()}`, name: "Synthetic", ...data,
    ...(links.length ? { properties: { create: links.map(propertyId => ({ propertyId, source: "MANUAL" })) } } : {}) } as never });
  ads.push(row.id);
}
const shared = (reference: string) => resolveCustomerPropertyEvidence([{ kind: "media", origin: "shared_media", reference }],
  { conversationId: "c", channel: "INSTAGRAM", accountId: null, scopeKey: "s", endpointScopeId: null } as never, customerPropertyRegistry);
const post = (shortcode: string) => customerPropertyRegistry.url({ kind: "instagram", shortcode, url: `https://www.instagram.com/p/${shortcode}/` } as never);
let a: string, b: string;
beforeAll(async () => { a = await property(); b = await property(); });
afterAll(async () => {
  await prisma.ad.deleteMany({ where: { id: { in: ads } } });
  await prisma.socialDigestPost.deleteMany({ where: { id: { in: digests } } });
  await prisma.property.deleteMany({ where: { id: { in: properties } } });
  await prisma.$disconnect();
});

describe("пересланная реклама", () => {
  it("одно объявление на объект — объект узнан по номеру публикации, даже если реклама остановлена", async () => {
    await ad({ mediaId: code("1"), propertyId: a, status: "PAUSED" }, [a]);
    expect(await shared(code("1"))).toMatchObject({ status: "resolved", propertyId: a });
    await ad({ mediaId: code("2"), propertyId: b });
    expect(await shared(code("2"))).toMatchObject({ status: "resolved", propertyId: b });
  });
  it("гибкое объявление на два объекта — не угадываем; материал, привязанный к объекту, — его объект", async () => {
    await ad({ mediaId: code("3"), propertyId: a, creativeAssets: [{ kind: "video", id: code("v1"), propertyId: b }, { kind: "carousel_card", id: "x", videoId: code("v2") }] }, [a, b]);
    expect(await shared(code("3"))).toMatchObject({ status: "ambiguous", propertyId: null });
    expect(await shared(code("v1"))).toMatchObject({ status: "resolved", propertyId: b });
    expect(await shared(code("v2"))).toMatchObject({ status: "ambiguous" });
  });
  it("чужая реклама, реклама агентства и неизвестный номер — по-прежнему не узнаны", async () => {
    await ad({ mediaId: code("4"), propertyId: a, excluded: true });
    await ad({ mediaId: code("5"), brand: true });
    for (const id of ["4", "5", "6"]) expect(await shared(code(id)), id).toMatchObject({ status: "missing", propertyId: null });
  });
  it("номер есть у карточки — реклама с двумя объектами ответа не портит", async () => {
    const own = await property({ publishedPostIds: { INSTAGRAM: code("7") } });
    await ad({ mediaId: code("7"), propertyId: a }, [a, b]);
    expect(await shared(code("7"))).toMatchObject({ status: "resolved", propertyId: own });
  });
});

describe("ссылка на пост, которого нет в карточке", () => {
  it("реклама, повтор ролика и фото-пост; похожий код — нет", async () => {
    await ad({ postShortcode: code("AD"), propertyId: a });
    await prisma.propertySocialRepost.create({ data: { propertyId: b, round: 1, hook: "x", channel: "INSTAGRAM", status: "PUBLISHED", permalink: `https://www.instagram.com/reel/${code("RP")}/` } });
    await prisma.propertyPhotoPost.create({ data: { propertyId: a, channel: "INSTAGRAM", status: "PUBLISHED", permalink: `https://www.instagram.com/p/${code("PH")}/` } });
    expect(await post(code("AD"))).toEqual([a]);
    expect(await post(code("RP"))).toEqual([b]);
    expect(await post(code("PH"))).toEqual([a]);
    expect(await post(code("RP").slice(0, -2))).toEqual([]);
  });
  it("подборка из двух объектов — оба, выбирать не нам", async () => {
    const row = await prisma.socialDigestPost.create({ data: { kind: "ROOMS", title: "x", channel: "INSTAGRAM", status: "PUBLISHED",
      permalink: `https://www.instagram.com/p/${code("DG")}/`, propertyIds: [a, b] } });
    digests.push(row.id);
    expect((await post(code("DG"))).sort()).toEqual([a, b].sort());
  });
});
