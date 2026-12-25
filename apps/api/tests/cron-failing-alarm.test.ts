import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { waitFor } from "./helpers/waitFor.js";
import { checkCronHeartbeats, CRON_SUMMARY_ALARM_TAG, CRON_SUMMARY_NEW_ALARM_TAG, cronAlarmTag, cronPartialAlarmTag, isCronPulseHealthy, markCronTickSkipped, reportCronRowError, scheduleTracked } from "../src/lib/cronHeartbeat.js";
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
type Row = Partial<{ lastFailedAt: Date | null; lastPartialAt: Date | null; hungAt: Date | null; alarmClosedAt: Date | null; partialAlertedAt: Date | null; lastRunAt: Date; lastOkAt: Date | null; lastError: string | null; failingSince: Date | null; lastSkipReason: string | null; lastSkippedAt: Date | null; alertedAt: Date | null }>;
async function pulse(name: string, data: Row): Promise<void> {
  const base = { lastRunAt: null, lastOkAt: null, lastError: null, failingSince: null, lastSkipReason: null, lastSkippedAt: null, alertedAt: null,
    // Ошибка записана концом последнего запуска; своё `lastFailedAt` тест передаёт сам.
    lastFailedAt: data.lastError ? data.lastRunAt ?? null : null, lastPartialAt: null, hungAt: null, alarmClosedAt: null, partialAlertedAt: null };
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
    await pulse(daily, { lastRunAt: JUST_NOW(), lastOkAt: null, failingSince: ago(DAY), lastError: "x" });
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
      // Время тревоги остаётся: от него пауза, если задача сломается снова; отдельно отмечено, что тревога закрыта.
      const closed = await prisma.cronHeartbeat.findUniqueOrThrow({ where: { name: often } });
      expect(closed.alarmClosedAt!.getTime()).toBeGreaterThanOrEqual(closed.alertedAt!.getTime());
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

/** Независимое ревью 25.12.2026: сценарии, на которых прежний сторож звонил пачкой, молчал или говорил неправду. */
describe("Зависание, падение и молчание вместе: одно сообщение", () => {
  it("восемь задач повисли разом: таймеры сами не звонят, сторож шлёт одну сводную", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const names = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${P}hang-${n}`);
    const before = await prisma.pendingDirectorAlert.count();
    try {
      for (const name of names) {
        const t = scheduleTracked(name, "0 3 1 1 *", () => gate, undefined, undefined, { timeoutMs: 50, hangAlarmMs: 150 });
        tasks.push(t);
        void t.execute();
      }
      await waitFor(async () => (await prisma.cronHeartbeat.count({ where: { name: { in: names }, hungAt: { not: null } } })) === names.length || null, { timeoutMs: 8000 });
      expect(await prisma.pendingDirectorAlert.count()).toBe(before);
      await checkCronHeartbeats();
      await checkCronHeartbeats();
      expect(await prisma.pendingDirectorAlert.count()).toBe(before + 1);
      expect((await summaries())[0]?.title).toBe("Не работают фоновые задачи: 8");
    } finally {
      release();
      await waitFor(async () => (await prisma.cronHeartbeat.count({ where: { name: { in: names }, hungAt: { not: null } } })) === 0 || null, { timeoutMs: 8000 });
    }
  });

  it("одна повисла, одна молчит, две падают: тоже одна сводная", async () => {
    const [hung, silent, a, b] = ["mix-hung", "mix-silent", "mix-a", "mix-b"].map((n) => tick(n, "*/5 * * * *"));
    await pulse(hung, { lastRunAt: ago(1000), lastOkAt: ago(DAY), hungAt: new Date() });
    await pulse(silent, { lastRunAt: ago(5 * HOUR), lastOkAt: ago(5 * HOUR) });
    for (const name of [a, b]) await pulse(name, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "x" });
    const before = await prisma.pendingDirectorAlert.count();
    await checkCronHeartbeats();
    expect(await prisma.pendingDirectorAlert.count()).toBe(before + 1);
    expect((await summaries())[0]?.title).toBe("Не работают фоновые задачи: 4");
  });
});

describe("Повторная поломка", () => {
  const broken = { lastRunAt: ago(4 * HOUR), lastOkAt: ago(4 * HOUR) };
  const works = () => ({ lastRunAt: new Date(), lastOkAt: new Date(Date.now() + 1000), lastError: null });

  it("сломалась, починилась, снова сломалась в те же сутки: новая тревога; мигает: не чаще раза в шесть часов", async () => {
    await pulse(often, broken);
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(1);
    const age = async (h: number) => {
      await prisma.cronHeartbeat.update({ where: { name: often }, data: { alertedAt: ago(h * HOUR), alarmClosedAt: ago(h * HOUR - 60_000) } });
      await prisma.pendingDirectorAlert.updateMany({ where: { tag: cronAlarmTag(often) }, data: { createdAt: ago(h * HOUR) } });
    };
    await prisma.cronHeartbeat.update({ where: { name: often }, data: works() });
    await checkCronHeartbeats(); // починка подтверждена
    // Прошло два часа, упала снова: рано, шести часов нет. И отметка «сообщили» не двигается: никто не сообщал.
    await age(2);
    await prisma.cronHeartbeat.update({ where: { name: often }, data: { lastRunAt: ago(HOUR), lastOkAt: ago(HOUR) } });
    const mark = (await prisma.cronHeartbeat.findUniqueOrThrow({ where: { name: often } })).alertedAt;
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(1);
    expect((await prisma.cronHeartbeat.findUniqueOrThrow({ where: { name: often } })).alertedAt).toEqual(mark);
    // Семь часов: о новой поломке говорим, суток не ждём.
    await age(7);
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(2);
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(2);
  });

  it("тревога не встала (та же метка ещё свежая): задача не считается объявленной, следующий проход пробует снова", async () => {
    await pulse(often, broken);
    await prisma.pendingDirectorAlert.create({ data: { title: "t", body: "b", level: "CRITICAL", urgent: true, tag: cronAlarmTag(often) } as never });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(1);
    expect((await prisma.cronHeartbeat.findUniqueOrThrow({ where: { name: often } })).alertedAt).toBeNull();
    await prisma.pendingDirectorAlert.updateMany({ where: { tag: cronAlarmTag(often) }, data: { createdAt: ago(2 * DAY) } });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(2);
    expect((await prisma.cronHeartbeat.findUniqueOrThrow({ where: { name: often } })).alertedAt).not.toBeNull();
  });
});

describe("Ранний выход это пропуск, а не успех", () => {
  it("«не время» не чинит падающую задачу, «выключено» её снимает; для экрана пропуск не поломка", async () => {
    let mode: "fail" | "hours" | "off" = "fail";
    const name = P + "early";
    const task = scheduleTracked(name, "*/10 * * * *", () => {
      if (mode === "fail") throw new Error("упал");
      markCronTickSkipped(mode, "проверка");
    });
    tasks.push(task);
    const row = () => prisma.cronHeartbeat.findUnique({ where: { name } });
    const step = async (m: typeof mode, ok: (r: NonNullable<Awaited<ReturnType<typeof row>>>) => boolean) => {
      mode = m;
      await task.execute();
      return (await waitFor(async () => { const r = await row(); return r && ok(r) ? r : null; }, { timeoutMs: 8000 }))!;
    };
    const failed = await step("fail", (r) => !!r.failingSince);
    const night = await step("hours", (r) => r.lastSkipReason === "hours:проверка");
    expect(night).toMatchObject({ lastOkAt: null, lastError: failed.lastError, failingSince: failed.failingSince });
    const off = await step("off", (r) => r.lastSkipReason === "off:проверка");
    expect(off).toMatchObject({ lastOkAt: null, lastError: null, failingSince: null });
    expect(isCronPulseHealthy(off)).toBe(true);
    expect(isCronPulseHealthy(night)).toBe(false);
  });

  it("падает весь день, ночью выходит сразу: порог идёт дальше и до тревоги доходит", async () => {
    // Последний настоящий запуск упал час назад, с тех пор только ночные выходы.
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "x", lastFailedAt: ago(HOUR), lastSkippedAt: ago(50_000), lastSkipReason: "hours:ночь" });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(1);
    // Один сбой перед долгой паузой не созревает сам: считаем до последнего настоящего запуска, а не до «сейчас».
    await clean();
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(26 * HOUR), lastError: "x", lastFailedAt: ago(25 * HOUR), lastSkippedAt: ago(50_000), lastSkipReason: "hours:ночь" });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(0);
  });

  it("выключенная задача тревогой не бывает, что бы ни стояло в прошлом", async () => {
    await pulse(often, { lastRunAt: ago(60_000), lastOkAt: ago(40 * DAY), lastError: "x", lastFailedAt: ago(2 * HOUR), lastSkippedAt: ago(50_000), lastSkipReason: "off:выключатель" });
    await pulse(weekly, { lastRunAt: JUST_NOW(), lastOkAt: ago(40 * DAY), lastError: "x", lastFailedAt: ago(8 * DAY), lastSkippedAt: ago(60_000), lastSkipReason: "off:выключатель" });
    await checkCronHeartbeats();
    expect(await alarms(often)).toHaveLength(0);
    expect(await alarms(weekly)).toHaveLength(0);
  });
});

describe("Первый проход после выкладки: старая история известна", () => {
  it("падение раньше колонки lastFailedAt не поднимаем, следующее поднимаем", async () => {
    await pulse(weekly, { lastRunAt: JUST_NOW(), lastOkAt: ago(40 * DAY), lastError: "source_stopped, страниц 0", lastFailedAt: null });
    await checkCronHeartbeats();
    expect(await alarms(weekly)).toHaveLength(0);
    await prisma.cronHeartbeat.update({ where: { name: weekly }, data: { lastFailedAt: new Date() } });
    await checkCronHeartbeats();
    expect(await alarms(weekly)).toHaveLength(1);
  });
});

describe("Одна битая запись это не «не работает»", () => {
  const partial = (name: string) => prisma.pendingDirectorAlert.findMany({ where: { tag: cronPartialAlarmTag(name) } });
  afterEach(async () => { await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: "cron-partial:" } } }); });
  const run = async (name: string, failed: number, total: number) => {
    const task = scheduleTracked(name, "*/10 * * * *", () => { for (let i = 0; i < failed; i++) reportCronRowError("Проверка строк", i, new Error("битая"), total); });
    tasks.push(task);
    await task.execute();
    return (await waitFor(() => prisma.cronHeartbeat.findFirst({ where: { name, lastError: { not: null } } }), { timeoutMs: 8000 }))!;
  };

  it("не вышла одна из десяти: несрочно, «остальные обработаны»; не вышли все: срочная «не работает»", async () => {
    const [one, all] = [P + "one-row", P + "all-rows"];
    expect((await run(one, 1, 10)).lastPartialAt).not.toBeNull();
    expect((await run(all, 3, 3)).lastPartialAt).toBeNull();
    await prisma.cronHeartbeat.updateMany({ where: { name: { in: [one, all] } }, data: { lastOkAt: ago(26 * HOUR), failingSince: ago(26 * HOUR) } });
    await checkCronHeartbeats();
    await checkCronHeartbeats();
    const [row, ...more] = await partial(one);
    expect(more).toHaveLength(0);
    expect(row).toMatchObject({ urgent: false, title: "У одной записи не получается" });
    expect(row.body).toContain("остальные обработаны");
    expect(row.body).not.toMatch(/не работает/i);
    expect(await alarms(one)).toHaveLength(0);
    expect(await partial(all)).toHaveLength(0);
    expect((await alarms(all))[0]).toMatchObject({ urgent: true, title: "Фоновая задача не работает" });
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

describe("Поломка началась раньше, чем её начали считать", () => {
  it("падала до колонки failingSince: отсчёт от последнего успеха; после выключения: от первого нового падения", async () => {
    const name = P + "known";
    const task = scheduleTracked(name, "*/10 * * * *", () => { throw new Error("упал"); });
    tasks.push(task);
    const fail = async (row: Row) => {
      await pulse(name, row);
      await task.execute();
      return (await waitFor(() => prisma.cronHeartbeat.findFirst({ where: { name, lastFailedAt: { not: null }, failingSince: { not: null } } }), { timeoutMs: 8000 }))!;
    };
    const lastOkAt = ago(5 * DAY);
    expect((await fail({ lastRunAt: ago(DAY), lastOkAt, lastError: "старая", lastFailedAt: null })).failingSince).toEqual(lastOkAt);
    expect((await fail({ lastRunAt: ago(DAY), lastOkAt, lastError: null })).failingSince!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await checkCronHeartbeats();
    expect(await alarms(name)).toHaveLength(0);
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

/** Новый ранний выход в cron.ts обязан назвать себя пропуском: иначе выключенная или ночная задача снова «удалась». */
describe("Сторож ранних выходов", () => {
  it("в cron.ts нет молчаливых ранних выходов, кроме «прошлый проход ещё идёт» и перечисленных", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/cron.ts", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("scheduleTracked("));
    const silent = [...body.matchAll(/^\s+(if \(.*\) return(?: [^;]*)?;)/gm)].map((m) => m[1]).filter((l) => !/cronSkipped\(/.test(l) && !/^if \(is\w+Running\) return;$/.test(l));
    expect(silent.sort()).toEqual([
      // Работа сделана, сообщать нечего или некому.
      "if (already) return;",
      "if (digest.securityReviewCount === 0) return;",
      "if (recipients.length === 0) return;",
      // Пропуск отмечен внутри runReactivationCampaignTick.
      'if (skipped === "disabled") return;',
    ].sort());
  });
});
