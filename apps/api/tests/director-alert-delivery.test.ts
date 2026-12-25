import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const RUN = Date.now();
/** Сколько устройств приняло пуш в очередной попытке (последнее значение повторяется). */
let devices: number[] = [1];
/** Своё число устройств у отдельных людей; остальные берут из `devices`. */
const own = new Map<string, number>();
const push = vi.fn(async (_ids: string[], payload: { tag?: string }) => {
  // Чужие строки очереди (следы соседних файлов) попытки не расходуют.
  if (!payload.tag?.startsWith("delivery-")) return 1;
  if (_ids.length === 1 && own.has(_ids[0])) return own.get(_ids[0])!;
  return devices.length > 1 ? devices.shift()! : devices[0];
});
vi.mock("../src/push.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push.js")>()),
  sendPushToAgents: push,
  sendDevicePushToAgents: push,
}));
let telegramOk = true;
let telegramSilent = false;
const telegram = vi.fn(async (_chatId: string, _text: string) => {
  if (!telegramOk) throw new Error("Telegram 502");
  if (telegramSilent) throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  return { message_id: 7 };
});
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  isTelegramEnabled: () => true,
  sendMessage: telegram,
}));

const { prisma } = await import("../src/db.js");
const queue = await import("../src/lib/directorAlertQueue.js");
const { alertRetryDelayMs, enqueueDirectorAlert } = queue;
const { sendAlarmTelegram } = await import("../src/telegram/alarmTelegram.js");
/** Как в cron.ts: запасной канал передаёт тик. */
const flushDirectorAlertQueue = (now: Date) => queue.flushDirectorAlertQueue(now, sendAlarmTelegram);
const { evaluateFunctions, countUndeliveredAlerts } = await import("../src/lib/functionStatus.js");

/**
 * СРОЧНАЯ ТРЕВОГА ДОХОДИТ ИЛИ ЧЕСТНО ГОВОРИТ, ЧТО НЕ ДОШЛА (25.12.2026, аудит CRM часть 5, №3).
 *
 * До правки пуш уходил без ожидания итога, а строка тут же получала sentAt: ноль устройств выглядел как «отправлено».
 */
const MIN = 60_000;
const DAY_NOW = new Date("2026-11-10T07:00:00Z"); // 12:00 Душанбе
const at = (minutes: number, from = DAY_NOW) => new Date(from.getTime() + minutes * MIN);
let directorId: string;
let seq = 0;
const TAG = `delivery-${RUN}`;

async function alarm(extra: Partial<Parameters<typeof enqueueDirectorAlert>[0]> = {}, createdAt = DAY_NOW) {
  const tag = extra.tag ?? `${TAG}-${++seq}`;
  await enqueueDirectorAlert({ title: `Сервис встал ${RUN} ${seq}`, body: "что не работает и чем грозит", severity: "critical", level: "CRITICAL", recipientAgentIds: [directorId], recipientRoles: ["DIRECTOR"], ...extra, tag });
  const row = await prisma.pendingDirectorAlert.findFirstOrThrow({ where: { tag }, orderBy: { createdAt: "desc" } });
  return prisma.pendingDirectorAlert.update({ where: { id: row.id }, data: { createdAt } });
}
const row = (id: string) => prisma.pendingDirectorAlert.findUniqueOrThrow({ where: { id } });
const calls = (tag: string | null) => push.mock.calls.filter(([, p]) => p.tag === tag).length;
const toDirector = () => telegram.mock.calls.filter(([chat]) => chat === `9${RUN}`).length;

beforeAll(async () => {
  directorId = (await prisma.agent.create({ data: { fullName: `Директор доставки ${RUN}`, phone: `+992947${String(RUN).slice(-6)}`, role: "DIRECTOR", passwordHash: "x", telegramChatId: `9${RUN}` } })).id;
});
let elapsed = 0;
beforeEach(() => {
  elapsed = 0;
  const base = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => base + elapsed);
  devices = [1]; own.clear(); telegramOk = true; telegramSilent = false; push.mockClear(); telegram.mockClear(); });
afterEach(async () => { vi.restoreAllMocks(); process.env.PUSH_QUIET_HOURS = "off"; await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: TAG } } }); });
afterAll(async () => {
  await prisma.staffNotice.deleteMany({ where: { agentId: directorId } });
  await prisma.notification.deleteMany({ where: { agentId: directorId } });
  await prisma.errorLog.deleteMany({ where: { dedupKey: "director-alert-undelivered" } });
  await prisma.agent.delete({ where: { id: directorId } });
});

describe("Строку срочной тревоги закрывает только доставка", () => {
  it("ноль устройств: строка открыта, повтор с растущей паузой, раньше срока не звонит; дошло: закрыта, больше не звонит", async () => {
    devices = [0, 0, 1];
    const a = await alarm();
    await flushDirectorAlertQueue(at(0));
    expect(await row(a.id)).toMatchObject({ sentAt: null, pushAttempts: 1, nextPushAt: at(1), deliveredVia: null });
    await flushDirectorAlertQueue(at(0.5));
    expect(calls(a.tag)).toBe(1);
    await flushDirectorAlertQueue(at(1));
    expect(await row(a.id)).toMatchObject({ sentAt: null, pushAttempts: 2, nextPushAt: at(3) });
    await flushDirectorAlertQueue(at(3));
    expect(await row(a.id)).toMatchObject({ sentAt: at(3), deliveredVia: "push" });
    await flushDirectorAlertQueue(at(10));
    expect(calls(a.tag)).toBe(3);
    expect(toDirector()).toBe(0);
    // Повторы не задваивают колокольчик.
    expect(await prisma.notification.count({ where: { agentId: directorId, tag: a.tag! } })).toBe(1);
  });

  it("тик очереди в cron.ts передаёт запасной канал Telegram", () => {
    expect(readFileSync(new URL("../src/cron.ts", import.meta.url), "utf8")).toMatch(/flushDirectorAlertQueue\(new Date\(\), sendAlarmTelegram\)/);
  });

  it("пауза растёт и не превышает часа", () => {
    expect([1, 2, 3, 4, 20].map((n) => alertRetryDelayMs(n) / MIN)).toEqual([1, 2, 4, 8, 60]);
  });

  it("три неудачи: тот же текст один раз в Telegram дверью сотрудников, строка закрыта", async () => {
    devices = [0];
    const a = await alarm();
    for (const m of [0, 1, 3, 7, 20]) await flushDirectorAlertQueue(at(m));
    expect(await row(a.id)).toMatchObject({ deliveredVia: "telegram", sentAt: at(3) });
    expect(toDirector()).toBe(1);
    expect(telegram.mock.calls[0][1]).toContain(a.title);
    expect(await prisma.staffNotice.count({ where: { agentId: directorId, dedupKey: `director-alert:${a.id}:${directorId}` } })).toBe(1);
  });

  it("две разные тревоги с одним заголовком: в Telegram уходят обе; ту, что сторож «бот замолчал» уже послал сам, второй раз не шлём", async () => {
    devices = [0];
    const title = `Фоновая задача не работает ${RUN}`;
    const a = await alarm({ title, body: "первая" });
    const b = await alarm({ title, body: "вторая" });
    for (const m of [0, 1, 3]) await flushDirectorAlertQueue(at(m));
    expect(telegram.mock.calls.map(([, text]) => text).filter((t) => t.includes(title))).toHaveLength(2);
    expect([(await row(a.id)).deliveredVia, (await row(b.id)).deliveredVia]).toEqual(["telegram", "telegram"]);

    telegram.mockClear();
    const silence = await alarm({ title: `Бот молчит ${RUN}` });
    await prisma.staffNotice.create({ data: { agentId: directorId, kind: "oversight", subject: silence.title, messageId: 5, createdAt: at(0) } });
    for (const m of [0, 1, 3]) await flushDirectorAlertQueue(at(m));
    expect(await row(silence.id)).toMatchObject({ deliveredVia: "telegram" });
    expect(toDirector()).toBe(0);
  });

  it("не дошло никуда: запись в журнале и на экране «Состояние функций», повторы сутки, потом закрыта как «не дошла»", async () => {
    devices = [0]; telegramOk = false;
    const before = await countUndeliveredAlerts(at(4));
    const a = await alarm();
    for (const m of [0, 1, 3]) await flushDirectorAlertQueue(at(m));
    expect(await row(a.id)).toMatchObject({ sentAt: null, pushAttempts: 3 });
    expect(await prisma.errorLog.findFirst({ where: { dedupKey: "director-alert-undelivered" } })).not.toBeNull();
    const undelivered = await countUndeliveredAlerts(at(4));
    expect(undelivered).toBe(before + 1);
    // Telegram ожил: следующая попытка доводит дело до конца.
    telegramOk = true;
    await flushDirectorAlertQueue(at(7));
    expect(await row(a.id)).toMatchObject({ deliveredVia: "telegram" });

    telegramOk = false;
    const b = await alarm();
    await prisma.pendingDirectorAlert.update({ where: { id: b.id }, data: { pushAttempts: 9, nextPushAt: at(25 * 60) } });
    await flushDirectorAlertQueue(at(25 * 60));
    expect(await row(b.id)).toMatchObject({ deliveredVia: "none", sentAt: at(25 * 60) });
    expect(await countUndeliveredAlerts(at(26 * 60))).toBe(before + 1); // и после закрытия неделю видна на экране
  });

  it("25 новых тревог с медленным пушем соблюдают бюджет и аренду", async () => {
    const batch: Awaited<ReturnType<typeof alarm>>[] = [];
    for (let i = 0; i < 25; i++) batch.push(await alarm());
    const normal = push.getMockImplementation()!;
    const leases: number[] = [];
    push.mockImplementation(async (ids, payload) => {
      const current = batch.find((a) => a.tag === payload.tag);
      if (!current) return normal(ids, payload);
      const lease = (await row(current.id)).nextPushAt!;
      leases.push(lease.getTime() - DAY_NOW.getTime() - elapsed);
      elapsed += 9_000;
      return 1;
    });
    try {
      await flushDirectorAlertQueue(DAY_NOW);
      expect(leases).toHaveLength(5);
      elapsed = 120_000;
      await Promise.all([flushDirectorAlertQueue(at(2)), flushDirectorAlertQueue(at(2))]);
      for (let i = 0; i < 5; i++) await flushDirectorAlertQueue(new Date(DAY_NOW.getTime() + elapsed));
      for (const a of batch) expect(calls(a.tag)).toBe(1);
      expect(Math.min(...leases)).toBeGreaterThan(90_000);
    } finally {
      push.mockImplementation(normal);
    }
  }, 60_000);

  it("повтор отмеряется от конца медленной отправки", async () => {
    const a = await alarm();
    const normal = push.getMockImplementation()!;
    push.mockImplementation(async (ids, p) => {
      if (p.tag !== a.tag) return normal(ids, p);
      elapsed += 9_000;
      return 0;
    });
    try {
      await flushDirectorAlertQueue(at(0));
      expect((await row(a.id)).nextPushAt).toEqual(new Date(at(1).getTime() + 9_000));
    } finally {
      push.mockImplementation(normal);
    }
  });

  it("поздний ответ пуша не перезаписывает закрытую тревогу", async () => {
    const a = await alarm();
    const normal = push.getMockImplementation()!;
    push.mockImplementation(async (ids, p) => {
      if (p.tag !== a.tag) return normal(ids, p);
      await prisma.pendingDirectorAlert.update({ where: { id: a.id }, data: { sentAt: at(1), deliveredVia: "resolved" } });
      return 1;
    });
    try {
      await flushDirectorAlertQueue(at(0));
      expect(await row(a.id)).toMatchObject({ deliveredVia: "resolved", sentAt: at(1) });
    } finally {
      push.mockImplementation(normal);
    }
  });

  it("подтверждение Telegram переживает отказ записи квитанции", async () => {
    devices = [0];
    const a = await alarm();
    for (const m of [0, 1]) await flushDirectorAlertQueue(at(m));
    const save = vi.spyOn(prisma.staffNotice, "updateMany").mockRejectedValueOnce(new Error("receipt failed"));
    try {
      for (const m of [3, 7]) await flushDirectorAlertQueue(at(m));
      expect(save).toHaveBeenCalledTimes(2);
      expect(toDirector()).toBe(1);
      const dedupKey = `director-alert:${a.id}:${directorId}`;
      expect(await prisma.staffNotice.findFirst({ where: { dedupKey } })).toMatchObject({ messageId: 7 });
      expect((await row(a.id)).deliveredVia).toBe("telegram");
    } finally {
      save.mockRestore();
    }
  });

  it("два прохода разом не шлют одну тревогу дважды", async () => {
    const a = await alarm();
    await Promise.all([flushDirectorAlertQueue(at(0)), flushDirectorAlertQueue(at(0))]);
    expect(calls(a.tag)).toBe(1);
  });

  it("старая недоставленная уступает новой с той же меткой: звонит одна, последняя", async () => {
    devices = [0];
    const old = await alarm({ title: `Старый текст ${RUN}` });
    await flushDirectorAlertQueue(at(0));
    devices = [1];
    const fresh = await alarm({ title: `Новый текст ${RUN}`, tag: old.tag! }, at(1));
    push.mockClear();
    await flushDirectorAlertQueue(at(2));
    expect(calls(old.tag)).toBe(1);
    expect((push.mock.calls.find(([, p]) => p.tag === old.tag)![1] as { title?: string }).title).toContain("Новый текст");
    expect((await row(old.id)).deliveredVia).toBe("superseded");
    expect((await row(fresh.id)).deliveredVia).toBe("push");
  });
});

describe("Кому дошло", () => {
  let adminId = "";
  beforeAll(async () => {
    adminId = (await prisma.agent.create({ data: { fullName: `Администратор доставки ${RUN}`, phone: `+992948${String(RUN).slice(-6)}`, role: "ADMIN", passwordHash: "x", telegramChatId: `8${RUN}` } })).id;
  });
  afterAll(async () => {
    await prisma.staffNotice.deleteMany({ where: { agentId: adminId } });
    await prisma.notification.deleteMany({ where: { agentId: adminId } });
    await prisma.agent.delete({ where: { id: adminId } });
  });
  const both = () => ({ recipientAgentIds: [directorId, adminId], recipientRoles: ["DIRECTOR", "ADMIN"] as never });
  const to = (tag: string | null, id: string) => push.mock.calls.filter(([ids, p]) => p.tag === tag && ids.includes(id)).length;

  it("принял только телефон администратора: тревога открыта, повтор и Telegram идут одному директору", async () => {
    own.set(adminId, 1); own.set(directorId, 0);
    const a = await alarm(both());
    await flushDirectorAlertQueue(at(0));
    expect(await row(a.id)).toMatchObject({ sentAt: null, deliveredAgentIds: [adminId] });
    for (const m of [1, 3]) await flushDirectorAlertQueue(at(m));
    expect([to(a.tag, adminId), to(a.tag, directorId)]).toEqual([1, 3]);
    expect(telegram.mock.calls.filter(([chat]) => chat === `8${RUN}`)).toHaveLength(0);
    expect(toDirector()).toBe(1);
    expect(await row(a.id)).toMatchObject({ deliveredVia: "telegram" });
  });

  it("дошло директору: закрыта, хотя у администратора устройств нет; директора среди получателей нет: хватает администратора", async () => {
    own.set(adminId, 0); own.set(directorId, 1);
    const a = await alarm(both());
    await flushDirectorAlertQueue(at(0));
    expect(await row(a.id)).toMatchObject({ deliveredVia: "push" });
    own.set(adminId, 1);
    const b = await alarm({ recipientAgentIds: [adminId], recipientRoles: ["ADMIN"] as never });
    await flushDirectorAlertQueue(at(0));
    expect(await row(b.id)).toMatchObject({ deliveredVia: "push", deliveredAgentIds: [adminId] });
  });

  it("Telegram не ответил вовремя: сообщение могло уйти, второй раз не шлём, но доставленным не считаем", async () => {
    devices = [0]; telegramSilent = true;
    const a = await alarm();
    for (const m of [0, 1, 3]) await flushDirectorAlertQueue(at(m));
    expect(toDirector()).toBe(1);
    expect(await row(a.id)).toMatchObject({ sentAt: null, pushAttempts: 3 });
    telegramSilent = false;
    for (const m of [7, 15]) await flushDirectorAlertQueue(at(m));
    expect(toDirector()).toBe(1);
    devices = [1];
    await flushDirectorAlertQueue(at(60));
    expect(await row(a.id)).toMatchObject({ deliveredVia: "push" });
  });
});

describe("Ночь: тихие часы прежние, тревога ждёт утра в своей очереди", () => {
  const NIGHT = new Date("2026-11-10T20:00:00Z"); // 01:00 Душанбе
  const MORNING = new Date("2026-11-11T03:00:00Z"); // 08:00
  it("ночью только колокольчик, ни пуша, ни Telegram; в 08:00 один звонок, и его итог проверен", async () => {
    process.env.PUSH_QUIET_HOURS = "on";
    const a = await alarm({}, NIGHT);
    for (const m of [0, 1, 60, 300]) await flushDirectorAlertQueue(at(m, NIGHT));
    expect(calls(a.tag)).toBe(0);
    expect(toDirector()).toBe(0);
    expect(await row(a.id)).toMatchObject({ sentAt: null, pushAttempts: 0, nextPushAt: MORNING });
    expect(await prisma.notification.count({ where: { agentId: directorId, tag: a.tag! } })).toBe(1);
    await flushDirectorAlertQueue(MORNING);
    expect(calls(a.tag)).toBe(1);
    expect(await row(a.id)).toMatchObject({ deliveredVia: "push" });
  });
});

describe("«Состояние функций» говорит о недоставленном", () => {
  it("окно тревог просит внимания, пока есть недошедшие", () => {
    const base = { now: DAY_NOW, env: {}, spend: null, heartbeats: [], errors: [], settings: { alarmHoursStart: "08:00", alarmHoursEnd: "07:59" } } as never as Parameters<typeof evaluateFunctions>[0];
    const item = (n: number) => evaluateFunctions({ ...base, undeliveredAlerts: n }).items.find((i) => i.key === "director-alert-window")!;
    expect(item(0).attention).toBe(false);
    expect(item(2)).toMatchObject({ attention: true });
    expect(item(2).reason).toContain("Не дошло срочных тревог: 2");
  });
});
