import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/db.js";
import { latestJobsBySubject } from "../src/jobs/jobHistory.js";
import { videoHandoffPublishJob } from "../src/jobs/videoHandoffPublish.js";
import { loadPublishScheduleRules } from "../src/lib/publishScheduleRules.js";
import { listStuckBeforeSale } from "../src/lib/stuckBeforeSale.js";
import { closeManualFinalVideoWait, VIDEO_HANDOFF_PUBLISH_JOB_TYPE } from "../src/lib/videoHandoff.js";
import { deleteAgentsWithTraces } from "./helpers/cleanupAgents.js";
import { createTestAgent } from "./helpers/ownAgent.js";

/** Прошлое задания читают по предмету, а не по ключу: ключ у закончившегося снят (25.12.2026, №7). */
const TYPE = `test-history-${Date.now()}`;
const make = (propertyId: string, status: "PENDING" | "DONE" | "GIVEN_UP" | "SKIPPED", dedupeKey: string | null = null) =>
  prisma.backgroundJob.create({ data: { type: TYPE, payload: { propertyId }, maxAttempts: 1, status, dedupeKey, runAt: new Date(Date.now() + 86_400_000) } });
let property = "", district = "", agentId = "", autoPublish = false;
afterAll(async () => {
  await prisma.backgroundJob.deleteMany({ where: { OR: [{ type: TYPE }, { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, payload: { path: ["propertyId"], equals: property } }] } });
  if (property) await prisma.property.delete({ where: { id: property } });
  if (district) await prisma.district.delete({ where: { id: district } });
  if (agentId) await deleteAgentsWithTraces([agentId]);
});

describe("Публикация прежнего ролика, пропущенная за время замены", () => {
  const since = new Date(Date.now() - 3_600_000);
  const pending = () => prisma.backgroundJob.findFirst({ where: { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, status: "PENDING", payload: { path: ["propertyId"], equals: property } } });
  const reopen = (data: Record<string, unknown> = {}) => prisma.property.update({ where: { id: property }, data: { videoHandoffStatus: "SENT_TO_EDITOR", videoHandoffManualSince: since, ...data } as never });
  beforeAll(async () => {
    agentId = await createTestAgent(`История заданий ${TYPE}`);
    district = (await prisma.district.create({ data: { name: `Район ${TYPE}` } })).id;
    property = (await prisma.property.create({ data: { title: TYPE, type: "APARTMENT", rooms: 2, areaSqm: 50, price: 1, currency: "TJS", districtId: district, address: TYPE,
      condition: "GOOD", createdById: agentId, assignedAgentId: agentId, status: "EDITING", stageEnteredAt: new Date(Date.now() - 20 * 86_400_000), videoHandoffStatus: "SENT_TO_EDITOR", videoHandoffManualSince: since,
      photos: { create: [1, 2, 3, 4, 5].map((n) => ({ url: `/x/${TYPE}-${n}.jpg`, thumbUrl: `/x/${TYPE}-${n}-t.jpg` })) },
      videoHandoffFinalPath: "/private/x.mp4", videoHandoffReceivedAt: new Date(since.getTime() - 86_400_000) } as never })).id;
    autoPublish = (await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } })).autoPublishEnabled;
    await prisma.settings.update({ where: { id: "singleton" }, data: { autoPublishEnabled: true } });
  });
  beforeEach(async () => { await prisma.backgroundJob.deleteMany({ where: { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, payload: { path: ["propertyId"], equals: property } } }); });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(async () => { await prisma.settings.update({ where: { id: "singleton" }, data: { autoPublishEnabled: autoPublish } }); });

  it("старая брошенная замена (пропуск без отметки): в сети сама не уходит, видна в «Застряли до продажи»", async () => {
    await reopen({ videoHandoffPublishSkippedAt: null });
    await prisma.backgroundJob.create({ data: { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, payload: { propertyId: property }, status: "DONE", maxAttempts: 3, dedupeKey: null } });
    expect(await closeManualFinalVideoWait(property)).toBe(true);
    expect(await pending()).toBeNull();
    const item = (await listStuckBeforeSale({ limit: 200, ownerAgentId: agentId })).items.find((i) => i.propertyId === property);
    expect(item).toMatchObject({ kind: "NOT_PUBLISHED_ANYWHERE", reason: "ролик принят, но не вышел ни в одну сеть" });
  });

  it("задание само отметило пропуск: после отменённой замены ролик встаёт в слот расписания, а не «сейчас» среди ночи", async () => {
    await reopen({ videoHandoffPublishSkippedAt: null, scheduledPublishAt: since });
    await videoHandoffPublishJob.run({ propertyId: property });
    expect((await prisma.property.findUniqueOrThrow({ where: { id: property } })).videoHandoffPublishSkippedAt).not.toBeNull();
    // Замену снимает ночной сторож: 03:00 по Душанбе.
    const night = new Date(); night.setUTCHours(22, 0, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"], now: night });
    expect(await closeManualFinalVideoWait(property)).toBe(true);
    const job = await pending();
    const { rules } = await loadPublishScheduleRules();
    expect(job).not.toBeNull();
    const local = new Date(job!.runAt.getTime() + 5 * 3_600_000);
    const at = local.getUTCHours() * 60 + local.getUTCMinutes();
    expect(job!.runAt.getTime()).toBeGreaterThan(night.getTime());
    expect(rules.enabled).toBe(true);
    expect(at).toBeGreaterThanOrEqual(rules.windowStartMin);
    expect(at).toBeLessThanOrEqual(rules.windowEndMin);
    expect((await prisma.property.findUniqueOrThrow({ where: { id: property } })).scheduledPublishAt).toEqual(job!.runAt);
  });

  it("отметка прошлой замены новую не касается", async () => {
    await reopen({ videoHandoffPublishSkippedAt: new Date(since.getTime() - 86_400_000) });
    expect(await closeManualFinalVideoWait(property)).toBe(true);
    expect(await pending()).toBeNull();
  });
});

describe("latestJobsBySubject", () => {
  it("видит сдавшееся задание со снятым ключом; последнее важнее старого, живое важнее последнего", async () => {
    const [a, b, c, none] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await make(a, "GIVEN_UP");
    await make(b, "GIVEN_UP"); await make(b, "DONE");
    await make(c, "PENDING", `${TYPE}:${c}`); await make(c, "SKIPPED");
    const map = await latestJobsBySubject(TYPE, "propertyId", [a, b, c, none]);
    expect([a, b, c, none].map((id) => map.get(id)?.status)).toEqual(["GIVEN_UP", "DONE", "PENDING", undefined]);
    expect((await latestJobsBySubject(TYPE, "propertyId", [])).size).toBe(0);
  });

  it("сторож: нигде не ищут закончившееся задание по dedupeKey", () => {
    const root = fileURLToPath(new URL("../src", import.meta.url));
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) return f === "generated" ? [] : files(p);
      return p.endsWith(".ts") ? [p] : [];
    });
    const bad: string[] = [];
    for (const f of files(root)) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/backgroundJob\s*\.\s*(?:find\w+|count)\(\{[\s\S]{0,400}?\}\s*\)/g)) {
        if (/dedupeKey\s*:/.test(m[0].split(/select\s*:/)[0]) && /"(DONE|GIVEN_UP|SKIPPED)"/.test(m[0])) bad.push(f);
      }
    }
    // jobs/enqueue.ts подчищает строки, сделанные до 13.09.2026, когда ключ ещё не снимался.
    expect([...new Set(bad)].filter((f) => !f.replaceAll("\\", "/").endsWith("jobs/enqueue.ts"))).toEqual([]);
  });
});
