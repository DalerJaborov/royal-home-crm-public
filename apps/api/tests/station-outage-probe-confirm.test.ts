import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "./helpers/waitFor.js";

/**
 * ОДИН ОТКАЗ ЗОНДА — ЕЩЁ НЕ ПРОСТОЙ (07.12.2026, lib/stationOutage.ts).
 *
 * 17 из 21 окна StationOutage за 60 дней начались через секунды после того, как
 * CRM начала качать свежий WAV по тому же туннелю, что и ARI: станция была жива,
 * туннель занят файлом. Каждое такое окно будило директора и вычиталось из
 * счётчиков тишины. Здесь держится новое правило: одиночный отказ — только строка
 * в журнале действий, окно открывается на втором отказе подряд (с началом в момент
 * первого), успех закрывает окно и забывает одиночный отказ.
 *
 * Подменены ровно две внешние границы: ответ станции (ariClient) и журнал ошибок
 * (чтобы видеть, будили ли директора). База настоящая.
 */

let reachable = true;
let failureText = "";
vi.mock("../src/lib/telephony/ariClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/telephony/ariClient.js")>()),
  loadAriCredentials: async () => ({ url: "http://станция.тест", username: "u", password: "p" }),
  testAriConnection: async () => (reachable ? { ok: true, version: "20" } : { ok: false, error: failureText }),
}));

const systemErrors: string[] = [];
vi.mock("../src/lib/systemError.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/systemError.js")>()),
  logSystemError: async (_source: string, message: string) => {
    systemErrors.push(message);
  },
}));

const { prisma } = await import("../src/db.js");
const { runStationOutageProbeTick, resetStationOutageProbeState, outagesBetween } = await import("../src/lib/stationOutage.js");

const runId = Date.now();
/** Своя метка в тексте отказа — по ней тест находит СВОИ строки в общей базе. */
let marker = "";
let seq = 0;
/** Время тиков — далёкое прошлое, чтобы окна этого файла не пересекались с «сейчас» соседних. */
const BASE = new Date("2025-03-03T06:00:00.000Z").getTime();
const tick = (n: number) => new Date(BASE + (seq * 100 + n) * 5 * 60_000);

const ownOutages = () => prisma.stationOutage.findMany({ where: { lastError: { contains: marker } }, orderBy: { startedAt: "asc" } });

beforeEach(() => {
  seq += 1;
  marker = `зонд-тест-${runId}-${seq}`;
  failureText = `таймаут ${marker}`;
  reachable = true;
  systemErrors.length = 0;
  resetStationOutageProbeState();
});

afterEach(async () => {
  // Окно не оставляем открытым: соседние файлы в том же прогоне считают простои.
  // Удаляем только свои строки (успешный тик закрыл бы и чужие открытые окна).
  await prisma.stationOutage.deleteMany({ where: { lastError: { contains: marker } } });
  resetStationOutageProbeState();
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { action: "STATION_PROBE_BLIP", entityType: "StationOutage", meta: { path: ["error"], string_contains: `зонд-тест-${runId}` } } });
  await prisma.$disconnect();
});

describe("Зонд станции: простой только после двух отказов подряд", () => {
  it("один отказ не открывает окно и не будит директора, но остаётся в журнале действий", async () => {
    reachable = false;
    const first = await runStationOutageProbeTick(tick(1));
    expect(first).toEqual({ down: false, suspect: true });
    expect(await ownOutages()).toHaveLength(0);
    expect(systemErrors.some((m) => m.includes(marker))).toBe(false);

    const blip = await waitFor(
      () =>
        prisma.auditLog.findFirst({
          where: { action: "STATION_PROBE_BLIP", meta: { path: ["error"], string_contains: marker } },
        }),
      { label: "строка STATION_PROBE_BLIP" }
    );
    expect(blip?.agentId).toBeNull();

    // Связь вернулась на следующем тике — простоя не было вовсе.
    reachable = true;
    expect(await runStationOutageProbeTick(tick(2))).toEqual({ down: false });
    reachable = false;
    expect(await runStationOutageProbeTick(tick(3))).toEqual({ down: false, suspect: true });
    expect(await ownOutages()).toHaveLength(0);
  });

  it("два отказа подряд открывают окно с началом в момент ПЕРВОГО отказа и будят один раз", async () => {
    reachable = false;
    await runStationOutageProbeTick(tick(1));
    const second = await runStationOutageProbeTick(tick(2));
    expect(second).toEqual({ down: true });

    const rows = await ownOutages();
    expect(rows).toHaveLength(1);
    expect(rows[0].startedAt.toISOString()).toBe(tick(1).toISOString());
    expect(rows[0].endedAt).toBeNull();
    expect(systemErrors.filter((m) => m.includes(marker))).toHaveLength(1);

    // Третий отказ — то же окно, без второй строки и без второй тревоги.
    expect(await runStationOutageProbeTick(tick(3))).toEqual({ down: true });
    expect(await ownOutages()).toHaveLength(1);
    expect(systemErrors.filter((m) => m.includes(marker))).toHaveLength(1);
  });

  it("успех закрывает открытое окно своим временем", async () => {
    reachable = false;
    await runStationOutageProbeTick(tick(1));
    await runStationOutageProbeTick(tick(2));
    reachable = true;
    expect(await runStationOutageProbeTick(tick(4))).toEqual({ down: false });

    const rows = await ownOutages();
    expect(rows).toHaveLength(1);
    expect(rows[0].endedAt?.toISOString()).toBe(tick(4).toISOString());
  });

  it("неподтверждённый отказ считается идущим простоем, пока не разрешится (срок первого звонка не убегает)", async () => {
    reachable = false;
    await runStationOutageProbeTick(tick(1));
    const during = await outagesBetween(new Date(tick(1).getTime() - 60_000), new Date(tick(1).getTime() + 60_000));
    expect(during.some((w) => w.startedAt.getTime() === tick(1).getTime() && w.endedAt === null)).toBe(true);

    reachable = true;
    await runStationOutageProbeTick(tick(2));
    const after = await outagesBetween(new Date(tick(1).getTime() - 60_000), new Date(tick(1).getTime() + 60_000));
    expect(after.some((w) => w.startedAt.getTime() === tick(1).getTime())).toBe(false);
  });
});
