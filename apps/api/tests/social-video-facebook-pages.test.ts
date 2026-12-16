import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SOCIAL_VIDEO_STAGGERED_CHANNELS, type SocialVideoDestination } from "@royal-home/shared";

vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => undefined),
}));

import "../src/app.js";
import { prisma } from "../src/db.js";
import { uploadsDir } from "../src/upload.js";
import { encryptSecret } from "../src/crypto.js";
import { getSocialVideo, publishSocialVideo, runSocialVideoPublish } from "../src/lib/socialVideoPosts.js";
import { removeSocialVideoFromSocials } from "../src/lib/socialVideoRemoval.js";
import { defaultDestinationSets, loadSafetySettings } from "../src/lib/socialVideoSafety.js";
import { loadChannelInfos, resetChannelLiveCacheForTests, resolveFacebookTarget } from "../src/lib/socialVideoChannels.js";

/**
 * FACEBOOK НА НЕСКОЛЬКО СТРАНИЦ (16.12.2026): каждый ролик и фото уходит ровно на выбранную Страницу её ключом,
 * на основную не подменяется. Сети нет: `fetch` подменён и записывает, куда и с каким ключом ходили.
 */

const runId = Date.now();
const videoIds: string[] = [];
const MAIN_PAGE = `100${runId}`;
const ARVAN_PAGE = `200${runId}`;
let arvanId = "";
let mainRowId = "";
const previous: Record<string, unknown> = {};
const prevPublicUrl = process.env.CRM_PUBLIC_URL;

interface Call { method: string; url: URL; token: string; body: Record<string, unknown> }
let calls: Call[] = [];
/** Номер Страницы → отказ Meta на публикацию. */
let refuse: Record<string, { code: number; message: string }> = {};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  const token = String(body.access_token ?? url.searchParams.get("access_token") ?? "");
  calls.push({ method, url, token, body });
  const [, , node, edge] = url.pathname.split("/");
  if (method === "POST" && refuse[node]) return Promise.resolve(json({ error: refuse[node] }, 400));
  if (method === "POST") return Promise.resolve(json({ id: `${node}-${edge}-${calls.length}`, success: true }));
  if (method === "DELETE") return Promise.resolve(json({ success: true }));
  if (url.searchParams.get("fields") === "post_id") return Promise.resolve(json({ post_id: `post-${node}` }));
  return Promise.resolve(json({ data: [], name: "Страница" }));
}

const posts = () => calls.filter((c) => c.method === "POST");
const dest = (accountId: string | null = null): SocialVideoDestination => ({ channel: "FACEBOOK", accountId });
const extraKey = () => `FACEBOOK:${arvanId}`;

async function makeRow(data: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  const videoPath = `/uploads/handoff/promo-${id}.mp4`;
  const disk = path.join(uploadsDir, "handoff", `promo-${id}.mp4`);
  await fs.promises.mkdir(path.dirname(disk), { recursive: true });
  await fs.promises.writeFile(disk, "stub");
  const row = await prisma.socialVideoPost.create({
    data: {
      id, title: `Тест-Facebook ${runId}`, caption: `Подпись ${id}`, videoPath, originalName: "t.mp4", sizeBytes: 4,
      durationSec: 30, width: 1080, height: 1920, hasAudio: true, videoCodec: "h264", channels: ["FACEBOOK"], ...data,
    },
  });
  videoIds.push(row.id);
  return row;
}

async function publish(rowId: string, destinations: SocialVideoDestination[]) {
  await publishSocialVideo(rowId, { mode: "NOW", destinations });
  await runSocialVideoPublish(rowId);
  return getSocialVideo(rowId);
}

const marksOf = async (id: string) =>
  (await prisma.socialVideoPost.findUniqueOrThrow({ where: { id }, select: { publishedPostIds: true } })).publishedPostIds as Record<string, string>;

beforeAll(async () => {
  process.env.CRM_PUBLIC_URL = "https://crm.example.test";
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  Object.assign(previous, await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { metaPageId: true, metaPageToken: true } }));
  await prisma.settings.update({ where: { id: "singleton" }, data: { metaPageId: MAIN_PAGE, metaPageToken: encryptSecret("main-token") } });
  await prisma.messengerAccount.deleteMany({ where: { channel: "FACEBOOK" } });
  mainRowId = (await prisma.messengerAccount.create({ data: { channel: "FACEBOOK", title: "Royal.home.tj", externalId: MAIN_PAGE, token: encryptSecret("main-token") } })).id;
  arvanId = (await prisma.messengerAccount.create({ data: { channel: "FACEBOOK", title: "Arvan estate", externalId: ARVAN_PAGE, token: encryptSecret("arvan-token") } })).id;
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

beforeEach(async () => {
  calls = [];
  refuse = {};
  resetChannelLiveCacheForTests();
  await prisma.socialVideoPost.updateMany({ where: { id: { in: videoIds } }, data: { deletedAt: new Date() } });
  await prisma.settings.update({
    where: { id: "singleton" },
    data: { socialVideoDailyCapEnabled: true, socialVideoDailyCapPerAccount: 3, socialVideoAccountPauses: {} as never },
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  process.env.CRM_PUBLIC_URL = prevPublicUrl;
  if (prevPublicUrl === undefined) delete process.env.CRM_PUBLIC_URL;
  const rows = await prisma.socialVideoPost.findMany({ where: { id: { in: videoIds } }, select: { videoPath: true } });
  for (const row of rows) await fs.promises.rm(path.join(uploadsDir, row.videoPath.slice("/uploads/".length)), { force: true });
  await prisma.socialVideoPost.deleteMany({ where: { id: { in: videoIds } } });
  await prisma.messengerAccount.deleteMany({ where: { id: { in: [arvanId, mainRowId] } } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { ...previous, socialVideoAccountPauses: {} as never } });
});

describe("выбор Страницы Facebook", () => {
  it("основная Страница не повторяется, Arvan отдельным адресом и в наборе Arvan", async () => {
    const infos = await loadChannelInfos();
    const fb = infos.find((i) => i.channel === "FACEBOOK")!;
    expect(fb.accounts.map((a) => a.id)).toEqual([null, arvanId]);
    const sets = defaultDestinationSets(infos);
    expect(sets.find((s) => s.id === "arvan")!.destinations).toContainEqual(dest(arvanId));
    expect(sets.find((s) => s.id === "royal-home")!.destinations.filter((d) => d.channel === "FACEBOOK")).toEqual([dest()]);
  });

  it("строка основной Страницы и несуществующая не подменяются основной", async () => {
    expect(await resolveFacebookTarget(mainRowId)).toHaveProperty("error");
    expect(await resolveFacebookTarget("net-takoi")).toHaveProperty("error");
  });

  it("ролик на Arvan уходит только на Arvan её ключом; пометки под её адресом", async () => {
    const row = await makeRow();
    const item = await publish(row.id, [dest(arvanId)]);
    expect(item.results[extraKey()].state).toBe("PUBLISHED");
    expect(posts().length).toBeGreaterThan(0);
    expect(posts().every((c) => c.url.pathname.includes(`/${ARVAN_PAGE}/`) && c.token === "arvan-token")).toBe(true);
    const marks = await marksOf(row.id);
    expect(marks[extraKey()]).toBeTruthy();
    expect(marks[`FACEBOOK_POST:${arvanId}`]).toBeTruthy();
    expect(marks.FACEBOOK).toBeUndefined();
    expect(marks.FACEBOOK_POST).toBeUndefined();
    expect(Object.keys(marks).filter((k) => k.startsWith("FACEBOOK_PENDING"))).toEqual([]);
  });

  it("убранную после выбора Страницу не заменяет основная", async () => {
    const row = await makeRow();
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [dest(arvanId)] });
    await prisma.messengerAccount.update({ where: { id: arvanId }, data: { enabled: false } });
    try {
      await runSocialVideoPublish(row.id);
      expect((await getSocialVideo(row.id)).results[extraKey()].state).toBe("FAILED");
      expect(posts()).toEqual([]);
    } finally {
      await prisma.messengerAccount.update({ where: { id: arvanId }, data: { enabled: true } });
    }
  });

  it("оборванная попытка на основной не мешает Arvan: метка своя, чужое видео не присваивается", async () => {
    const caption = `Общая подпись ${runId}`;
    const row = await makeRow({ caption, publishedPostIds: { FACEBOOK_PENDING: "x", FACEBOOK_PENDING_AT: new Date().toISOString() } });
    await publish(row.id, [dest(arvanId)]);
    expect(calls.some((c) => c.method === "GET" && c.url.pathname.includes(`/${MAIN_PAGE}/`))).toBe(false);
    expect((await marksOf(row.id)).FACEBOOK_PENDING).toBe("x");
  });

  it("своя метка Arvan: сперва спрашиваем Страницу Arvan и не постим дубль", async () => {
    const caption = `Дубль ${runId}`;
    const row = await makeRow({ caption, publishedPostIds: { [`FACEBOOK_PENDING:${arvanId}`]: new Date().toISOString(), [`FACEBOOK_PENDING_AT:${arvanId}`]: new Date().toISOString() } });
    vi.mocked(fetch).mockImplementationOnce((input, init) => fakeFetch(input as string, init));
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === "GET" && url.pathname.endsWith(`/${ARVAN_PAGE}/videos`)) {
        return Promise.resolve(json({ data: [{ id: "old-video", description: caption, created_time: new Date().toISOString() }] }));
      }
      return fakeFetch(input as string, init);
    });
    try {
      const item = await publish(row.id, [dest(arvanId)]);
      expect(item.results[extraKey()].postId).toBe("old-video");
      expect(posts()).toEqual([]);
    } finally {
      vi.mocked(fetch).mockImplementation((input, init) => fakeFetch(input as string, init));
    }
  });
});

describe("защиты Facebook", () => {
  it("две Страницы: вторая ждёт своего часа", async () => {
    expect(SOCIAL_VIDEO_STAGGERED_CHANNELS).toContain("FACEBOOK");
    const row = await makeRow();
    const item = await publish(row.id, [dest(), dest(arvanId)]);
    expect(item.results.FACEBOOK.state).toBe("PUBLISHED");
    expect(item.results[extraKey()].state).toBe("WAITING");
    expect(posts().some((c) => c.url.pathname.includes(`/${ARVAN_PAGE}/`))).toBe(false);
  });

  it("код 368 ставит на паузу только эту Страницу", async () => {
    refuse = { [ARVAN_PAGE]: { code: 368, message: "Action blocked" } };
    const item = await publish((await makeRow()).id, [dest(arvanId)]);
    expect(item.results[extraKey()].state).toBe("FAILED");
    expect(Object.keys((await loadSafetySettings()).pauses)).toEqual([extraKey()]);
  });

  it("нет права публиковать — понятная фраза", async () => {
    refuse = { [ARVAN_PAGE]: { code: 200, message: "(#200) Requires pages_manage_posts" } };
    const item = await publish((await makeRow()).id, [dest(arvanId)]);
    expect(item.results[extraKey()].error).toMatch(/не разрешает публиковать/);
  });

  it("потолок: четвёртый ролик за день на Страницу не уходит", async () => {
    for (let i = 0; i < 3; i++) {
      await makeRow({
        status: "DONE",
        channelResults: { FACEBOOK: { state: "PUBLISHED", error: null, note: null, postId: "p", url: null, retriable: false, attempts: 1, startedAt: null, finishedAt: new Date().toISOString() } },
      });
    }
    const row = await makeRow();
    await expect(publishSocialVideo(row.id, { mode: "NOW", destinations: [dest()] })).rejects.toThrow(/потолок/i);
    expect(posts()).toEqual([]);
  });
});

describe("фото и снятие", () => {
  it("фото-пост на Arvan идёт её ключом", async () => {
    const image = `/uploads/handoff/photo-${runId}.jpg`;
    await fs.promises.writeFile(path.join(uploadsDir, image.slice("/uploads/".length)), "stub");
    const row = await makeRow({ mediaKind: "PHOTO", imagePaths: [image] });
    try {
      const item = await publish(row.id, [dest(arvanId)]);
      expect(item.results[extraKey()].state).toBe("PUBLISHED");
      expect(posts().length).toBe(2);
      expect(posts().every((c) => c.url.pathname.includes(`/${ARVAN_PAGE}/`) && c.token === "arvan-token")).toBe(true);
    } finally {
      await fs.promises.rm(path.join(uploadsDir, image.slice("/uploads/".length)), { force: true });
    }
  });

  it("снятие с Arvan идёт её ключом и не трогает пометки основной", async () => {
    const result = (postId: string) => ({ state: "PUBLISHED", error: null, note: null, postId, url: null, retriable: false, attempts: 1, startedAt: null, finishedAt: new Date().toISOString() });
    const row = await makeRow({
      status: "DONE",
      destinations: [dest(), dest(arvanId)],
      channelResults: { FACEBOOK: result("m1"), [extraKey()]: result("a1") },
      publishedChannels: ["FACEBOOK"],
      publishedPostIds: { FACEBOOK: "m1", FACEBOOK_POST: "mp1", [extraKey()]: "a1", [`FACEBOOK_POST:${arvanId}`]: "ap1" },
    });
    const { outcome } = await removeSocialVideoFromSocials(row.id, [extraKey()]);
    expect(outcome.removed.map((r) => r.key)).toEqual([extraKey()]);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.token)).toEqual(["arvan-token"]);
    expect(await marksOf(row.id)).toEqual({ FACEBOOK: "m1", FACEBOOK_POST: "mp1" });
  });
});
