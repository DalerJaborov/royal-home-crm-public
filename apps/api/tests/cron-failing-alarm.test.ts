import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { checkCronHeartbeats, CRON_SUMMARY_ALARM_TAG, CRON_SUMMARY_NEW_ALARM_TAG, cronAlarmTag, scheduleTracked } from "../src/lib/cronHeartbeat.js";
import { CRON_PLAIN_NAMES, cronPlainText } from "../src/lib/cronPlainText.js";

/**
 * ЗАДАЧА ПАДАЕТ КАЖДЫЙ РАЗ, А ТРЕВОГИ НЕТ (25.12.2026, аудит CRM часть 5, №4).
 *
 * Живой случай: полный сбор объявлений Somon последний раз удался 14.11, упал 19.12, и об этом не узнал никто: сторож
 * искал тики, которые молчат или не закончились, а этот честно запускался и честно падал.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
/** Упала только что: между запуском и проверкой не должно оказаться нового срока, иначе итог зависел бы от часа прогона. */
const JUST_NOW = () => ago(2 * 60_000);
const P = "test-failing-";
const tasks: Array<{ destroy: () => unknown }> = [];

function tick(name: string, expr: string): string {
  tasks.push(scheduleTracked(P + name, expr, () => {}));
  return P + name;
}
type Row = Partial<{ lastRunAt: Date; lastOkAt: Date | null; lastError: string | null; failingSince: Date | null; lastSkipReason: string | null; lastSkippedAt: Date | null; alertedAt: Date | null }>;
async function pulse(name: string, data: Row): Promise<void> {
  const base = { lastRunAt: null, lastOkAt: null, lastError: null, failingSince: null, lastSkipReason: null, lastSkippedAt: null, alertedAt: null };
  await prisma.cronHeartbeat.upsert({ where: { name }, update: { ...base, ...data }, create: { name, expr: "x", ...base, ...data } });
}
const alarms = (name: string) => prisma.pendingDirectorAlert.findMany({ where: { tag: cronAlarmTag(name) } });
const summaries = () => prisma.pendingDirectorAlert.findMany({ where: { tag: CRON_SUMMARY_ALARM_TAG } });

const daily = tick("daily", "0 3 * * *");
const often = tick("often", "*/15 * * * *");
const weekly = tick("weekly", "45 2 * * 0");
const weekdays = tick("weekdays", "0 9 * * 1-6");

async function clean(): Promise<void> {
  await prisma.pendingDirectorAlert.deleteMany({ where: { OR: [{ tag: { startsWith: `cron-silent:${P}` } }, { tag: { in: [CRON_SUMMARY_ALARM_TAG, CRON_SUMMARY_NEW_ALARM_TAG] } }] } });
  await prisma.cronHeartbeat.deleteMany({ where: { name: { startsWith: "test-" } } });
}
beforeEach(clean);
afterAll(async () => {
  await clean();
  await prisma.errorLog.deleteMany({ where: { message: { contains: P } } });
  for (const t of tasks) await t.destroy();
});

describe("Сторож пульса видит задачу, которая запускается и падает", () => {
  it("частая задача без успеха больше суток: одна срочная тревога словами, второй проход молчит, через сутки напоминание", async () => {
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "база ответила отказом" });
    await checkCronHeartbeats();
    const [row, ...rest] = await alarms(often);
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({ urgent: true, level: "CRITICAL", title: "Фоновая задача не работает" });
    expect(row.body).toContain("Не работает");
    expect(row.body).not.toContain("база ответила"); // внутренности в журнале, не у владельца

    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(1);

    // Прошли сутки, всё ещё падает.
    await prisma.cronHeartbeat.update({ where: { name: often }, data: { alertedAt: ago(25 * HOUR) } });
    await prisma.pendingDirectorAlert.updateMany({ where: { tag: cronAlarmTag(often) }, data: { createdAt: ago(25 * HOUR) } });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(2);
  });

  it("один сбой частой задачи тревогой не считается: успех был два часа назад", async () => {
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(2 * HOUR), lastError: "моргнуло" });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(0);
  });

  it("суточная: молчит до трёх пропущенных дней, потом говорит; успеха не было никогда — считаем от первого падения", async () => {
    await pulse(daily, { lastRunAt: JUST_NOW(), lastOkAt: ago(2 * DAY), lastError: "x" });
    await checkCronHeartbeats();
    expect(await alarms(daily)).toHaveLength(0);
    await pulse(daily, { lastRunAt: JUST_NOW(), lastOkAt: ago(3 * DAY + HOUR), lastError: "x" });
    await checkCronHeartbeats();
    expect(await alarms(daily)).toHaveLength(1);

    await clean();
    await pulse(daily, { lastRunAt: JUST_NOW(), lastOkAt: null, failingSince: ago(2 * DAY), lastError: "x" });
    await checkCronHeartbeats();
    expect(await alarms(daily)).toHaveLength(0);
    await pulse(daily, { lastRunAt: JUST_NOW(), lastOkAt: null, failingSince: ago(4 * DAY), lastError: "x" });
    await checkCronHeartbeats();
    expect((await alarms(daily))[0]?.body).toContain("ни одного успеха");
  });

  it("недельная упала один раз: тревога сразу, по тому же падению больше не звонит; «пн–сб» это не недельная", async () => {
    await pulse(weekly, { lastRunAt: JUST_NOW(), lastOkAt: ago(8 * DAY), lastError: "source_stopped, страниц 0" });
    await pulse(weekdays, { lastRunAt: JUST_NOW(), lastOkAt: ago(DAY + HOUR), lastError: "x" });
    await checkCronHeartbeats();
    expect(await alarms(weekly)).toHaveLength(1);
    expect(await alarms(weekdays)).toHaveLength(0);
    await prisma.cronHeartbeat.update({ where: { name: weekly }, data: { alertedAt: ago(60_000), lastRunAt: JUST_NOW() } });
    await prisma.pendingDirectorAlert.updateMany({ where: { tag: cronAlarmTag(weekly) }, data: { createdAt: ago(2 * DAY) } });
    await checkCronHeartbeats();
    expect(await alarms(weekly)).toHaveLength(1);
  });

  it("выключенный модуль и рестарт посреди выката падением не считаются", async () => {
    await pulse(often, { lastRunAt: ago(5 * DAY), lastOkAt: ago(6 * DAY), lastError: "старая ошибка", lastSkippedAt: ago(60_000), lastSkipReason: "module:x:off" });
    await pulse(daily, { lastRunAt: ago(60_000), lastOkAt: ago(DAY), lastError: null }); // начался, выкат оборвал минуту назад
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(0);
    expect(await alarms(daily)).toHaveLength(0);
  });

  it("починилась: тревога закрывается молча, колокольчик гаснет, «всё работает» никому не шлём", async () => {
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "x" });
    await checkCronHeartbeats();
    const director = await prisma.agent.create({ data: { fullName: "Директор пульса", phone: `+992940${String(Date.now()).slice(-6)}`, role: "DIRECTOR", passwordHash: "x" } });
    try {
      await prisma.notification.create({ data: { agentId: director.id, kind: "oversight", title: "t", body: "b", tag: cronAlarmTag(often) } });
      await prisma.cronHeartbeat.update({ where: { name: often }, data: { lastOkAt: new Date(Date.now() + 1000), lastError: null } });
      const before = await prisma.pendingDirectorAlert.count();
      await checkCronHeartbeats();
      expect(await prisma.pendingDirectorAlert.count()).toBe(before);
      const [row] = await alarms(often);
      expect(row.sentAt).not.toBeNull();
      expect(row.deliveredVia).toBe("resolved");
      expect(await prisma.notification.findFirst({ where: { agentId: director.id } })).toMatchObject({ read: true, retiredReason: "Снова работает" });
      expect((await prisma.cronHeartbeat.findUnique({ where: { name: often } }))?.alertedAt).toBeNull();
    } finally {
      await prisma.notification.deleteMany({ where: { agentId: director.id } });
      await prisma.agent.delete({ where: { id: director.id } });
    }
  });
});

describe("Первый проход после выкладки не заваливает директора", () => {
  it("пять давно упавших задач сразу: ровно одна сводная, повторный проход молчит, новичок ждёт следующей", async () => {
    const many = [1, 2, 3, 4, 5].map((n) => tick(`many-${n}`, "0 3 * * *"));
    for (const name of many) await pulse(name, { lastRunAt: JUST_NOW(), lastOkAt: ago(20 * DAY), lastError: "x" });
    const before = await prisma.pendingDirectorAlert.count();
    await checkCronHeartbeats();
    expect(await prisma.pendingDirectorAlert.count()).toBe(before + 1);
    const [sum] = await summaries();
    expect(sum).toMatchObject({ urgent: true, level: "CRITICAL", title: "Не работают фоновые задачи: 5" });
    expect(sum.body.length).toBeLessThanOrEqual(220);
    expect(sum.body).toContain("Настройки, Система");
    for (const name of many) expect(await alarms(name)).toHaveLength(0);

    await checkCronHeartbeats();
    // Через минуту упала ещё одна: не отдельный звонок, а строка в следующей сводной.
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "x" });
    await checkCronHeartbeats();
    expect(await prisma.pendingDirectorAlert.count()).toBe(before + 1);
    expect((await prisma.cronHeartbeat.findUnique({ where: { name: often } }))?.alertedAt).toBeNull();

    await prisma.pendingDirectorAlert.updateMany({ where: { tag: CRON_SUMMARY_ALARM_TAG }, data: { createdAt: ago(7 * HOUR) } });
    await checkCronHeartbeats();
    expect(await summaries()).toHaveLength(2);
    expect((await prisma.cronHeartbeat.findUnique({ where: { name: often } }))?.alertedAt).not.toBeNull();
    // Все починились: сводная закрывается тоже.
    await prisma.cronHeartbeat.updateMany({ where: { name: { startsWith: P } }, data: { lastOkAt: new Date(Date.now() + 1000), lastError: null } });
    await checkCronHeartbeats();
    expect((await summaries()).every((s) => s.deliveredVia === "resolved")).toBe(true);
  });
});

describe("Важное не ждёт следующей сводной", () => {
  it("сводная свежая, и встала доставка сообщений клиентам: своя тревога сразу, один раз, и названа она одна", async () => {
    const many = [1, 2, 3, 4].map((n) => tick(`old-${n}`, "0 3 * * *"));
    for (const name of many) await pulse(name, { lastRunAt: JUST_NOW(), lastOkAt: ago(20 * DAY), lastError: "x" });
    await checkCronHeartbeats();
    expect(await summaries()).toHaveLength(1);

    const important = "customer-outbox-jobs";
    const saved = await prisma.cronHeartbeat.findUnique({ where: { name: important } });
    tasks.push(scheduleTracked(important, "*/15 * * * *", () => {}));
    try {
      await pulse(important, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "x" });
      await checkCronHeartbeats();
      await checkCronHeartbeats();
      const fresh = await prisma.pendingDirectorAlert.findMany({ where: { tag: CRON_SUMMARY_NEW_ALARM_TAG } });
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({ urgent: true, title: "Перестало работать важное" });
      expect(fresh[0].body).toContain(cronPlainText(important).title);
      expect(await summaries()).toHaveLength(1);
      expect(await prisma.errorLog.count({ where: { message: { contains: `«${important}» запускается и падает` } } })).toBe(1);
    } finally {
      await prisma.cronHeartbeat.deleteMany({ where: { name: important } });
      if (saved) await prisma.cronHeartbeat.create({ data: saved });
      await prisma.errorLog.deleteMany({ where: { message: { contains: `«${important}»` } } });
    }
  });
});

describe("Начало поломки хранится у задачи", () => {
  it("первая ошибка подряд ставит failingSince, вторая не двигает, успех снимает", async () => {
    let fail = true;
    const name = P + "since";
    const task = scheduleTracked(name, "0 3 * * *", () => { if (fail) throw new Error("упал"); });
    tasks.push(task);
    const row = () => prisma.cronHeartbeat.findUnique({ where: { name } });
    const until = async (ok: (r: Awaited<ReturnType<typeof row>>) => boolean) => {
      for (let i = 0; i < 100; i++) { const r = await row(); if (ok(r)) return r; await new Promise((r2) => setTimeout(r2, 50)); }
      throw new Error("пульс не дошёл");
    };
    await task.execute();
    const first = await until((r) => !!r?.failingSince);
    await task.execute();
    await until((r) => r!.lastRunAt!.getTime() > first!.lastRunAt!.getTime());
    await new Promise((r) => setTimeout(r, 200));
    expect((await row())!.failingSince).toEqual(first!.failingSince);
    fail = false;
    await task.execute();
    await until((r) => !!r?.lastOkAt && r.failingSince === null);
  });
});

describe("Слова для владельца", () => {
  it("свой текст есть только у задач, которые правда существуют, и он без тире и латиницы", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "generated" ? [] : walk(`${dir}/${e.name}`)) : e.name.endsWith(".ts") ? [`${dir}/${e.name}`] : []);
    const src = walk("src").filter((f) => !f.endsWith("cronPlainText.ts")).map((f) => readFileSync(f, "utf8")).filter((s) => s.includes("scheduleTracked")).join("\n");
    for (const name of CRON_PLAIN_NAMES) {
      expect(src, name).toMatch(new RegExp(`scheduleTracked\\(\\s*"${name}"`));
      const { title, harm } = cronPlainText(name);
      expect(`${title} ${harm}`).not.toMatch(/—/);
    }
    // Задача без своего текста берёт имя из реестра функций, неизвестная честно названа служебной.
    expect(cronPlainText("seller-control-episodes").title).toContain("Контроль");
    expect(cronPlainText("no-such-task").title).toContain("служебная задача");
  });
});
