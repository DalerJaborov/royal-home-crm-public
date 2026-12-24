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
  orderByKpiQueue,
  pickStrongestAvailableAgent,
  receiverRingByKpi,
} from "../src/services/leads/selection.js";
import { routeTransferTarget } from "../src/lib/clientTransfer.js";
import { buildRoyalScoreView } from "../src/lib/royalScore.js";
import { generateScoreAdvice, resetScoreAdviceThrottle } from "../src/lib/scoreRecommendation.js";

const tag = String(Date.now()).slice(-7);
let strong = "";
let weak = "";
let fresh = "";
let rookie = "";
const clientIds: string[] = [];
/**
 * Исключить всех, кроме названных, — свежим запросом на КАЖДЫЙ вызов. Снимок в
 * beforeAll не видел агентов, которых параллельный файл заводит позже на той же
 * базе, и они попадали в очередь (класс «параллельные тесты на одной базе»).
 */
const exceptMine = async (keep: string[]) =>
  (await prisma.agent.findMany({ where: { id: { notIn: keep } }, select: { id: true } })).map((a) => a.id);
const mine = () => [strong, weak, fresh, rookie];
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
      phone: `+99293${tag.slice(-5)}${String(clientIds.length).padStart(2, "0")}`,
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
        data: { fullName: `${name} ${tag}`, phone: `+99292${tag.slice(-5)}${String(n).padStart(2, "0")}`, role: "AGENT", passwordHash: "x", kpi, lastSeenAt: new Date() },
      })
    ).id;
  strong = await mk("Сильный аудита", 1, 95);
  weak = await mk("Слабый аудита", 2, 40);
  fresh = await mk("Новичок аудита", 3, null);
  // Новичок без KPI и без единой заявки: давность 0 — круг сам по себе поставил бы его первым.
  rookie = await mk("Новичок без заявок аудита", 4, null);
  // Слабому не давали дольше всех, сильному — давно, новичку — только что.
  await assignedAt(weak, 600);
  await assignedAt(strong, 300);
  await assignedAt(fresh, 1);
});

afterAll(async () => {
  if (saved) await settings(saved);
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.royalScoreEvent.deleteMany({ where: { agentId: { in: mine() } } });
  await prisma.agent.deleteMany({ where: { id: { in: mine() } } });
});

beforeEach(() => {
  gemini.calls = 0;
  gemini.result = null;
  resetScoreAdviceThrottle();
});

describe("раздача и порядок при включении Royal Score", () => {
  it("round_robin при пороге 0: заявку получает тот, кому дольше не давали, даже с низким счётом", async () => {
    await settings({ leadDistributionStrategy: "round_robin", kpiMinThreshold: 0 });
    expect(await pickAgentForLead(await exceptMine([strong, weak, fresh]), "BUYER")).toBe(weak);
    await prisma.agent.update({ where: { id: weak }, data: { kpi: 0 } });
    try {
      expect(await pickAgentForLead(await exceptMine([strong, weak, fresh]), "BUYER")).toBe(weak);
    } finally {
      await prisma.agent.update({ where: { id: weak }, data: { kpi: 40 } });
    }
  });

  it("рубильник выключен (умолчание): отказ, «сильному», портфель и спор хозяев объектов идут по кругу", async () => {
    await settings({ kpiAffectsOrder: false, royalScoreEnabled: true });
    const three = await exceptMine([strong, weak, fresh]);
    expect(await pickNextAgentByKpiQueue(three)).toBe(weak);
    expect(await pickStrongestAvailableAgent(three)).toBe(weak);
    expect((await receiverRingByKpi(three, "desc"))[0]).toBe(weak);
    // assignment.ts: спор хозяев подходящих объектов — тот же круг.
    expect(await orderByKpiQueue([strong, weak])).toEqual([weak, strong]);
  });

  it("рубильник включён: прежний порядок по счёту", async () => {
    await settings({ kpiAffectsOrder: true, royalScoreEnabled: true });
    // Новичок без счёта в очереди передачи стоит на стартовом счёте (100, уровень выше
    // 95) — правило раздачи из lib/agentKpiOrder.ts; здесь сравниваем двух посчитанных.
    const two = await exceptMine([strong, weak]);
    try {
      expect(await pickNextAgentByKpiQueue(two)).toBe(strong);
      expect(await pickStrongestAvailableAgent(await exceptMine([strong, weak, fresh, rookie]))).toBe(strong);
      expect((await receiverRingByKpi(two, "desc"))[0]).toBe(strong);
      expect((await receiverRingByKpi(two, "asc"))[0]).toBe(weak);
      expect(await orderByKpiQueue([weak, strong])).toEqual([strong, weak]);
    } finally {
      await settings({ kpiAffectsOrder: false });
    }
  });

  it("рубильник включён, но Royal Score выключен — порядок по кругу (счёт не считается)", async () => {
    await settings({ kpiAffectsOrder: true, royalScoreEnabled: false });
    try {
      expect(await orderByKpiQueue([strong, weak])).toEqual([weak, strong]);
    } finally {
      await settings({ kpiAffectsOrder: false, royalScoreEnabled: saved?.royalScoreEnabled ?? true });
    }
  });

  it("«сильному»: новичок без KPI и без единой заявки — последний при любом положении рубильника", async () => {
    const pool = await exceptMine([strong, weak, rookie]);
    for (const on of [false, true]) {
      await settings({ kpiAffectsOrder: on, royalScoreEnabled: true });
      try {
        const picked = await pickStrongestAvailableAgent(pool);
        expect(picked, `рубильник ${on}`).not.toBe(rookie);
        // Остались только двое посчитанных — тоже не новичок.
        expect(await pickStrongestAvailableAgent(await exceptMine([weak, rookie])), `рубильник ${on}`).toBe(weak);
      } finally {
        await settings({ kpiAffectsOrder: false });
      }
    }
    // Если кроме новичка никого — клиент всё же уходит ему, а не в никуда.
    expect(await pickStrongestAvailableAgent(await exceptMine([rookie]))).toBe(rookie);
  });

  it("«сильному» при равном счёте — кому дольше не давали, а не первому из базы", async () => {
    await settings({ kpiAffectsOrder: true, royalScoreEnabled: true });
    await prisma.agent.updateMany({ where: { id: { in: [strong, weak] } }, data: { kpi: 100 } });
    try {
      expect(await pickStrongestAvailableAgent(await exceptMine([strong, weak, fresh, rookie]))).toBe(weak);
      expect(await pickStrongestAvailableAgent(await exceptMine([strong, fresh, rookie]))).toBe(strong);
    } finally {
      await prisma.agent.update({ where: { id: strong }, data: { kpi: 95 } });
      await prisma.agent.update({ where: { id: weak }, data: { kpi: 40 } });
      await settings({ kpiAffectsOrder: false });
    }
  });

  it("подпись передачи «нужен другой подход» говорит правду о том, как выбрали", async () => {
    await settings({ kpiAffectsOrder: false, royalScoreEnabled: true });
    const off = await routeTransferTarget("NEEDS_DIFFERENT_APPROACH", "нет-клиента", rookie);
    expect(off.kind === "agent" && off.explain).toBe("следующий агент по очереди");
    await settings({ kpiAffectsOrder: true });
    try {
      const on = await routeTransferTarget("NEEDS_DIFFERENT_APPROACH", "нет-клиента", rookie);
      expect(on.kind === "agent" && on.explain).toContain("Royal Score");
    } finally {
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

  it("при равном счёте место общее: у двух агентов со 100 одно и то же место", async () => {
    await prisma.agent.updateMany({ where: { id: { in: [strong, weak] } }, data: { kpi: 100 } });
    try {
      const [a, b] = await Promise.all([buildRoyalScoreView(weak), buildRoyalScoreView(strong)]);
      expect(a?.rank).toBe(b?.rank);
      expect(a?.companyRank).toBe(b?.companyRank);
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
