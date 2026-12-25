import { describe, it, expect, afterAll, vi } from "vitest";
import { waitFor } from "./helpers/waitFor.js";
import { prisma } from "../src/db.js";
import * as heartbeat from "../src/lib/cronHeartbeat.js";

const { scheduleTracked } = heartbeat;

/**
 * Инцидент 09.09.2026: 5 тиков (no-answer-tail, buyer-thinking-slow-track,
 * seller-property-missing, inactive-traffic-light, health-automation) зависли
 * на await, замок `running` в scheduleTracked держался 75+ минут — следующие
 * срабатывания молча терялись, lastError оставался пуст.
 *
 * До 25.12.2026 лечение было «снять замок по таймауту и пустить следующий». Но
 * старый проход жив: он дошлёт сообщение позже, и клиент получит его дважды
 * (аудит CRM часть 5, №11). Теперь: таймаут пишет журнал и lastError, замок
 * держится до настоящего конца прохода, а зависший дольше срока поднимает одну
 * срочную тревогу. Процесс никто не перезапускает.
 */

const NAME = "test-hang-tick";

afterAll(async () => {
  // Тик, снятый по таймауту, ставит срочную тревогу директору (14.11.2026): не оставляем её
  // в общей базе, иначе очередь тревог следующего файла доставит чужую строку.
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { startsWith: "cron-silent:test-" } } });
  await prisma.cronHeartbeat.deleteMany({ where: { name: { in: [NAME, "test-active-tick", "test-stopped-tick", "test-long-tick", "test-overlap-tick", "test-progress-tick"] } } });
  await prisma.errorLog.deleteMany({ where: { source: "cron", message: { contains: NAME } } });
  await prisma.$disconnect();
});

describe("scheduleTracked — таймаут зависшего тика", () => {
  it("старый проход жив: второй не стартует; завис надолго: одна срочная тревога; кончился: расписание идёт дальше", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const task = scheduleTracked(
      NAME,
      "*/30 * * * *", // расписание не важно — тик запускается вручную через task.execute()
      async () => {
        calls++;
        if (calls === 1) await new Promise<void>((r) => { release = r; }); // зависший await инцидента 09.09
      },
      undefined,
      undefined,
      { timeoutMs: 200, hangAlarmMs: 1_500 }
    );

    try {
      // node-cron 4 (ScheduledTask.execute()) — публичный способ запустить
      // обработчик вручную, без ожидания реального срабатывания по расписанию.
      void task.execute();
      // Ждём отметку о таймауте, а не фиксированные 400 мс: на нагруженной
      // облачной машине запись в базу приходила позже, и тест краснел сам по себе (25.12.2026).
      const row = await waitFor(() => prisma.cronHeartbeat.findFirst({ where: { name: NAME, lastError: { not: null } } }), { timeoutMs: 8000 });
      expect(row?.lastError).toMatch(/не завершил тик/);
      const logged = await waitFor(() => prisma.errorLog.findFirst({ where: { source: "cron", message: { contains: NAME } } }), { timeoutMs: 8000 });
      expect(logged).not.toBeNull();

      // Таймаут прошёл, проход жив: следующее срабатывание не начинается, иначе то же сообщение ушло бы дважды.
      await task.execute();
      expect(calls).toBe(1);

      // Висит дольше срока: таймер ставит отметку, а звонит сторож (общий счёт и сводная, 25.12.2026).
      await waitFor(() => prisma.cronHeartbeat.findFirst({ where: { name: NAME, hungAt: { not: null } } }), { timeoutMs: 8000 });
      expect(await prisma.pendingDirectorAlert.count({ where: { tag: `cron-silent:${NAME}` } })).toBe(0);
      await heartbeat.checkCronHeartbeats();
      const door = await waitFor(() => prisma.pendingDirectorAlert.findFirst({ where: { tag: `cron-silent:${NAME}` } }), { timeoutMs: 8000 });
      expect(door).toMatchObject({ level: "CRITICAL", urgent: true, title: "Фоновая задача зависла" });

      // Проход всё-таки кончился: в пульсе успех, расписание идёт дальше.
      release();
      await waitFor(() => prisma.cronHeartbeat.findFirst({ where: { name: NAME, lastOkAt: { not: null }, lastError: null } }), { timeoutMs: 8000 });
      await task.execute();
      expect(calls).toBe(2);
      expect(await prisma.pendingDirectorAlert.count({ where: { tag: `cron-silent:${NAME}` } })).toBe(1);
    } finally {
      release();
      // destroy, а не stop: в node-cron 4 задача остаётся в глобальном реестре
      // и держит таймер, из-за чего vitest не завершает процесс.
      await task.destroy();
    }
  });

  it("партия двигается: пока идёт работа, зависшей не считается; встала: считается", async () => {
    let release: () => void = () => {};
    let progress = 0;
    const task = scheduleTracked("test-progress-tick", "*/30 * * * *", () => new Promise<void>((r) => { release = r; }), undefined, undefined, { timeoutMs: 100, hangAlarmMs: 600, progressAt: () => progress });
    const hungAt = async () => (await prisma.cronHeartbeat.findUnique({ where: { name: "test-progress-tick" } }))?.hungAt ?? null;
    const moving = setInterval(() => { progress = Date.now(); }, 50);
    try {
      progress = Date.now();
      void task.execute();
      await new Promise((r) => setTimeout(r, 1_500));
      expect(await hungAt()).toBeNull();
      clearInterval(moving);
      expect(await waitFor(hungAt, { timeoutMs: 8000 })).not.toBeNull();
    } finally {
      clearInterval(moving);
      release();
      await task.destroy();
    }
  });

  it("overlapSafe (очередь тревог, сторож пульса): замок снимается по таймауту, следующий проход идёт", async () => {
    let calls = 0;
    const task = scheduleTracked("test-overlap-tick", "*/30 * * * *", async () => { calls++; if (calls === 1) await new Promise(() => {}); }, undefined, undefined, { timeoutMs: 200, overlapSafe: true });
    try {
      await task.execute();
      await task.execute();
      expect(calls).toBe(2);
    } finally {
      await task.destroy();
    }
  });

  it("overlapSafe есть только у двух тиков, без которых не дойдёт сама тревога", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/cron.ts", import.meta.url), "utf8");
    const users = [...src.matchAll(/overlapSafe: true/g)].map((m) => [...src.slice(0, m.index).matchAll(/scheduleTracked\(\s*"([^"]+)"/g)].at(-1)![1]);
    expect(users.sort()).toEqual(["director-alert-queue-flush", "heartbeat-watchdog"]);
  });
});

describe("scheduleTracked — явный предел тика не обрезается общим потолком", () => {
  it("долгая задача (недельный обход рынка, 3,5 ч) получает свой предел, умолчание по-прежнему не выше 20 минут", async () => {
    const spy = vi.spyOn(globalThis, "setTimeout");
    const long = scheduleTracked("test-long-tick", "30 2 * * 0", async () => {}, undefined, undefined, { timeoutMs: 3.5 * 60 * 60_000 });
    try {
      await long.execute();
      const delays = spy.mock.calls.map((c) => Number(c[1]));
      expect(delays).toContain(3.5 * 60 * 60_000); // не срезан до 20 минут: иначе крон ложно «снимался с замка»
    } finally {
      spy.mockRestore();
      await long.destroy();
    }
  });
});

/**
 * №172 (ночная проверка 24.09): выкат перезапускает процессы посреди тика.
 * Робозвонок, просьба подтвердить показ, напоминание бота — действие уже
 * сделано, отметка ещё нет; после рестарта то же самое уходило клиенту второй
 * раз. Остановка процесса теперь ждёт идущие тики (как ждёт задание очереди),
 * а новые после сигнала не начинаются. Зависший и снятый по таймауту тик не
 * считается: иначе каждый выкат ждал бы весь потолок впустую.
 */
describe("scheduleTracked — счёт идущих тиков для мягкой остановки", () => {
  it("пока тик на await — он идёт; дошёл — нет; снятый по таймауту не держит остановку", async () => {
    expect(typeof heartbeat.activeTickCount).toBe("function");
    let release: () => void = () => {};
    let hang = false;
    const task = scheduleTracked(
      "test-active-tick",
      "*/30 * * * *",
      async () => {
        if (hang) {
          await new Promise(() => {});
          return;
        }
        await new Promise<void>((r) => {
          release = r;
        });
      },
      undefined,
      undefined,
      { timeoutMs: 300 }
    );
    try {
      const before = heartbeat.activeTickCount();
      void task.execute();
      await waitFor(() => heartbeat.activeTickCount() === before + 1, { timeoutMs: 8000 });
      release();
      await waitFor(() => heartbeat.activeTickCount() === before, { timeoutMs: 8000 });

      hang = true;
      void task.execute();
      await waitFor(() => heartbeat.activeTickCount() === before + 1, { timeoutMs: 8000 });
      await waitFor(() => heartbeat.activeTickCount() === before, { timeoutMs: 8000 });
    } finally {
      await task.destroy();
    }
  });

  it("после сигнала остановки новый тик не начинается", async () => {
    let calls = 0;
    const task = scheduleTracked("test-stopped-tick", "*/30 * * * *", async () => {
      calls++;
    });
    try {
      heartbeat.stopNewTicks();
      await task.execute();
      expect(calls).toBe(0);
    } finally {
      await task.destroy();
    }
  });
});
