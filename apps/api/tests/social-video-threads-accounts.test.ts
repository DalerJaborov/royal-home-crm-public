import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SOCIAL_VIDEO_CHANNELS, SOCIAL_VIDEO_LIMITS, SOCIAL_VIDEO_STAGGERED_CHANNELS, type SocialVideoChannelInfo, type SocialVideoDestination } from "@royal-home/shared";

vi.mock("../src/lib/socialPublish.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/socialPublish.js")>()),
  publishApprovedPost: vi.fn(),
}));
vi.mock("../src/lib/socialVideoChannels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/socialVideoChannels.js")>()),
  loadChannelInfos: vi.fn(),
  loadChannelLive: vi.fn(),
}));
vi.mock("../src/lib/threadsAccounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/threadsAccounts.js")>()),
  resolveThreadsTarget: vi.fn(async (accountId: string | null) =>
    accountId
      ? { key: `THREADS:${accountId}`, userId: `u-${accountId}`, accessToken: `tok-${accountId}`, label: accountId }
      : { key: "THREADS", userId: "u-main", accessToken: "tok-main", label: "основной" }
  ),
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => undefined),
}));

import "../src/app.js";
import { prisma } from "../src/db.js";
import { uploadsDir } from "../src/upload.js";
import { decryptSecretSafe } from "../src/crypto.js";
import { publishApprovedPost, type PublishResult } from "../src/lib/socialPublish.js";
import { loadChannelInfos, loadChannelLive } from "../src/lib/socialVideoChannels.js";
import { getSocialVideo, publishSocialVideo, runSocialVideoPublish, runSocialVideoScheduleTick, SOCIAL_VIDEO_PUBLISH_JOB_TYPE } from "../src/lib/socialVideoPosts.js";
import { loadSafetySettings, defaultDestinationSets } from "../src/lib/socialVideoSafety.js";

/**
 * THREADS НА НЕСКОЛЬКО АККАУНТОВ (16.12.2026, этап 2): тот же сдвиг, потолок и автопауза одного аккаунта, что у Instagram;
 * исход каждого аккаунта — со своим ключом адреса `THREADS:<id>`. Сети нет: публикатор подменён.
 */

const runId = Date.now();
const videoIds: string[] = [];
const MIN = 60_000;
const mockedPublish = vi.mocked(publishApprovedPost);
const mockedInfos = vi.mocked(loadChannelInfos);

const dest = (channel: SocialVideoDestination["channel"], accountId: string | null = null): SocialVideoDestination => ({ channel, accountId });
const TH_MAIN = dest("THREADS");
const TH_SECOND = dest("THREADS", "acc-second");

const READY: SocialVideoChannelInfo[] = SOCIAL_VIDEO_CHANNELS.map((channel) => ({
  channel,
  label: channel,
  connected: true,
  ready: true,
  problem: null,
  limits: SOCIAL_VIDEO_LIMITS[channel],
  accounts:
    channel === "THREADS"
      ? [
          { id: null, label: "Threads — основной аккаунт", username: null, isDefault: true, ready: true, problem: null },
          { id: "acc-second", label: "@arvan.tj", username: "arvan.tj", isDefault: false, ready: true, problem: null },
        ]
      : [{ id: null, label: channel, username: null, isDefault: true, ready: true, problem: null }],
}));

async function makeRow(data: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  const videoPath = `/uploads/handoff/promo-${id}.mp4`;
  const disk = path.join(uploadsDir, "handoff", `promo-${id}.mp4`);
  await fs.promises.mkdir(path.dirname(disk), { recursive: true });
  await fs.promises.writeFile(disk, "stub");
  const row = await prisma.socialVideoPost.create({
    data: {
      id,
      title: `Тест-Threads ${runId}`,
      caption: "Тестовая подпись",
      videoPath,
      originalName: "t.mp4",
      sizeBytes: 4,
      durationSec: 30,
      width: 1080,
      height: 1920,
      hasAudio: true,
      videoCodec: "h264",
      channels: ["THREADS"],
      ...data,
    },
  });
  videoIds.push(row.id);
  return row;
}

function planThreads(plan: Record<string, "ok" | PublishResult>) {
  mockedPublish.mockImplementation(async (params) => {
    const out: PublishResult[] = [];
    for (const t of (params.threadsTargets ?? []).filter((x) => !params.skipKeys?.includes(x.key))) {
      const planned = plan[t.key];
      if (!planned) continue;
      await params.onChannelStarted?.("THREADS", t.key);
      if (planned === "ok") {
        const result: PublishResult = { channel: "THREADS", destinationKey: t.key, ok: true, postId: `${t.key}-post` };
        out.push(result);
        await params.onChannelPublished?.(result);
      } else {
        out.push({ ...planned, channel: "THREADS", destinationKey: t.key });
      }
    }
    return out;
  });
}

const threadsKeysOfCalls = (): string[] =>
  mockedPublish.mock.calls.flatMap(([p]) => (p.threadsTargets ?? []).map((t) => t.key).filter((k) => !p.skipKeys?.includes(k)));

beforeAll(async () => {
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
});

beforeEach(async () => {
  await prisma.socialVideoPost.updateMany({ where: { id: { in: videoIds } }, data: { deletedAt: new Date() } });
  mockedPublish.mockReset();
  mockedInfos.mockReset();
  mockedInfos.mockResolvedValue(READY);
  vi.mocked(loadChannelLive).mockResolvedValue([]);
  await prisma.settings.update({
    where: { id: "singleton" },
    data: { socialVideoDailyCapEnabled: true, socialVideoDailyCapPerAccount: 3, socialVideoAccountPauses: {} as never },
  });
});

afterAll(async () => {
  const rows = await prisma.socialVideoPost.findMany({ where: { id: { in: videoIds } }, select: { videoPath: true } });
  for (const row of rows) await fs.promises.rm(path.join(uploadsDir, row.videoPath.slice("/uploads/".length)), { force: true });
  await prisma.socialVideoPost.deleteMany({ where: { id: { in: videoIds } } });
  await prisma.backgroundJob.deleteMany({ where: { type: SOCIAL_VIDEO_PUBLISH_JOB_TYPE } }).catch(() => {});
  await prisma.settings.update({ where: { id: "singleton" }, data: { socialVideoAccountPauses: {} as never } }).catch(() => {});
  await prisma.threadsAccount.deleteMany({ where: { externalId: { startsWith: `t-${runId}` } } });
});

describe("Threads в защитах безопасной публикации", () => {
  it("Threads входит в сети со сдвигом", () => {
    expect(SOCIAL_VIDEO_STAGGERED_CHANNELS).toContain("THREADS");
  });

  it("два аккаунта Threads: первый сразу, второй ждёт и выходит по тику со своим ключом", async () => {
    const row = await makeRow();
    planThreads({ THREADS: "ok", "THREADS:acc-second": "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [TH_MAIN, TH_SECOND] });
    await runSocialVideoPublish(row.id);
    const first = await getSocialVideo(row.id);
    expect(first.results.THREADS.state).toBe("PUBLISHED");
    expect(first.results["THREADS:acc-second"].state).toBe("WAITING");
    expect(new Date(first.results["THREADS:acc-second"].releaseAt!).getTime() - Date.now()).toBeGreaterThan(80 * MIN);
    expect(threadsKeysOfCalls()).toEqual(["THREADS"]);

    const stored = await prisma.socialVideoPost.findUniqueOrThrow({ where: { id: row.id }, select: { channelResults: true } });
    const patched = JSON.parse(JSON.stringify(stored.channelResults)) as Record<string, { state: string; releaseAt?: string }>;
    patched["THREADS:acc-second"].releaseAt = new Date(Date.now() - MIN).toISOString();
    await prisma.socialVideoPost.update({ where: { id: row.id }, data: { channelResults: patched as never, scheduledAt: new Date(Date.now() - MIN) } });
    await runSocialVideoScheduleTick();
    await runSocialVideoPublish(row.id);
    expect(threadsKeysOfCalls()).toEqual(["THREADS", "THREADS:acc-second"]);
    expect((await getSocialVideo(row.id)).results["THREADS:acc-second"].state).toBe("PUBLISHED");
  });

  it("код 368 ставит на паузу только этот аккаунт Threads", async () => {
    const row = await makeRow();
    planThreads({ "THREADS:acc-second": { channel: "THREADS", ok: false, error: "Action blocked", graphError: { step: "publish", status: 400, code: 368 } } });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [TH_SECOND] });
    await runSocialVideoPublish(row.id);
    const failed = await getSocialVideo(row.id);
    expect(failed.results["THREADS:acc-second"].state).toBe("FAILED");
    expect(failed.results["THREADS:acc-second"].error).toMatch(/пауз/i);
    expect(Object.keys((await loadSafetySettings()).pauses)).toEqual(["THREADS:acc-second"]);
  });

  it("потолок в сутки считает и Threads: после трёх вышедших четвёртый не уходит", async () => {
    for (let i = 0; i < 3; i++) {
      await makeRow({
        status: "DONE",
        channelResults: { "THREADS:acc-second": { state: "PUBLISHED", error: null, note: null, postId: "p", url: null, retriable: false, attempts: 1, startedAt: null, finishedAt: new Date().toISOString() } },
      });
    }
    const row = await makeRow();
    planThreads({ "THREADS:acc-second": "ok" });
    await expect(publishSocialVideo(row.id, { mode: "NOW", destinations: [TH_SECOND] })).rejects.toThrow(/потолок/i);
    expect(mockedPublish).not.toHaveBeenCalled();
  });

  it("набор Arvan подхватывает аккаунт Threads с Arvan в названии", () => {
    const sets = defaultDestinationSets(READY);
    const arvan = sets.find((s) => s.id === "arvan")!;
    expect(arvan.destinations).toEqual([{ channel: "THREADS", accountId: "acc-second" }]);
    const royal = sets.find((s) => s.id === "royal-home")!;
    expect(royal.destinations.some((d) => d.channel === "THREADS" && d.accountId === null)).toBe(true);
  });
});

describe("аккаунты Threads в базе", () => {
  it("вход вторым аккаунтом сохраняется отдельно и шифруется; повторный вход обновляет ту же запись", async () => {
    const actual = await vi.importActual<typeof import("../src/lib/threadsAccounts.js")>("../src/lib/threadsAccounts.js");
    const prev = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { threadsUserId: true, threadsAccessToken: true } });
    const mainId = `t-${runId}-main`;
    const secondId = `t-${runId}-second`;
    try {
      const { encryptSecret } = await import("../src/crypto.js");
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: mainId, threadsAccessToken: encryptSecret("stand-main-token") } });
      const same = await actual.saveThreadsLogin({ userId: mainId, token: "stand-main-token-2", expiresAt: new Date(Date.now() + 60 * 24 * 3600_000), username: "main", avatarUrl: null });
      expect(same.target).toBe("primary");
      const added = await actual.saveThreadsLogin({ userId: secondId, token: "stand-second-token", expiresAt: new Date(Date.now() + 60 * 24 * 3600_000), username: "arvan.tj", avatarUrl: null });
      expect(added.target).toBe("extra");
      const row = await prisma.threadsAccount.findUniqueOrThrow({ where: { externalId: secondId } });
      expect(row.token).not.toContain("stand-second-token");
      expect(decryptSecretSafe(row.token)).toBe("stand-second-token");
      const again = await actual.saveThreadsLogin({ userId: secondId, token: "stand-second-token-2", expiresAt: new Date(Date.now() + 60 * 24 * 3600_000), username: "arvan.tj", avatarUrl: null });
      expect(again.id).toBe(row.id);
      expect(await prisma.threadsAccount.count({ where: { externalId: secondId } })).toBe(1);

      const target = await actual.resolveThreadsTarget(row.id);
      expect(target).toMatchObject({ key: `THREADS:${row.id}`, userId: secondId, accessToken: "stand-second-token-2" });
      await prisma.threadsAccount.update({ where: { id: row.id }, data: { enabled: false } });
      expect(await actual.resolveThreadsTarget(row.id)).toHaveProperty("error");
      expect(await actual.resolveThreadsTarget("net-takogo")).toHaveProperty("error");
      // Список для экрана не содержит ключей.
      expect(JSON.stringify(await actual.listThreadsAccounts())).not.toContain("stand-second-token");
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: prev.threadsUserId, threadsAccessToken: prev.threadsAccessToken } });
    }
  });

  it("аккаунт, уже записанный дополнительным, не становится вторым «основным» при отсутствии основного", async () => {
    const actual = await vi.importActual<typeof import("../src/lib/threadsAccounts.js")>("../src/lib/threadsAccounts.js");
    const prev = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { threadsUserId: true, threadsAccessToken: true } });
    const id = `t-${runId}-only-extra`;
    const login = { userId: id, token: "stand-token", expiresAt: new Date(Date.now() + 60 * 24 * 3600_000), username: "arvan.tj", avatarUrl: null };
    try {
      const { encryptSecret } = await import("../src/crypto.js");
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: `t-${runId}-m2`, threadsAccessToken: encryptSecret("stand-m") } });
      expect((await actual.saveThreadsLogin(login)).target).toBe("extra");
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: null, threadsAccessToken: null } });
      expect((await actual.saveThreadsLogin(login)).target).toBe("extra");
      expect((await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { threadsUserId: true } })).threadsUserId).toBeNull();

      // Пауза основного не выключает канал, пока жив дополнительный; подпись аккаунта — по его названию.
      const channels = await vi.importActual<typeof import("../src/lib/socialVideoChannels.js")>("../src/lib/socialVideoChannels.js");
      const threads = (await channels.loadChannelInfos()).find((c) => c.channel === "THREADS")!;
      expect(threads.accounts[0].ready).toBe(false);
      const row = await prisma.threadsAccount.findUniqueOrThrow({ where: { externalId: id } });
      if (threads.accounts.find((a) => a.id === row.id)?.ready) expect(threads.ready).toBe(true);
      expect(await channels.describeDestination("THREADS", row.id)).toBe("Threads · @arvan.tj");

      // Выключенный аккаунт не публикует, но свой пост снять может.
      await prisma.threadsAccount.update({ where: { id: row.id }, data: { enabled: false } });
      expect(await actual.resolveThreadsTarget(row.id)).toHaveProperty("error");
      expect(await actual.resolveThreadsTarget(row.id, { allowDisabled: true })).toMatchObject({ accessToken: "stand-token" });
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: prev.threadsUserId, threadsAccessToken: prev.threadsAccessToken } });
    }
  });

  it("переподключение снимает паузу за отозванный ключ (190), но не за спам (368)", async () => {
    const actual = await vi.importActual<typeof import("../src/lib/threadsAccounts.js")>("../src/lib/threadsAccounts.js");
    const id = `t-${runId}-pause`;
    const login = { userId: id, token: "stand-token", expiresAt: new Date(Date.now() + 60 * 24 * 3600_000), username: "p", avatarUrl: null };
    const prev = await prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: { threadsUserId: true, threadsAccessToken: true } });
    try {
      const { encryptSecret } = await import("../src/crypto.js");
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: `t-${runId}-m3`, threadsAccessToken: encryptSecret("stand-m") } });
      const { id: rowId } = await actual.saveThreadsLogin(login);
      const until = new Date(Date.now() + 3600_000).toISOString();
      for (const [code, stays] of [[368, true], [190, false]] as const) {
        await prisma.settings.update({ where: { id: "singleton" }, data: { socialVideoAccountPauses: { [`THREADS:${rowId}`]: { until, code, reason: "x" } } } });
        await actual.saveThreadsLogin(login);
        expect(Boolean((await loadSafetySettings()).pauses[`THREADS:${rowId}`])).toBe(stays);
      }
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { threadsUserId: prev.threadsUserId, threadsAccessToken: prev.threadsAccessToken } });
    }
  });
});
