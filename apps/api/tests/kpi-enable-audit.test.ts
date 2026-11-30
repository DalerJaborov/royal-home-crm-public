/**
 * АУДИТ ВКЛЮЧЕНИЯ ROYAL SCORE (30.11.2026). Решение Нозы РОП: первый месяц KPI
 * только показывает, кто как работает, — ни раздачу, ни передачи не трогает.
 *
 *  1. Раздача round_robin при пороге 0 KPI не читает: агент с нулевым счётом
 *     получает заявку наравне со всеми.
 *  2. Рубильник Settings.kpiAffectsOrder (умолчание — выключен): отказ клиента,
 *     «сильному агенту», раздача портфеля идут по кругу; включён — по счёту.
 *  3. «Сильному агенту» при равном счёте — по кругу, а не первому из выборки базы.
 *  4. Пустой KPI новичка = Settings.royalScoreStartingScore, а не зашитые 100:
 *     кабинет (score) и живой счёт (liveScore) совпадают.
 *  5. Совет ИИ в кабинете: после неудачи автоматический запрос молчит.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const gemini = vi.hoisted(() => ({ calls: 0, fail: false, result: null as null | { advice: string } }));
vi.mock("../src/ai/geminiClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/geminiClient.js")>()),
  callGemini: async () => {
    gemini.calls += 1;
    if (gemini.fail) throw new Error("сеть");
    return gemini.result;
  },
}));

import { prisma } from "../src/db.js";
import {
  pickAgentForLead,
  pickNextAgentByKpiQueue,
  pickStrongestAvailableAgent,
  receiverRingByKpi,
} from "../src/services/leads/selection.js";
import { buildRoyalScoreView } from "../src/lib/royalScore.js";
import { generateScoreAdvice, resetScoreAdviceThrottle } from "../src/lib/scoreRecommendation.js";

const tag = String(Date.now()).slice(-7);
let strong = "";
let weak = "";
let fresh = "";
const clientIds: string[] = [];
let others: string[] = [];
let saved: {
  kpiAffectsOrder: boolean;
  leadDistributionStrategy: string;
  kpiMinThreshold: number;
  royalScoreStartingScore: number;
  royalScoreEnabled: boolean;
} | null = null;

const settings = (data: Record<string, unknown>) => prisma.settings.update({ where: { id: "singleton" }, data });

/** Последнее назначение агенту — от него считается «кому дольше не давали». */
async function assignedAt(agentId: string, minutesAgo: number) {
  const c = await prisma.client.create({
    data: {
      fullName: `Клиент аудита ${tag} ${clientIds.length}`,
      phone: `+99293${tag}${clientIds.length}`,
      source: "PHONE_CALL",
      assignedAgentId: agentId,
      assignedAt: new Date(Date.now() - minutesAgo * 60_000),
      acceptedAt: new Date(Date.now() - minutesAgo * 60_000),
    },
  });
  clientIds.push(c.id);
}

beforeAll(async () => {
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  saved = {
    kpiAffectsOrder: s.kpiAffectsOrder,
    leadDistributionStrategy: s.leadDistributionStrategy,
    kpiMinThreshold: s.kpiMinThreshold,
    royalScoreStartingScore: s.royalScoreStartingScore,
    royalScoreEnabled: s.royalScoreEnabled,
  };
  const mk = async (name: string, n: number, kpi: number | null) =>
    (
      await prisma.agent.create({
        data: { fullName: `${name} ${tag}`, phone: `+99292${tag}${n}`, role: "AGENT", passwordHash: "x", kpi, lastSeenAt: new Date() },
      })
    ).id;
  others = (await prisma.agent.findMany({ select: { id: true } })).map((a) => a.id);
  strong = await mk("Сильный аудита", 1, 95);
  weak = await mk("Слабый аудита", 2, 40);
  fresh = await mk("Новичок аудита", 3, null);
  // Слабому не давали дольше всех, сильному — давно, новичку — только что.
  await assignedAt(weak, 600);
  await assignedAt(strong, 300);
  await assignedAt(fresh, 1);
});

afterAll(async () => {
  if (saved) await settings(saved);
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.royalScoreEvent.deleteMany({ where: { agentId: { in: [strong, weak, fresh] } } });
  await prisma.agent.deleteMany({ where: { id: { in: [strong, weak, fresh] } } });
});

beforeEach(() => {
  gemini.calls = 0;
  gemini.result = null;
  resetScoreAdviceThrottle();
});

describe("раздача и порядок при включении Royal Score", () => {
  it("round_robin при пороге 0: заявку получает тот, кому дольше не давали, даже с низким счётом", async () => {
    await settings({ leadDistributionStrategy: "round_robin", kpiMinThreshold: 0 });
    expect(await pickAgentForLead(others, "BUYER")).toBe(weak);
    await prisma.agent.update({ where: { id: weak }, data: { kpi: 0 } });
    try {
      expect(await pickAgentForLead(others, "BUYER")).toBe(weak);
    } finally {
      await prisma.agent.update({ where: { id: weak }, data: { kpi: 40 } });
    }
  });

  it("рубильник выключен (умолчание): отказ, «сильному» и портфель идут по кругу", async () => {
    await settings({ kpiAffectsOrder: false });
    expect(await pickNextAgentByKpiQueue(others)).toBe(weak);
    expect(await pickStrongestAvailableAgent(others)).toBe(weak);
    expect((await receiverRingByKpi(others, "desc"))[0]).toBe(weak);
  });

  it("рубильник включён: прежний порядок по счёту", async () => {
    await settings({ kpiAffectsOrder: true });
    // Новичок без счёта в очереди передачи стоит на стартовом счёте (100, уровень выше
    // 95) — правило раздачи из lib/agentKpiOrder.ts; здесь сравниваем двух посчитанных.
    const two = [...others, fresh];
    try {
      expect(await pickNextAgentByKpiQueue(two)).toBe(strong);
      expect(await pickStrongestAvailableAgent(others)).toBe(strong);
      expect((await receiverRingByKpi(two, "desc"))[0]).toBe(strong);
      expect((await receiverRingByKpi(two, "asc"))[0]).toBe(weak);
    } finally {
      await settings({ kpiAffectsOrder: false });
    }
  });

  it("«сильному» при равном счёте — кому дольше не давали, а не первому из базы", async () => {
    await settings({ kpiAffectsOrder: true });
    await prisma.agent.updateMany({ where: { id: { in: [strong, weak] } }, data: { kpi: 100 } });
    try {
      // Новичок без счёта — последний и при равенстве остальных.
      expect(await pickStrongestAvailableAgent(others)).toBe(weak);
      expect(await pickStrongestAvailableAgent([...others, weak])).toBe(strong);
    } finally {
      await prisma.agent.update({ where: { id: strong }, data: { kpi: 95 } });
      await prisma.agent.update({ where: { id: weak }, data: { kpi: 40 } });
      await settings({ kpiAffectsOrder: false });
    }
  });
});

describe("стартовый счёт — из Настроек, одно правило", () => {
  it("новичок без KPI: кабинет показывает тот же стартовый счёт, что живой счёт", async () => {
    await settings({ royalScoreStartingScore: 50, royalScoreEnabled: true });
    try {
      const view = await buildRoyalScoreView(fresh);
      expect(view?.liveScore).toBe(50);
      expect(view?.score).toBe(50);
    } finally {
      await settings({ royalScoreStartingScore: saved?.royalScoreStartingScore ?? 100 });
    }
  });

  it("при равном счёте у всех место общее — первое", async () => {
    await prisma.agent.updateMany({ where: { id: { in: [strong, weak] } }, data: { kpi: 100 } });
    try {
      const top = (await prisma.agent.findMany({ where: { role: "AGENT", isActive: true }, select: { kpi: true } })).some(
        (a) => (a.kpi ?? -1) > 100
      );
      const view = await buildRoyalScoreView(weak);
      if (!top) expect(view?.rank).toBe(1);
    } finally {
      await prisma.agent.update({ where: { id: strong }, data: { kpi: 95 } });
      await prisma.agent.update({ where: { id: weak }, data: { kpi: 40 } });
    }
  });
});

describe("совет ИИ в кабинете не устраивает лавину вызовов", () => {
  const breakdown = { sales: 0, speed: 0, crm: 0, properties: 0, tasks: 0, discipline: 0 };

  it("после неудачи повторное открытие кабинета модель не зовёт", async () => {
    expect(await generateScoreAdvice(strong, 100, breakdown, [])).toBeNull();
    expect(await generateScoreAdvice(strong, 100, breakdown, [])).toBeNull();
    expect(await generateScoreAdvice(strong, 100, breakdown, [])).toBeNull();
    expect(gemini.calls).toBe(1);
  });

  it("кнопка «Обновить» — не чаще раза в минуту", async () => {
    gemini.result = { advice: "Позвоните двум новым клиентам до обеда." };
    expect((await generateScoreAdvice(strong, 100, breakdown, [], { manual: true }))?.text).toContain("Позвоните");
    expect(await generateScoreAdvice(strong, 100, breakdown, [], { manual: true })).toBeNull();
    expect(gemini.calls).toBe(1);
  });

  it("исключение модели не роняет кабинет", async () => {
    gemini.fail = true;
    try {
      await expect(generateScoreAdvice(weak, 100, breakdown, [])).resolves.toBeNull();
    } finally {
      gemini.fail = false;
    }
  });
});
