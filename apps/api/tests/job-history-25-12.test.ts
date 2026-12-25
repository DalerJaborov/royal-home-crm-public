import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { latestJobsBySubject } from "../src/jobs/jobHistory.js";
import { closeManualFinalVideoWait, VIDEO_HANDOFF_PUBLISH_JOB_TYPE } from "../src/lib/videoHandoff.js";
import { deleteAgentsWithTraces } from "./helpers/cleanupAgents.js";
import { createTestAgent } from "./helpers/ownAgent.js";

/** Прошлое задания читают по предмету, а не по ключу: ключ у закончившегося снят (25.12.2026, №7). */
const TYPE = `test-history-${Date.now()}`;
const make = (propertyId: string, status: "PENDING" | "DONE" | "GIVEN_UP" | "SKIPPED", dedupeKey: string | null = null) =>
  prisma.backgroundJob.create({ data: { type: TYPE, payload: { propertyId }, maxAttempts: 1, status, dedupeKey, runAt: new Date(Date.now() + 86_400_000) } });
let property = "", district = "", agentId = "";
afterAll(async () => {
  await prisma.backgroundJob.deleteMany({ where: { OR: [{ type: TYPE }, { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, payload: { path: ["propertyId"], equals: property } }] } });
  if (property) await prisma.property.delete({ where: { id: property } });
  if (district) await prisma.district.delete({ where: { id: district } });
  if (agentId) await deleteAgentsWithTraces([agentId]);
});

describe("Публикация прежнего ролика, пропущенная за время замены", () => {
  it("задание отработало вхолостую, ключ снят: после отменённой замены публикация ставится заново", async () => {
    agentId = await createTestAgent(`История заданий ${TYPE}`);
    district = (await prisma.district.create({ data: { name: `Район ${TYPE}` } })).id;
    const since = new Date(Date.now() - 3_600_000);
    property = (await prisma.property.create({ data: { title: TYPE, type: "APARTMENT", rooms: 2, areaSqm: 50, price: 1, currency: "TJS", districtId: district, address: TYPE,
      condition: "GOOD", createdById: agentId, assignedAgentId: agentId, status: "EDITING", videoHandoffStatus: "SENT_TO_EDITOR", videoHandoffManualSince: since,
      videoHandoffFinalPath: "/private/x.mp4", videoHandoffReceivedAt: new Date(since.getTime() - 86_400_000) } as never })).id;
    const publish = (status: string) => prisma.backgroundJob.count({ where: { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, status: status as never, payload: { path: ["propertyId"], equals: property } } });
    await prisma.backgroundJob.create({ data: { type: VIDEO_HANDOFF_PUBLISH_JOB_TYPE, payload: { propertyId: property }, status: "DONE", maxAttempts: 3, dedupeKey: null } });
    expect(await closeManualFinalVideoWait(property)).toBe(true);
    expect(await publish("PENDING")).toBe(1);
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
