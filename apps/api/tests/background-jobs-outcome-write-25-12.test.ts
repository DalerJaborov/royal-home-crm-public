import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * СБОЙ ЗАПИСИ ИТОГА (25.12.2026, аудит часть 5, №18). База моргнула в момент «записать результат»: выполненное задание
 * считалось упавшим и делалось второй раз, а сбой записи отказа обрывал всю партию — соседи ждали пятнадцать минут.
 */
vi.setConfig({ testTimeout: 90_000 });
const hoisted = vi.hoisted(() => ({
  /** Сколько раз подряд база не примет итог по этому заданию. */
  fail: new Map<string, number>(),
  tried: new Map<string, number>(),
}));
vi.mock("../src/db.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/db.js")>();
  const model = new Proxy(real.prisma.backgroundJob, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (prop !== "update") return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      return async (args: { where: { id?: string }; data: { status?: string } }) => {
        const id = args.where.id ?? "";
        const left = hoisted.fail.get(id) ?? 0;
        if (args.data.status && left > 0) {
          hoisted.fail.set(id, left - 1);
          hoisted.tried.set(id, (hoisted.tried.get(id) ?? 0) + 1);
          throw new Error("connection reset by database");
        }
        return target.update(args as never);
      };
    },
  });
  const prisma = new Proxy(real.prisma, {
    get(target, prop) {
      if (prop === "backgroundJob") return model;
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { ...real, prisma };
});

const { prisma } = await import("../src/db.js");
const { registerJobHandler } = await import("../src/jobs/registry.js");
const { backgroundJobsProgressAt, effectiveJobTimeoutMs, longestBackgroundJobMs, runBackgroundJobsTick } = await import("../src/jobs/runner.js");
const { headOfQueueRunAt } = await import("./helpers/queueHead.js");

const TYPE = "test-outcome-write";
const runs: number[] = [];
registerJobHandler({
  type: TYPE,
  schema: z.object({ n: z.number(), boom: z.boolean().optional() }),
  backoff: () => 60_000,
  async run(p: { n: number; boom?: boolean }) { runs.push(p.n); if (p.boom) throw new Error("нарочный отказ"); },
  async onGiveUp() {},
});
const add = async (n: number, boom = false) =>
  (await prisma.backgroundJob.create({ data: { type: TYPE, payload: { n, boom }, maxAttempts: 5, dedupeKey: `${TYPE}:${n}`, runAt: new Date(headOfQueueRunAt().getTime() - 86_400_000 + n * 1_000) } })).id;
const row = (id: string) => prisma.backgroundJob.findUniqueOrThrow({ where: { id } });

beforeEach(() => { runs.length = 0; hoisted.fail.clear(); hoisted.tried.clear(); });
afterEach(async () => { hoisted.fail.clear(); await runBackgroundJobsTick(); await prisma.backgroundJob.deleteMany({ where: { type: TYPE } }); });
afterAll(async () => { await prisma.$disconnect(); });

describe("Сбой записи итога не обрывает партию и не повторяет сделанное", () => {
  it("база моргнула один раз: итог записан повтором, задание исполнено однажды", async () => {
    const id = await add(1);
    hoisted.fail.set(id, 1);
    await runBackgroundJobsTick();
    expect(runs).toEqual([1]);
    expect(await row(id)).toMatchObject({ status: "DONE", dedupeKey: null, attempts: 0 });
  });

  it("база не ответила вовсе: соседи партии исполнены, сделанное второй раз не делается, итог дописывает следующий тик", async () => {
    const first = await add(1);
    const second = await add(2);
    hoisted.fail.set(first, 3);
    await runBackgroundJobsTick();
    expect(hoisted.tried.get(first)).toBe(3);
    expect(runs).toEqual([1, 2]);
    expect((await row(first)).status).toBe("RUNNING");
    expect((await row(second)).status).toBe("DONE");
    // Даже если строку уже считают зависшей, работа не повторяется.
    await prisma.$executeRaw`UPDATE "BackgroundJob" SET "lockedAt" = now() - interval '20 minutes' WHERE id = ${first}`;
    await runBackgroundJobsTick();
    expect(runs).toEqual([1, 2]);
    expect(await row(first)).toMatchObject({ status: "DONE", dedupeKey: null });
  });

  it("пока итог ждал записи, содержимое задания сменилось: новое не закрывается невыполненным, а исполняется", async () => {
    const id = await add(1);
    hoisted.fail.set(id, 3);
    await runBackgroundJobsTick();
    expect(runs).toEqual([1]);
    await prisma.backgroundJob.updateMany({ where: { id }, data: { payload: { n: 7, boom: false } } });
    await runBackgroundJobsTick();
    await runBackgroundJobsTick();
    expect(runs).toEqual([1, 7]);
    expect((await row(id)).status).toBe("DONE");
  });

  it("не записался отказ: партия продолжается, задание подберут как зависшее", async () => {
    const bad = await add(1, true);
    const good = await add(2);
    hoisted.fail.set(bad, 3);
    await runBackgroundJobsTick();
    expect(runs).toEqual([1, 2]);
    expect((await row(good)).status).toBe("DONE");
    expect((await row(bad)).status).toBe("RUNNING");
  });
});

describe("Когда очередь заданий считается зависшей", () => {
  it("предел не меньше самого долгого своего задания, и каждое взятое задание двигает отметку", async () => {
    await import("../src/jobs/handlers.js"); // как в worker: полный список своих заданий
    expect(longestBackgroundJobMs()).toBeGreaterThanOrEqual(effectiveJobTimeoutMs(TYPE));
    const before = Date.now();
    await add(1);
    await runBackgroundJobsTick();
    expect(backgroundJobsProgressAt()).toBeGreaterThanOrEqual(before);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(new URL("../src/cron.ts", import.meta.url), "utf8")).toMatch(/hangAlarmMs: longestBackgroundJobMs\(\) \+ 5 \* 60_000, progressAt: backgroundJobsProgressAt/);
  });
});
