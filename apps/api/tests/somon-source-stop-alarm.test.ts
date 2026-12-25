import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signAccessToken } from "../src/auth/jwt.js";
import { prisma } from "../src/db.js";
import { checkCronHeartbeats, cronAlarmTag, scheduleTracked } from "../src/lib/cronHeartbeat.js";
import { paydoIncrementalFailure, somonIncrementalFailure } from "../src/lib/market/crawlOutcome.js";
import { runSomonIncremental } from "../src/lib/market/somonIncremental.js";
import { loadStaleSources, staleDataNote, staleSourceText } from "../src/lib/market/sourceFreshness.js";
import { claimSomonRequest, recordSomonResponse } from "../src/lib/somonLeads/sourceBudgetStore.js";
import { alarmSomonStopped, SOMON_SETTINGS_URL, SOMON_STOP_ALARM_PREFIX } from "../src/lib/somonLeads/sourceStop.js";
import { grantElevation, revokeElevation } from "../src/lib/stepUp.js";
import { marketRouter } from "../src/routes/market.js";
import { settingsSomonRouter } from "../src/routes/settingsSomon.js";
import { catalogRaw } from "./helpers/somonPage.js";

/**
 * SOMON ОСТАНОВИЛСЯ, И ВЛАДЕЛЕЦ УЗНАЛ (25.12.2026, №19). Живой случай: сбор объявлений стоял с 14.11, заявки были
 * выключены, сторож тишины молчал, пульс инкремента каждые 15 минут писал «ок».
 */
const app = express(); app.use(express.json()); app.use("/settings/somon", settingsSomonRouter); app.use("/market", marketRouter);
const adminId = randomUUID();
const RUN = `${Date.now()}`;
let token = "";
let old: Awaited<ReturnType<typeof prisma.somonMonitor.findUnique>> = null;
const alarms = () => prisma.pendingDirectorAlert.findMany({ where: { tag: { startsWith: SOMON_STOP_ALARM_PREFIX } }, orderBy: { createdAt: "asc" } });
const reset = (over: object = {}) => prisma.somonMonitor.upsert({
  where: { id: "singleton" },
  create: { id: "singleton", ...over },
  update: { enabled: false, sourceStopped: false, sourceResumedAt: null, sourceStoppedAt: null, sourceStopReason: null, sourceFailures: 0, sourceLastFailureAt: null, blockedUntil: null, requestLeaseToken: null, requestLeaseUntil: null, ...over },
});
const DAY_START = new Date("2026-12-19T00:00:10Z");

beforeAll(async () => {
  vi.stubEnv("MARKET_CRAWL_ENABLED", "1");
  old = await prisma.somonMonitor.findUnique({ where: { id: "singleton" } });
  await prisma.agent.create({ data: { id: adminId, fullName: "Stand admin", phone: `stop-admin-${adminId}`, role: "ADMIN" } });
  token = signAccessToken({ sub: adminId, role: "ADMIN" });
});
beforeEach(async () => {
  await reset();
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: SOMON_STOP_ALARM_PREFIX } } });
});
afterAll(async () => {
  revokeElevation(adminId);
  await prisma.pendingDirectorAlert.deleteMany({ where: { OR: [{ tag: { startsWith: SOMON_STOP_ALARM_PREFIX } }, { tag: cronAlarmTag("market-weekly-crawl") }] } });
  await prisma.cronHeartbeat.deleteMany({ where: { name: "market-weekly-crawl" } });
  await prisma.marketListing.deleteMany({ where: { sourceId: { startsWith: `stale-${RUN}` } } });
  await prisma.somonMonitor.deleteMany({ where: { id: "singleton" } });
  if (old) await prisma.somonMonitor.create({ data: old });
  await prisma.auditLog.deleteMany({ where: { agentId: adminId } });
  await prisma.agent.delete({ where: { id: adminId } });
  vi.unstubAllEnvs();
});

describe("Остановка общего источника = одна срочная тревога", () => {
  it("403 при выключенных заявках и включённом сборе рынка: тревога сразу, с причиной и дорогой в Настройки; поздний второй отказ не повторяет", async () => {
    const t = await claimSomonRequest(DAY_START, 10_000, { background: true });
    await recordSomonResponse(t!, 403, DAY_START);
    const [row, ...rest] = await alarms();
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({ urgent: true, level: "CRITICAL", url: SOMON_SETTINGS_URL, title: "Сбор объявлений Somon остановился" });
    expect(row.body).toContain("403");
    expect(row.body).toContain("Настройки");
    expect(row.body).toMatch(/Somon\.tj»\.$/); // влезла целиком, предел двери 220 знаков
    // Остановка сама не снимается, и поздний ответ другого запроса вторую тревогу не ставит.
    await recordSomonResponse(t!, 403, new Date(DAY_START.getTime() + 60_000));
    await alarmSomonStopped();
    expect(await alarms()).toHaveLength(1);
    expect(await prisma.somonMonitor.findUnique({ where: { id: "singleton" } })).toMatchObject({ sourceStopped: true, sourceStoppedAt: DAY_START });
  });

  it("пять сбоев подряд: тревога на пятом, не раньше", async () => {
    let now = DAY_START;
    for (let i = 1; i <= 5; i++) {
      const t = await claimSomonRequest(now, 10_000, { background: true });
      await recordSomonResponse(t!, 503, now);
      expect(await alarms()).toHaveLength(i === 5 ? 1 : 0);
      const state = await prisma.somonMonitor.findUniqueOrThrow({ where: { id: "singleton" } });
      now = new Date(Math.ceil((state.blockedUntil!.getTime() + 5_000) / 60_000) * 60_000 + 10_000);
    }
    const [row] = await alarms();
    expect(row.body).toContain("Пять сбоев подряд");
    expect(row.body).toMatch(/Somon\.tj»\.$/);
  });

  it("сбор рынка и заявки выключены: остановка никому не мешает, тревоги нет; включены только заявки: есть", async () => {
    vi.stubEnv("MARKET_CRAWL_ENABLED", "0");
    try {
      const t = await claimSomonRequest(DAY_START, 10_000, { background: true });
      await recordSomonResponse(t!, 403, DAY_START);
      expect(await alarms()).toHaveLength(0);
      await prisma.somonMonitor.update({ where: { id: "singleton" }, data: { enabled: true } });
      await alarmSomonStopped();
      expect((await alarms())[0]?.body).toContain("Заявки собственников не приходят");
    } finally { vi.stubEnv("MARKET_CRAWL_ENABLED", "1"); }
  });

  it("человек снял остановку: тревога закрывается молча; новая остановка звонит снова", async () => {
    const t = await claimSomonRequest(DAY_START, 10_000, { background: true });
    await recordSomonResponse(t!, 403, DAY_START);
    grantElevation(adminId);
    const res = await request(app).post("/settings/somon/source/recover").set("Authorization", `Bearer ${token}`).send({ checked: true });
    expect(res.status).toBe(200);
    expect(await prisma.somonMonitor.findUnique({ where: { id: "singleton" } })).toMatchObject({ sourceStopped: false, sourceStoppedAt: null, sourceStopReason: null });
    expect((await alarms())[0]).toMatchObject({ deliveredVia: "resolved" });
    const later = new Date(DAY_START.getTime() + 86_400_000);
    await reset();
    const t2 = await claimSomonRequest(later, 10_000, { background: true });
    await recordSomonResponse(t2!, 403, later);
    expect(await alarms()).toHaveLength(2);
  });

  it("недельный обход упал из-за остановки: сторож пульса вторую тревогу о том же не шлёт, без остановки шлёт", async () => {
    const task = scheduleTracked("market-weekly-crawl", "45 2 * * 0", () => {});
    try {
      await reset({ sourceStopped: true, sourceStoppedAt: DAY_START });
      const pulse = { lastRunAt: new Date(Date.now() - 3_600_000), lastOkAt: new Date(Date.now() - 40 * 86_400_000), lastError: "source_stopped", lastFailedAt: new Date(Date.now() - 3_600_000), alertedAt: null };
      await prisma.cronHeartbeat.upsert({ where: { name: "market-weekly-crawl" }, update: pulse, create: { name: "market-weekly-crawl", expr: "45 2 * * 0", ...pulse } });
      const own = () => prisma.pendingDirectorAlert.findMany({ where: { tag: cronAlarmTag("market-weekly-crawl") } });
      await checkCronHeartbeats();
      expect(await own()).toHaveLength(0);
      // Человек снял остановку: падение до этой минуты уже история (25.12.2026, ревью), следующее звонит само.
      grantElevation(adminId);
      expect((await request(app).post("/settings/somon/source/recover").set("Authorization", `Bearer ${token}`).send({ checked: true })).status).toBe(200);
      await checkCronHeartbeats();
      expect(await own()).toHaveLength(0);
      await prisma.cronHeartbeat.update({ where: { name: "market-weekly-crawl" }, data: { lastFailedAt: new Date(Date.now() + 1000) } });
      await checkCronHeartbeats();
      const [row] = await own();
      expect(row.body).toContain("полный сбор объявлений Somon");
      expect(row.body).toContain("Цены рынка");
    } finally { await task.destroy(); }
  });
});

describe("Сбор не удался: пульс не говорит «ок»", () => {
  it("источник остановлен: инкремент пропущен, и это не успех; замок занят при живом источнике: не сбой", async () => {
    await reset({ sourceStopped: true, sourceStoppedAt: DAY_START });
    const stats = await runSomonIncremental({ pause: async () => {} });
    expect(stats).toBeNull();
    expect(somonIncrementalFailure(stats, true)).toContain("остановлен");
    expect(somonIncrementalFailure(null, false)).toBeNull();
  });
  it("раздел оборвался отказом: сбой; предел страниц, время, заявки пишут сами, дошли до известных: успех", () => {
    const section = (stopReason?: string) => ({ sections: [{ section: "Дома", pages: 1, saved: 0, foreignSkipped: 0, stopReason }] }) as never;
    for (const r of ["forbidden", "rate_limited", "source_stopped", "layout_changed", "unavailable", "save_failed"]) expect(somonIncrementalFailure(section(r), false), r).toContain(r);
    for (const r of [undefined, "skipped_monitor", "deadline"]) expect(somonIncrementalFailure(section(r), false)).toBeNull();
    for (const r of ["paydo_blocked", "failed", "page_failed", "empty_page"]) expect(paydoIncrementalFailure(section(r)), r).toContain(r);
    for (const r of [undefined, "caught_up", "deadline", "lock_lost"]) expect(paydoIncrementalFailure(section(r))).toBeNull();
    expect(paydoIncrementalFailure(null)).toBeNull();
  });
  it("тики рынка смотрят на итог сбора", () => {
    const src = readFileSync(new URL("../src/cron.ts", import.meta.url), "utf8");
    const tick = (name: string) => { const from = src.indexOf(`"${name}"`); return src.slice(from, src.indexOf("scheduleTracked(", from)); };
    expect(tick("market-somon-incremental")).toMatch(/somonIncrementalFailure\(stats, stopped\)[\s\S]*markCronTickFailed[\s\S]*alarmSomonStopped/);
    expect(tick("market-paydo-incremental")).toMatch(/cronSkipped\("off"[\s\S]*cronSkipped\("hours"[\s\S]*await runPaydoIncremental\(\)[\s\S]*if \(!stats\) return cronSkipped\("hours"[\s\S]*paydoIncrementalFailure\(stats\)[\s\S]*markCronTickFailed/);
    for (const name of ["market-weekly-crawl", "market-paydo-daily"]) expect(tick(name), name).toMatch(/if \(!result\) markCronTickFailed/);
  });
});

describe("Старые данные подписаны", () => {
  it("два дня без объявлений площадки: дата в ответе экрана и в словах для Шабнам; свежие: подписи нет", async () => {
    const seen = new Date();
    await prisma.marketListing.create({ data: { source: "somon.tj", sourceId: `stale-${RUN}`, sourceUrl: "https://somon.tj/adv/x", dealType: "SALE", propertyType: "APARTMENT", city: "Душанбе", price: 1, currency: "TJS", title: "t", lastSeenAt: seen, raw: catalogRaw({}) } });
    expect((await loadStaleSources(seen)).some((s) => s.source === "somon.tj")).toBe(false);
    expect((await loadStaleSources(new Date(seen.getTime() + 47 * 3_600_000))).some((s) => s.source === "somon.tj")).toBe(false);
    const later = new Date(seen.getTime() + 49 * 3_600_000);
    const stale = (await loadStaleSources(later)).find((s) => s.source === "somon.tj")!;
    expect(new Date(stale.lastSeenAt).getTime()).toBeGreaterThanOrEqual(seen.getTime());
    expect(staleSourceText({ source: "somon.tj", lastSeenAt: "2026-11-13T20:00:00Z" })).toBe("данные Somon от 14.11.2026"); // по Душанбе
    expect((await staleDataNote(later)).staleData).toContain("данные Somon от");
    const res = await request(app).get("/market/segments").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.staleSources)).toBe(true);
  });
  it("все рыночные инструменты Шабнам несут подпись", () => {
    const read = (f: string) => readFileSync(new URL(`../src/ai/assistant/tools/${f}`, import.meta.url), "utf8");
    expect(read("marketTools.ts").match(/staleDataNote\(\)/g)).toHaveLength(2);
    expect(read("shabnamBrainTools.ts").match(/staleDataNote\(\)/g)).toHaveLength(2);
  });
});
