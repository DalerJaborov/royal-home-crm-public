/**
 * ПЕРВОЕ ВКЛЮЧЕНИЕ ROYAL SCORE (30.11.2026).
 *
 * На проде рубильник Settings.royalScoreEnabled выключен, владелец собирается его
 * включить. Опасение — «старый хвост обрушит счёт разом»: штрафы за бездействие,
 * пачки lead_ignored / call_15min_missed по одному клиенту, просрочки фото и видео.
 * Все автоматические штрафы сняты 16.11.2026 (#222), а строки, уже лежащие в
 * журнале, стоят 0. Этот файл держит это обещание на уровне базы и исходников:
 *
 *  1. выключенный рубильник не пишет в журнал ничего — включение не получает
 *     «накопленного» за время выключения;
 *  2. старые штрафные строки в окне счёта (с отрицательным delta, как их записали
 *     в августе–ноябре) счёт после включения не тянут, даже если в Настройках
 *     осталась старая отрицательная цена;
 *  3. ни один путь в apps/api/src не пишет снятый вид (массовая передача, ручной
 *     скрипт, крон — всё равно): класс закрыт целиком, а не по одному штрафу;
 *  4. три несостыковки вокруг счёта: пустой KPI новичка, «слабое место» на пустом
 *     журнале, недельный рейтинг суммой.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROYAL_SCORE_EVENT_GROUPS, type RoyalScoreEventDef } from "@royal-home/shared";
import { prisma } from "../src/db.js";
import { computeRoyalScore, loadEventPoints, recordScoreEvent } from "../src/lib/scoreJournal.js";
import { pickWeakLink } from "../src/lib/dashboardInsights.js";
import { loadWeeklyLeaderboard } from "../src/lib/leaderboard.js";
import { dushanbeStartOfToday } from "../src/lib/dushanbeTime.js";
import { kpiForRanking, kpiOrStartingScore } from "../src/lib/agentKpiOrder.js";

const tag = String(Date.now()).slice(-7);
const ids: string[] = [];
let agentId = "";
let boardAgentId = "";

const RETIRED: RoyalScoreEventDef[] = ROYAL_SCORE_EVENT_GROUPS.flatMap((g) => [...g.events]).filter((e) => !e.editable);

beforeAll(async () => {
  const make = (fullName: string, phone: string) =>
    prisma.agent.create({ data: { fullName, phone, role: "AGENT", passwordHash: "x" } });
  agentId = (await make(`Первое включение ${tag}`, `+99294${tag.slice(-6)}1`)).id;
  boardAgentId = (await make(`Рейтинг недели ${tag}`, `+99294${tag.slice(-6)}2`)).id;
  ids.push(agentId, boardAgentId);
});

afterAll(async () => {
  await prisma.royalScoreEvent.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.kpiDailyScore.deleteMany({ where: { agentId: { in: ids } } });
  await prisma.agent.deleteMany({ where: { id: { in: ids } } });
});

describe("первое включение Royal Score", () => {
  it("выключенный рубильник не пишет в журнал ничего, включённый — пишет", async () => {
    const saved = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { royalScoreEnabled: true } });
    await prisma.settings.update({ where: { id: "singleton" }, data: { royalScoreEnabled: false } });
    try {
      await recordScoreEvent({ agentId, kind: "call_on_time", delta: 2, reason: "пока выключено", sourceId: `off-${tag}` });
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { royalScoreEnabled: saved?.royalScoreEnabled ?? true } });
    }
    expect(await prisma.royalScoreEvent.count({ where: { agentId, sourceId: `off-${tag}` } })).toBe(0);

    await prisma.settings.update({ where: { id: "singleton" }, data: { royalScoreEnabled: true } });
    try {
      await recordScoreEvent({ agentId, kind: "call_on_time", delta: 2, reason: "включено", sourceId: `on-${tag}` });
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { royalScoreEnabled: saved?.royalScoreEnabled ?? true } });
    }
    expect(await prisma.royalScoreEvent.count({ where: { agentId, sourceId: `on-${tag}` } })).toBe(1);
    await prisma.royalScoreEvent.deleteMany({ where: { agentId } });
  });

  it("старые штрафы в окне (бездействие, пачки lead_ignored/call_15min_missed, просрочки) счёт не тянут", async () => {
    // Хвост, как он лежит на проде с августа–ноября: по строке каждого снятого вида
    // и пачка из десяти штрафов по одному клиенту — всё с отрицательным delta,
    // записанным тогда. Пишем прямо в таблицу: recordScoreEvent снятый вид не примет.
    const now = new Date();
    const at = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    const rows = [
      ...RETIRED.map((e) => ({ agentId, kind: e.key, delta: -5, reason: `хвост ${e.key}`, at })),
      ...Array.from({ length: 10 }, (_, i) => ({ agentId, kind: "lead_ignored", delta: -3, reason: `пачка ${i}`, at })),
      ...Array.from({ length: 40 }, (_, i) => ({ agentId, kind: "inactivity_penalty", delta: -3, reason: `клиент ${i}`, at })),
    ];
    await prisma.royalScoreEvent.createMany({ data: rows });

    const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { royalScoreStartingScore: true } });
    const starting = settings?.royalScoreStartingScore ?? 100;
    expect(await computeRoyalScore(agentId, now)).toBe(Math.min(100, Math.max(0, starting)));
    await prisma.royalScoreEvent.deleteMany({ where: { agentId } });
  });

  it("старая отрицательная цена снятого вида в Настройках не действует", async () => {
    const stale = { inactivity_penalty: -3, call_15min_missed: -5, lead_ignored: -5, photos_overdue: -2, deal_closed: 12 };
    const fakeDb = { settings: { findFirst: async () => ({ royalScoreEventPoints: stale }) } };
    const points = await loadEventPoints(fakeDb as unknown as Parameters<typeof loadEventPoints>[0]);
    for (const e of RETIRED) expect(points[e.key as keyof typeof points], e.key).toBe(0);
    expect(points.deal_closed).toBe(12);
  });

  it("сторож исходников: ни один путь не пишет снятый вид штрафа", () => {
    // Массовая передача, ручной скрипт, крон — неважно, кто зовёт: строки
    // `kind: "<снятый вид>"` в коде сервера нет. Чтение старых строк (where с `in`)
    // сюда не попадает; вернуть штраф можно только осознанно, через каталог.
    const retiredKeys = RETIRED.map((e) => e.key).join("|");
    const pattern = new RegExp(`kind:\\s*["'\`](${retiredKeys})["'\`]`);
    const root = path.resolve(__dirname, "../src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== "generated") walk(full);
        } else if (full.endsWith(".ts")) {
          readFileSync(full, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (pattern.test(line)) offenders.push(`${path.relative(root, full)}:${i + 1}`);
            });
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

describe("пустой KPI новичка — два правила в одном месте", () => {
  it("в рейтинге новичок ниже любого посчитанного, в раздаче — стартовые 100", () => {
    expect(kpiForRanking(null)).toBeLessThan(kpiForRanking(0));
    expect(kpiForRanking(87)).toBe(87);
    expect(kpiOrStartingScore(null)).toBe(100);
    expect(kpiOrStartingScore(40)).toBe(40);
  });

  it("сторож исходников: `kpi ?? <число>` только в lib/agentKpiOrder.ts", () => {
    // До 30.11.2026 правило было вписано числом в восемь мест, и в одном стоял 0,
    // в соседних 100, в рейтинге −1 — без слова о том, что это разные вопросы.
    const root = path.resolve(__dirname, "../src");
    const own = path.join(root, "lib", "agentKpiOrder.ts");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== "generated") walk(full);
        } else if (full.endsWith(".ts") && full !== own) {
          readFileSync(full, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (/\bkpi\s*\?\?\s*-?\d/.test(line)) offenders.push(`${path.relative(root, full)}:${i + 1}`);
            });
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

describe("«слабое место» не упрекает человека за пустой журнал", () => {
  const zero = { sales: 0, speed: 0, crm: 0, properties: 0, tasks: 0, discipline: 0 };
  const agents = [
    { id: "a", fullName: "Первый по порядку" },
    { id: "b", fullName: "Второй" },
  ];

  it("журнал пуст — нет данных (null), а не первый агент с суммой 0", () => {
    const map = new Map([
      ["a", { ...zero }],
      ["b", { ...zero }],
    ]);
    expect(pickWeakLink(agents, map)).toBeNull();
  });

  it("категория, где у всей команды 0, не сравнивается; сравниваются только живые", () => {
    const map = new Map([
      ["a", { ...zero, sales: 10, tasks: 4 }],
      ["b", { ...zero, sales: 20, tasks: 1 }],
    ]);
    const weak = pickWeakLink(agents, map);
    expect(weak?.agentId).toBe("b");
    expect(weak?.category).toBe("tasks");
  });
});

describe("рейтинг недели — среднее дневного счёта, а не сумма", () => {
  // Неделя в далёком будущем: в общей базе другие файлы пишут свои дневные счета
  // (mission-control-phase4 кладёт 999 999), и «пятёрка недели» сегодня могла бы
  // не включить нашего агента вовсе. Здесь в окне только наши строки.
  const future = new Date("2099-03-10T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;

  it("три дня по 100 — это 100, а не 300", async () => {
    const today = dushanbeStartOfToday(future);
    await prisma.kpiDailyScore.createMany({
      data: [0, 1, 2].map((d) => ({ agentId: boardAgentId, date: new Date(today.getTime() - d * day), score: 100 })),
    });
    const board = await loadWeeklyLeaderboard(future);
    const ours = board.find((e) => e.id === boardAgentId);
    expect(ours?.score).toBe(100);
  });

  it("при равном среднем порядок постоянный: по имени", async () => {
    const twinId = (
      await prisma.agent.create({ data: { fullName: `Абвгд ${tag}`, phone: `+99294${tag.slice(-6)}3`, role: "AGENT", passwordHash: "x" } })
    ).id;
    ids.push(twinId);
    const today = dushanbeStartOfToday(future);
    await prisma.kpiDailyScore.createMany({
      data: [0, 1, 2].map((d) => ({ agentId: twinId, date: new Date(today.getTime() - d * day), score: 100 })),
    });
    const board = await loadWeeklyLeaderboard(future);
    const order = board.filter((e) => e.id === twinId || e.id === boardAgentId).map((e) => e.id);
    expect(order).toEqual([twinId, boardAgentId]);
  });
});
