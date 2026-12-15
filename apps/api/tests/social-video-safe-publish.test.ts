import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  SOCIAL_VIDEO_CHANNELS,
  SOCIAL_VIDEO_LIMITS,
  type SocialVideoChannelInfo,
  type SocialVideoDestination,
} from "@royal-home/shared";

vi.mock("../src/lib/socialPublish.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/socialPublish.js")>()),
  publishApprovedPost: vi.fn(),
}));
vi.mock("../src/lib/socialVideoChannels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/socialVideoChannels.js")>()),
  loadChannelInfos: vi.fn(),
  loadChannelLive: vi.fn(),
  resolveInstagramTarget: vi.fn(async (accountId: string | null) =>
    accountId ? { key: `INSTAGRAM:${accountId}`, token: `tok-${accountId}`, label: accountId } : { key: "INSTAGRAM", token: "tok-default", label: "основной" }
  ),
  resolveTelegramTarget: vi.fn(async (chatId: string) => ({ key: `TELEGRAM:${chatId}`, chatId, label: chatId })),
}));
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgent: vi.fn(async () => undefined),
}));

import "../src/app.js";
import { prisma } from "../src/db.js";
import { uploadsDir } from "../src/upload.js";
import { publishApprovedPost, type PublishResult } from "../src/lib/socialPublish.js";
import { loadChannelInfos, loadChannelLive } from "../src/lib/socialVideoChannels.js";
import {
  SocialVideoError,
  finalStatusOf,
  getSocialVideo,
  nextReleaseAt,
  publishSocialVideo,
  retrySocialVideo,
  runSocialVideoPublish,
  runSocialVideoScheduleTick,
  unscheduleSocialVideo,
  SOCIAL_VIDEO_PUBLISH_JOB_TYPE,
  type ResultsMap,
} from "../src/lib/socialVideoPosts.js";
import { intoPublishWindow, planStagger } from "../src/lib/socialVideoStagger.js";
import {
  defaultDestinationSets,
  loadSafetySettings,
  metaPauseReasonOf,
  resolveDestinationSets,
  saveSafetySettings,
  resumeAccount,
} from "../src/lib/socialVideoSafety.js";
import { dushanbeTimeString, dushanbeWallClock } from "../src/lib/dushanbeTime.js";

/**
 * БЕЗОПАСНАЯ ПУБЛИКАЦИЯ СВОБОДНЫХ РОЛИКОВ НА НЕСКОЛЬКО АККАУНТОВ (15.12.2026): сдвиг по времени между аккаунтами одной
 * сети, потолок роликов на аккаунт в сутки, автопауза ОДНОГО аккаунта после отказа Meta, наборы адресов.
 * Сети нет: публикатор подменён, каналы — детерминированные.
 */

const runId = Date.now();
const videoIds: string[] = [];
const MIN = 60_000;
const WINDOW = { startMin: 9 * 60, endMin: 21 * 60 };
const mockedPublish = vi.mocked(publishApprovedPost);
const mockedInfos = vi.mocked(loadChannelInfos);

const dest = (channel: SocialVideoDestination["channel"], accountId: string | null = null): SocialVideoDestination => ({ channel, accountId });
const IG_MAIN = dest("INSTAGRAM");
const IG_ARVAN = dest("INSTAGRAM", "acc-arvan");
const IG_THIRD = dest("INSTAGRAM", "acc-third");
const TG = dest("TELEGRAM");

const READY_MULTI: SocialVideoChannelInfo[] = SOCIAL_VIDEO_CHANNELS.map((channel) => ({
  channel,
  label: channel,
  connected: true,
  ready: true,
  problem: null,
  limits: SOCIAL_VIDEO_LIMITS[channel],
  accounts:
    channel === "INSTAGRAM"
      ? [
          { id: null, label: "Royal Home", username: "royal.home.tj", isDefault: true, ready: true, problem: null },
          { id: "acc-arvan", label: "Arvan", username: "arvan.tj", isDefault: false, ready: true, problem: null },
          { id: "acc-third", label: "Третий", username: null, isDefault: false, ready: true, problem: null },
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
      title: `Тест-сдвиг ${runId}`,
      caption: "Тестовая подпись",
      videoPath,
      originalName: "t.mp4",
      sizeBytes: 4,
      durationSec: 30,
      width: 1080,
      height: 1920,
      hasAudio: true,
      videoCodec: "h264",
      channels: ["INSTAGRAM"],
      ...data,
    },
  });
  videoIds.push(row.id);
  return row;
}

/** Публикатор: исход по ключу адреса — "ok" или текст ошибки, либо готовый PublishResult с кодом Meta. */
function planTargets(plan: Record<string, "ok" | string | PublishResult>) {
  mockedPublish.mockImplementation(async (params) => {
    const out: PublishResult[] = [];
    const keys = [
      ...(params.instagramTargets ?? []).map((t) => ({ channel: "INSTAGRAM" as const, key: t.key })),
      ...(params.telegramTargets ?? []).map((t) => ({ channel: "TELEGRAM" as const, key: t.key })),
    ].filter((t) => !params.skipKeys?.includes(t.key));
    for (const { channel, key } of keys) {
      const planned = plan[key];
      if (!planned) continue;
      await params.onChannelStarted?.(channel, key);
      if (planned === "ok") {
        const result: PublishResult = { channel, destinationKey: key, ok: true, postId: `${key}-post` };
        out.push(result);
        await params.onChannelPublished?.(result);
      } else if (typeof planned === "string") {
        out.push({ channel, destinationKey: key, ok: false, error: planned });
      } else {
        out.push({ ...planned, channel, destinationKey: key });
      }
    }
    return out;
  });
}

/** «Прошло время»: ждущие адреса и расписание ролика сдвигаются в прошлое (тик берёт настоящие часы). */
async function makeDue(id: string): Promise<void> {
  const row = await prisma.socialVideoPost.findUniqueOrThrow({ where: { id }, select: { channelResults: true } });
  const results = JSON.parse(JSON.stringify(row.channelResults ?? {})) as Record<string, { state: string; releaseAt?: string | null }>;
  for (const r of Object.values(results)) if (r.state === "WAITING") r.releaseAt = new Date(Date.now() - MIN).toISOString();
  await prisma.socialVideoPost.update({ where: { id }, data: { channelResults: results as never, scheduledAt: new Date(Date.now() - MIN) } });
}

const publishedKeysOfCalls = (): string[] =>
  mockedPublish.mock.calls.flatMap(([p]) => (p.instagramTargets ?? []).map((t) => t.key).filter((k) => !p.skipKeys?.includes(k)));

beforeAll(async () => {
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
});

beforeEach(async () => {
  // Чистая дневная статистика: прошлые ролики этого файла не должны считаться в потолок.
  await prisma.socialVideoPost.updateMany({ where: { id: { in: videoIds } }, data: { deletedAt: new Date() } });
  mockedPublish.mockReset();
  mockedInfos.mockReset();
  mockedInfos.mockResolvedValue(READY_MULTI);
  vi.mocked(loadChannelLive).mockResolvedValue([]);
  // Чистые настройки: потолок 3, рубильник включён, паузы сняты.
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
});

// ───────────────────────────── чистая арифметика сдвига ─────────────────────────────

describe("planStagger — сдвиг между аккаунтами одной сети", () => {
  // 10:00 по Душанбе = 05:00 UTC
  const base = new Date("2026-12-15T05:00:00Z");

  it("первый аккаунт сети выходит сразу, остальные — через 90–240 минут и внутри окна 9–21", () => {
    for (let i = 0; i < 200; i++) {
      const plan = planStagger({ fresh: [IG_MAIN, IG_ARVAN, IG_THIRD], base, window: WINDOW });
      expect(plan.has("INSTAGRAM")).toBe(false);
      const second = plan.get("INSTAGRAM:acc-arvan")!;
      const third = plan.get("INSTAGRAM:acc-third")!;
      expect(second.getTime() - base.getTime()).toBeGreaterThanOrEqual(90 * MIN);
      expect(third.getTime() - second.getTime()).toBeGreaterThanOrEqual(90 * MIN);
      for (const at of [second, third]) {
        const wall = dushanbeWallClock(at);
        const minutes = wall.getUTCHours() * 60 + wall.getUTCMinutes();
        expect(minutes).toBeGreaterThanOrEqual(WINDOW.startMin);
        expect(minutes).toBeLessThan(WINDOW.endMin);
      }
    }
  });

  it("разные сети не сдвигаются: один Instagram и Telegram идут сразу", () => {
    expect(planStagger({ fresh: [IG_MAIN, TG], base, window: WINDOW }).size).toBe(0);
  });

  it("поздно вечером следующий аккаунт переносится на утро следующего дня", () => {
    const lateEvening = new Date("2026-12-15T15:30:00Z"); // 20:30 Душанбе
    const plan = planStagger({ fresh: [IG_MAIN, IG_ARVAN], base: lateEvening, window: WINDOW, random: () => 0 });
    const at = plan.get("INSTAGRAM:acc-arvan")!;
    expect(dushanbeTimeString(at)).toBe("09:00");
    expect(at.getTime()).toBeGreaterThan(lateEvening.getTime() + 90 * MIN);
  });

  it("недавно вышедший аккаунт этого же ролика сдвигает нового (добавление аккаунта не выпускает его залпом)", () => {
    const anchors = new Map([["INSTAGRAM", new Date(base.getTime() - 10 * MIN)]]);
    const plan = planStagger({ fresh: [IG_ARVAN], base, window: WINDOW, anchors, random: () => 0 });
    expect(plan.get("INSTAGRAM:acc-arvan")!.getTime()).toBeGreaterThanOrEqual(base.getTime() + 90 * MIN);
  });

  it("intoPublishWindow: раньше окна — на начало того же дня, внутри окна не трогает", () => {
    const early = new Date("2026-12-15T01:00:00Z"); // 06:00 Душанбе
    expect(dushanbeTimeString(intoPublishWindow(early, WINDOW))).toBe("09:00");
    expect(intoPublishWindow(base, WINDOW).getTime()).toBe(base.getTime());
  });
});

describe("finalStatusOf / nextReleaseAt — ждущие адреса", () => {
  const waiting = (releaseAt: string): ResultsMap[string] => ({
    state: "WAITING", error: null, note: null, postId: null, url: null, retriable: false, attempts: 0, startedAt: null, finishedAt: null, releaseAt,
  });
  const published: ResultsMap[string] = { ...waiting("x"), state: "PUBLISHED", releaseAt: null };

  it("пока есть ждущий адрес, ролик не завершён", () => {
    expect(finalStatusOf(["INSTAGRAM", "INSTAGRAM:a"], { INSTAGRAM: published, "INSTAGRAM:a": waiting("2026-12-15T10:00:00Z") })).toBe("SCHEDULED");
    expect(finalStatusOf(["INSTAGRAM", "INSTAGRAM:a"], { INSTAGRAM: published, "INSTAGRAM:a": published })).toBe("DONE");
  });

  it("nextReleaseAt берёт ближайший час", () => {
    const next = nextReleaseAt(["a", "b"], { a: waiting("2026-12-15T12:00:00Z"), b: waiting("2026-12-15T10:00:00Z") });
    expect(next.toISOString()).toBe("2026-12-15T10:00:00.000Z");
  });
});

describe("metaPauseReasonOf — когда аккаунту нужна пауза", () => {
  it("368 и 190 — пауза; обычная ошибка — нет", () => {
    expect(metaPauseReasonOf({ error: "x", graphError: { step: "publish", status: 400, code: 368 } })?.code).toBe(368);
    expect(metaPauseReasonOf({ error: "x", graphError: { step: "create", status: 400, code: 190 } })?.code).toBe(190);
    expect(metaPauseReasonOf({ error: "Media could not be fetched", graphError: { step: "create", status: 400, code: 2207052 } })).toBeNull();
    expect(metaPauseReasonOf({ error: "Your account was flagged for spam" })).not.toBeNull();
  });
});

// ───────────────────────────── весь путь: публикация с отложенным адресом ─────────────────────────────

describe("публикация на два аккаунта Instagram со сдвигом", () => {
  it("первый выходит сразу, второй ждёт; тик в срок выпускает его, повторный тик не дублирует", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok", TELEGRAM: "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN] });
    await runSocialVideoPublish(row.id);

    const afterFirst = await getSocialVideo(row.id);
    expect(afterFirst.results.INSTAGRAM.state).toBe("PUBLISHED");
    expect(afterFirst.results["INSTAGRAM:acc-arvan"].state).toBe("WAITING");
    const releaseAt = new Date(afterFirst.results["INSTAGRAM:acc-arvan"].releaseAt!);
    expect(releaseAt.getTime() - Date.now()).toBeGreaterThan(80 * MIN);
    // Ролик не «опубликован» и не «ошибка»: стоит в расписании на час второго аккаунта.
    expect(afterFirst.status).toBe("SCHEDULED");
    expect(new Date(afterFirst.scheduledAt!).getTime()).toBe(releaseAt.getTime());
    expect(publishedKeysOfCalls()).toEqual(["INSTAGRAM"]);

    // Тик до срока ничего не делает.
    expect((await runSocialVideoScheduleTick()).started).toBe(0);
    expect(publishedKeysOfCalls()).toEqual(["INSTAGRAM"]);

    // Тик в срок выпускает второй адрес; первый не публикуется повторно.
    await makeDue(row.id);
    const tick = await runSocialVideoScheduleTick();
    expect(tick.started).toBeGreaterThanOrEqual(1);
    await runSocialVideoPublish(row.id);
    const done = await getSocialVideo(row.id);
    expect(done.status).toBe("DONE");
    expect(done.results["INSTAGRAM:acc-arvan"].state).toBe("PUBLISHED");
    expect(publishedKeysOfCalls()).toEqual(["INSTAGRAM", "INSTAGRAM:acc-arvan"]);

    // Ещё тики и ещё заходы — ничего нового.
    await runSocialVideoScheduleTick();
    await runSocialVideoPublish(row.id);
    expect(publishedKeysOfCalls()).toEqual(["INSTAGRAM", "INSTAGRAM:acc-arvan"]);
  });

  it("три аккаунта: два раза по кругу, каждый выходит один раз", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok", "INSTAGRAM:acc-third": "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN, IG_THIRD] });
    await runSocialVideoPublish(row.id);
    for (let i = 0; i < 3; i++) {
      const cur = await getSocialVideo(row.id);
      if (cur.status !== "SCHEDULED") break;
      await makeDue(row.id);
      await runSocialVideoScheduleTick();
      await runSocialVideoPublish(row.id);
    }
    const done = await getSocialVideo(row.id);
    expect(done.status).toBe("DONE");
    expect(publishedKeysOfCalls().sort()).toEqual(["INSTAGRAM", "INSTAGRAM:acc-arvan", "INSTAGRAM:acc-third"]);
  });

  it("после простоя созревшие адреса выходят по одному, а не залпом", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok", "INSTAGRAM:acc-third": "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN, IG_THIRD] });
    await runSocialVideoPublish(row.id);
    // Сервер «простоял»: оба ждущих адреса созрели одновременно.
    await makeDue(row.id);
    await runSocialVideoScheduleTick();
    await runSocialVideoPublish(row.id);
    expect(publishedKeysOfCalls()).toHaveLength(2); // первый + только один из созревших
    const mid = await getSocialVideo(row.id);
    const stillWaiting = Object.values(mid.results).filter((r) => r.state === "WAITING");
    expect(stillWaiting).toHaveLength(1);
    expect(new Date(stillWaiting[0].releaseAt!).getTime() - Date.now()).toBeGreaterThan(80 * MIN);
    expect(mid.status).toBe("SCHEDULED");
  });

  it("снятие поста из соцсетей отменяет ожидание остальных аккаунтов", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN] });
    await runSocialVideoPublish(row.id);
    const cancelled = await unscheduleSocialVideo(row.id);
    expect(cancelled.results["INSTAGRAM:acc-arvan"].state).toBe("SKIPPED");
  });

  it("один Instagram и Telegram — ничего не откладывается", async () => {
    const row = await makeRow({ channels: ["INSTAGRAM", "TELEGRAM"] });
    planTargets({ INSTAGRAM: "ok", TELEGRAM: "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, TG] });
    await runSocialVideoPublish(row.id);
    const item = await getSocialVideo(row.id);
    expect(Object.values(item.results).some((r) => r.state === "WAITING")).toBe(false);
  });

  it("«Отменить ожидание»: вышедшее остаётся, ждущее пропущено; «Повторить» выпускает его снова со сдвигом", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN] });
    await runSocialVideoPublish(row.id);
    const cancelled = await unscheduleSocialVideo(row.id);
    expect(cancelled.status).toBe("PARTIAL");
    expect(cancelled.results.INSTAGRAM.state).toBe("PUBLISHED");
    expect(cancelled.results["INSTAGRAM:acc-arvan"].state).toBe("SKIPPED");
    // Пока ждали, тик ничего не запускает.
    expect((await runSocialVideoScheduleTick()).started).toBe(0);
    await retrySocialVideo(row.id);
    const retried = await getSocialVideo(row.id);
    // Только что вышел первый аккаунт — второй снова получает сдвиг, а не уходит залпом.
    expect(retried.results["INSTAGRAM:acc-arvan"].state).toBe("WAITING");
    expect(publishedKeysOfCalls()).toEqual(["INSTAGRAM"]);
  });

  it("ролик, частично вышедший и ждущий, нельзя опубликовать вторым нажатием", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN] });
    await runSocialVideoPublish(row.id);
    await expect(publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN, IG_ARVAN] })).rejects.toBeInstanceOf(SocialVideoError);
    expect(publishedKeysOfCalls()).toEqual(["INSTAGRAM"]);
  });
});

// ───────────────────────────── потолок ─────────────────────────────

describe("потолок свободных роликов на аккаунт в сутки", () => {
  async function publishedToday(count: number, key = "INSTAGRAM:acc-arvan") {
    for (let i = 0; i < count; i++) {
      await makeRow({
        status: "DONE",
        channelResults: { [key]: { state: "PUBLISHED", error: null, note: null, postId: "p", url: null, retriable: false, attempts: 1, startedAt: null, finishedAt: new Date().toISOString() } },
      });
    }
  }

  it("после трёх вышедших сегодня четвёртый в этот аккаунт не уходит; другой аккаунт работает", async () => {
    await publishedToday(3);
    const row = await makeRow();
    planTargets({ INSTAGRAM: "ok", "INSTAGRAM:acc-arvan": "ok" });
    await expect(publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_ARVAN] })).rejects.toThrow(/потолок/i);
    expect(mockedPublish).not.toHaveBeenCalled();
    // Другой аккаунт сети под потолок не попал.
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN] });
    await runSocialVideoPublish(row.id);
    expect((await getSocialVideo(row.id)).results.INSTAGRAM.state).toBe("PUBLISHED");
  });

  it("запланированный и отложенный адрес упирается в потолок в момент выхода, а не раньше; рубильник выключает проверку", async () => {
    await publishedToday(3);
    const row = await makeRow();
    planTargets({ "INSTAGRAM:acc-arvan": "ok" });
    // Запланировать можно — проверка будет в момент выхода.
    await publishSocialVideo(row.id, { mode: "SCHEDULE", scheduledAt: new Date(Date.now() + 3 * 60 * MIN).toISOString(), destinations: [IG_ARVAN], acceptSlotConflict: true });
    await prisma.socialVideoPost.update({ where: { id: row.id }, data: { scheduledAt: new Date(Date.now() - MIN) } });
    await runSocialVideoScheduleTick();
    await runSocialVideoPublish(row.id);
    const failed = await getSocialVideo(row.id);
    expect(failed.results["INSTAGRAM:acc-arvan"].state).toBe("FAILED");
    expect(failed.results["INSTAGRAM:acc-arvan"].error).toMatch(/потолок/i);
    expect(mockedPublish).not.toHaveBeenCalled();

    await saveSafetySettings({ capEnabled: false });
    const row2 = await makeRow();
    await publishSocialVideo(row2.id, { mode: "NOW", destinations: [IG_ARVAN] });
    await runSocialVideoPublish(row2.id);
    expect((await getSocialVideo(row2.id)).results["INSTAGRAM:acc-arvan"].state).toBe("PUBLISHED");
  });
});

// ───────────────────────────── автопауза аккаунта ─────────────────────────────

describe("автопауза одного аккаунта после отказа Meta", () => {
  it("код 368 ставит на паузу только этот аккаунт; остальные идут; повтор в паузу не стучится в Meta", async () => {
    const row = await makeRow();
    planTargets({
      INSTAGRAM: "ok",
      "INSTAGRAM:acc-arvan": { channel: "INSTAGRAM", ok: false, error: "Action blocked", graphError: { step: "publish", status: 400, code: 368 } },
    });
    // Порядок: оба сразу (сдвиг обходим — запускаем второй отдельным заходом через тик).
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_ARVAN] });
    await runSocialVideoPublish(row.id);
    const failed = await getSocialVideo(row.id);
    expect(failed.results["INSTAGRAM:acc-arvan"].state).toBe("FAILED");
    expect(failed.results["INSTAGRAM:acc-arvan"].error).toMatch(/пауз/i);
    const safety = await loadSafetySettings();
    expect(Object.keys(safety.pauses)).toEqual(["INSTAGRAM:acc-arvan"]);

    // Повтор в аккаунт на паузе отклоняется до обращения к Meta.
    mockedPublish.mockClear();
    await expect(retrySocialVideo(row.id)).rejects.toThrow(/пауз/i);
    expect(mockedPublish).not.toHaveBeenCalled();

    // Основной аккаунт продолжает работать.
    const other = await makeRow();
    await publishSocialVideo(other.id, { mode: "NOW", destinations: [IG_MAIN] });
    await runSocialVideoPublish(other.id);
    expect((await getSocialVideo(other.id)).results.INSTAGRAM.state).toBe("PUBLISHED");

    // Снятие паузы вручную возвращает аккаунт.
    expect(await resumeAccount("INSTAGRAM:acc-arvan")).toBe(true);
    expect(Object.keys((await loadSafetySettings()).pauses)).toEqual([]);
  });

  it("обычная ошибка (не 368/190) паузы не ставит", async () => {
    const row = await makeRow();
    planTargets({ INSTAGRAM: "Media could not be fetched" });
    await publishSocialVideo(row.id, { mode: "NOW", destinations: [IG_MAIN] });
    await runSocialVideoPublish(row.id);
    expect(Object.keys((await loadSafetySettings()).pauses)).toEqual([]);
  });
});

// ───────────────────────────── наборы адресов ─────────────────────────────

describe("наборы адресов", () => {
  const withTelegram: SocialVideoChannelInfo[] = READY_MULTI;

  it("по умолчанию: Royal Home — основные аккаунты подключённых сетей, Arvan — только аккаунты с Arvan в названии", () => {
    const [royal, arvan] = defaultDestinationSets(withTelegram);
    expect(royal.destinations.map((d) => `${d.channel}:${d.accountId ?? ""}`)).toEqual([
      "INSTAGRAM:",
      "FACEBOOK:",
      "YOUTUBE:",
      "TIKTOK:",
      "TELEGRAM:",
      "THREADS:",
    ]);
    expect(arvan.destinations).toEqual([{ channel: "INSTAGRAM", accountId: "acc-arvan" }]);
    expect(arvan.hint).toBeNull();
  });

  it("нет аккаунта Arvan — набор пустой с подсказкой, ничего не выдумываем", () => {
    const noArvan = READY_MULTI.map((i) => (i.channel === "INSTAGRAM" ? { ...i, accounts: i.accounts.filter((a) => a.label !== "Arvan") } : i));
    const arvan = defaultDestinationSets(noArvan)[1];
    expect(arvan.destinations).toEqual([]);
    expect(arvan.hint).toMatch(/Arvan/);
  });

  it("аккаунт на паузе остаётся в наборе (пауза временная)", () => {
    const paused = READY_MULTI.map((i) =>
      i.channel === "INSTAGRAM" ? { ...i, accounts: i.accounts.map((a) => (a.id === "acc-arvan" ? { ...a, ready: false, problem: "пауза", pausedUntil: "2026-12-16T10:00:00Z" } : a)) } : i
    );
    expect(defaultDestinationSets(paused)[1].destinations).toEqual([{ channel: "INSTAGRAM", accountId: "acc-arvan" }]);
    const kept = resolveDestinationSets(paused, [{ id: "x", name: "Мой", destinations: [IG_ARVAN] }]);
    expect(kept[0].destinations).toEqual([IG_ARVAN]);
  });

  it("сохранённые наборы отбрасывают отключённые аккаунты", () => {
    const sets = resolveDestinationSets(READY_MULTI, [
      { id: "x", name: "Мой", destinations: [IG_ARVAN, { channel: "INSTAGRAM", accountId: "gone" }] },
    ]);
    expect(sets[0].destinations).toEqual([IG_ARVAN]);
  });

  it("наборы сохраняются в настройках и возвращаются к умолчанию", async () => {
    await saveSafetySettings({ sets: [{ id: "x", name: "Мой набор", destinations: [IG_ARVAN] }], capPerAccount: 5 });
    const saved = await loadSafetySettings();
    expect(saved.storedSets?.[0].name).toBe("Мой набор");
    expect(saved.capPerAccount).toBe(5);
    await saveSafetySettings({ sets: null, capPerAccount: 3 });
    expect((await loadSafetySettings()).storedSets).toBeNull();
  });
});
