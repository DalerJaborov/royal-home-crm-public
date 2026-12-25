import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * РОЛИ ШАБНАМ «МОЗГ КОМПАНИИ» (28.11.2026): доступы по правам спрашивающего, подписки словами, итог дня,
 * фирменная карточка, текст без признаков ИИ. Выключатели — подменой (общую строку Settings не трогаем:
 * тесты сервера идут в два процесса на одной базе).
 */
const switchesOff = vi.hoisted(() => new Set<string>());
vi.mock("../src/lib/automationSwitches.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/automationSwitches.js")>();
  return {
    ...actual,
    automationSwitchOn: async (...a: Parameters<typeof actual.automationSwitchOn>) => (switchesOff.has(a[0]) ? false : actual.automationSwitchOn(...a)),
  };
});

const shared = await import("@royal-home/shared");
const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { getCallCoachingTool, getScoreEventsTool } = await import("../src/ai/assistant/tools/shabnamBrainTools.js");
const { shabnamSubscriptionTool } = await import("../src/ai/assistant/tools/shabnamSubscriptionTool.js");
const { findAssistantToolPlugin } = await import("../src/ai/assistant/tools/index.js");
const { isSubscribed, subscribersOf } = await import("../src/lib/shabnamRoles/subscriptions.js");
const { collectDailyRecap, dailyRecapText } = await import("../src/lib/shabnamRoles/dailyRecap.js");
const { cardSvg, renderCard, pickVariant } = await import("../src/lib/shabnamRoles/card.js");
const { plainHumanText, aiSignsIn } = await import("../src/lib/shabnamRoles/plainText.js");
const { snapshotRows } = await import("../src/lib/shabnamRoles/videoStatsSnapshot.js");

const runId = Date.now();
const agentIds: string[] = [];
const clientIds: string[] = [];
let agentA = "";
let agentB = "";
let director = "";

const actorOf = (id: string, role: string, perms: string[]) => ({
  id, role, canViewAllClients: role === "DIRECTOR", canViewPhone: false, canViewReports: false, canViewFinance: false,
  canViewAllDeals: false, canAssignClients: false, canEditForeignProperties: false, canModerate: false, canRequestChange: false,
  permissions: new Set(perms),
}) as never;

beforeAll(async () => {
  agentA = await createTestAgent(`Агент роли А ${runId}`);
  agentB = await createTestAgent(`Агент роли Б ${runId}`);
  director = await createTestAgent(`Директор роли ${runId}`, "DIRECTOR");
  agentIds.push(agentA, agentB, director);
  for (const [agentId, score] of [[agentA, 40], [agentA, 80], [agentB, 30]] as const) {
    const client = await prisma.client.create({
      data: { fullName: `Клиент роли ${runId} ${score}`, phone: `+99277${String(runId + score).slice(-7)}`, source: "PHONE_CALL", assignedAgentId: agentId, acceptedAt: new Date() },
    });
    clientIds.push(client.id);
    const call = await prisma.interaction.create({ data: { clientId: client.id, agentId, type: "CALL", notes: "звонок" } });
    await prisma.callAnalysis.create({
      data: {
        interactionId: call.id, agentId, score, greeted: true, foundNeed: score > 50, agreedNextStep: false,
        objections: ["дорого"], agreements: [], summary: "Клиент спросил цену", coaching: "Договоритесь о показе в конце звонка",
      },
    });
  }
  await prisma.royalScoreEvent.create({ data: { agentId: agentA, kind: `test-${runId}`, delta: 5, reason: "Показ проведён вовремя", sourceId: `s-${runId}` } });
});

afterAll(async () => {
  await prisma.callAnalysis.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.royalScoreEvent.deleteMany({ where: { agentId: { in: agentIds } } });
  await prisma.shabnamSubscription.deleteMany({ where: { agentId: { in: agentIds } } });
  await deleteAgentsWithTraces(agentIds);
  await prisma.$disconnect();
});

describe("выключатели в общем списке «Автоматика ИИ»", () => {
  it("все роли в списке, с подписями, своей группой, умолчание ВКЛ", () => {
    for (const key of shared.SHABNAM_ROLE_SWITCH_KEYS) {
      expect(shared.AUTOMATION_SWITCH_KEYS).toContain(key);
      expect(shared.AUTOMATION_SWITCH_LABELS[key].title.length).toBeGreaterThan(5);
      expect(shared.isAutomationSwitchOn(null, key)).toBe(key !== "shabnamGroupPrivateMemoryEnabled");
      expect(aiSignsIn(shared.AUTOMATION_SWITCH_LABELS[key].on)).toEqual([]);
    }
    expect(shared.AUTOMATION_SWITCH_GROUPS.find((g) => g.id === "shabnam")?.keys).toEqual(shared.SHABNAM_ROLE_SWITCH_KEYS);
  });
});

describe("доступы: права спрашивающего", () => {
  it("инструменты зарегистрированы у помощницы", () => {
    for (const name of ["get_call_coaching", "get_ad_performance", "get_property_interest", "get_post_showing_results", "get_score_events", "get_market_watch", "get_video_stats", "shabnam_subscription"]) {
      expect(findAssistantToolPlugin(name)).not.toBeNull();
    }
  });

  it("агент видит только свои звонки, даже назвав коллегу", async () => {
    const res = (await getCallCoachingTool.run({ days: 1, agent: `Агент роли Б ${runId}` }, { actor: actorOf(agentA, "AGENT", ["calls.ownTranscripts"]) })) as { n: number; scope: string; weakCalls: Array<{ agent: string }> };
    expect(res.scope).toBe("ваши");
    expect(res.n).toBe(2);
    expect(res.weakCalls.every((c) => c.agent.includes("роли А"))).toBe(true);
    expect(JSON.stringify(res)).not.toMatch(/\+992/);
  });

  it("директор видит выбранного агента; без права на звонки — отказ", async () => {
    const res = (await getCallCoachingTool.run({ days: 1, agent: `Агент роли Б ${runId}` }, { actor: actorOf(director, "DIRECTOR", ["calls.transcripts"]) })) as { n: number; avgScore: number };
    expect(res.n).toBe(1);
    expect(res.avgScore).toBe(30);
    const denied = (await getCallCoachingTool.run({}, { actor: actorOf(agentB, "AGENT", []) })) as { error?: string };
    expect(denied.error).toBeTruthy();
  });

  it("выключатель «видит всю CRM» закрывает инструменты", async () => {
    switchesOff.add("shabnamBrainAccessEnabled");
    try {
      const res = (await getScoreEventsTool.run({}, { actor: actorOf(agentA, "AGENT", []) })) as { error?: string };
      expect(res.error).toMatch(/выключил/);
    } finally {
      switchesOff.clear();
    }
  });

  it("баллы: свои с причиной", async () => {
    const res = (await getScoreEventsTool.run({ days: 1 }, { actor: actorOf(agentA, "AGENT", []) })) as { total: number; events: Array<{ reason: string }> };
    expect(res.total).toBe(5);
    expect(res.events[0]!.reason).toMatch(/Показ/);
  });
});

describe("подписки словами", () => {
  it("умолчания по роли: итог дня директору да, агенту нет; агенту разбор звонков да", async () => {
    expect(await isSubscribed(director, "DIRECTOR", "daily_recap")).toBe(true);
    expect(await isSubscribed(agentA, "AGENT", "daily_recap")).toBe(false);
    expect(await isSubscribed(agentA, "AGENT", "call_coach")).toBe(true);
  });

  it("«больше не присылай» и «присылай» меняют только своё; чужая роль не подписывается", async () => {
    const actor = actorOf(agentA, "AGENT", []);
    await shabnamSubscriptionTool.run({ action: "unsubscribe", topic: "call_coach" }, { actor });
    expect(await isSubscribed(agentA, "AGENT", "call_coach")).toBe(false);
    expect(await isSubscribed(agentB, "AGENT", "call_coach")).toBe(true);
    const denied = (await shabnamSubscriptionTool.run({ action: "subscribe", topic: "daily_recap" }, { actor })) as { error?: string };
    expect(denied.error).toBeTruthy();
    const list = (await shabnamSubscriptionTool.run({ action: "list" }, { actor })) as { subscriptions: Array<{ topic: string; on: boolean; source: string }> };
    expect(list.subscriptions.find((s) => s.topic === "call_coach")).toMatchObject({ on: false, source: "own" });
  });

  it("subscribersOf: только с Telegram", async () => {
    await prisma.agent.update({ where: { id: director }, data: { telegramChatId: `9${String(runId).slice(-9)}` } });
    const subs = await subscribersOf("daily_recap");
    expect(subs.map((s) => s.id)).toContain(director);
    expect(subs.map((s) => s.id)).not.toContain(agentA);
  });
});

describe("итог дня", () => {
  it("цифры из базы и текст без признаков ИИ", async () => {
    const n = await collectDailyRecap(new Date());
    expect(n.calls).toBeGreaterThanOrEqual(3);
    expect(n.rated).toBeGreaterThanOrEqual(3);
    const text = dailyRecapText(n);
    expect(text).toContain("Итог дня");
    expect(text).toMatch(/из 100/);
    expect(aiSignsIn(text.replace(/<[^>]+>/g, ""))).toEqual([]);
  });

  it("итог разбит на блоки с заголовками, одна строка — одна цифра", () => {
    const text = dailyRecapText({
      day: "2026-12-25", newClients: 5, showingsDone: 2, showingsTomorrow: 3, dealsClosed: [], calls: 40, rated: 12, avgScore: 57,
      bestCaller: { name: "Агент <А>", avg: 80, n: 3 }, weakestSkill: "приветствие", staleProperties: 7, adSpendTjs: 164, adConversations: 28,
    });
    const blocks = text.split("\n\n");
    expect(blocks.map((b) => b.split("\n")[0])).toEqual([
      "📊 <b>Итог дня, 2026-12-25</b>", "👥 <b>Клиенты</b>", "📞 <b>Звонки</b>", "🏠 <b>Объекты</b>", "📣 <b>Реклама</b>",
    ]);
    expect(blocks[4]).toBe("📣 <b>Реклама</b>\n• Потрачено: 164 с.\n• Переписок: 28\n• Одна переписка: примерно 6 с.");
    expect(text).toContain("Агент &lt;А&gt;");
    expect(text.length).toBeLessThan(1024);
  });

  it("тихий день — одна честная строка", () => {
    const text = dailyRecapText({
      day: "28.11.2026", newClients: 0, showingsDone: 0, showingsTomorrow: 2, dealsClosed: [], calls: 0, rated: 0, avgScore: null,
      bestCaller: null, weakestSkill: null, staleProperties: 0, adSpendTjs: 0, adConversations: 0,
    });
    expect(text).toMatch(/тихо/);
    expect(text.split("\n")).toHaveLength(1);
  });
});

describe("фирменная карточка", () => {
  it("подпись, дата, источник; без источника не собирается; PNG рисуется", async () => {
    const svg = cardSvg({ kicker: "Итог дня", title: "Показов сегодня: 7", metrics: [{ label: "показов", value: "7" }], source: "Источник: CRM, n = 31" });
    expect(svg).toContain("Шабнам · Royal Home");
    expect(svg).toContain("n = 31");
    expect(() => cardSvg({ kicker: "x", title: "y", source: " " })).toThrow();
    const png = await renderCard({ kicker: "Итог дня", title: "Показов: 7", source: "Источник: CRM, n = 1", variant: 1 });
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(pickVariant("recap:28.11.2026")).not.toBe(pickVariant("recap:29.11.2026"));
  });
});

describe("текст без признаков ИИ", () => {
  it("постобработка убирает тире, «Конечно!» и шаблонную концовку; сторож краснеет на поломке", () => {
    const raw = "Конечно! Вот итог — 7 показов!! Надеюсь, это поможет.";
    const out = plainHumanText(raw);
    expect(out).toBe("Вот итог, 7 показов!");
    expect(aiSignsIn(out)).toEqual([]);
    expect(aiSignsIn(raw).length).toBeGreaterThanOrEqual(3);
  });
});

describe("снимок просмотров роликов", () => {
  it("строки только с числами, ключ ролика объекта и свободного ролика", () => {
    const rows = snapshotRows({
      fetchedAt: "", platforms: [], byHour: [],
      posts: [{ propertyId: "p1", shortId: 140, title: "ОБ", publishedAt: null, publishHour: null, stats: [
        { channel: "INSTAGRAM", views: 1200, likes: 30, comments: 2, url: null, avgWatchSec: null, skipRate: null, watchedShare: null, note: null },
        { channel: "TIKTOK", views: null, likes: null, comments: null, url: null, avgWatchSec: null, skipRate: null, watchedShare: null, note: "нет" },
      ] }],
      freeVideos: [{ id: "free:1", title: "Промо", publishedAt: null, publishHour: null, stats: [
        { channel: "YOUTUBE", views: 50, likes: null, comments: null, url: null, avgWatchSec: null, skipRate: null, watchedShare: null, note: null },
      ] }],
    }, "2026-11-28");
    expect(rows.map((r) => `${r.postKey}|${r.channel}|${r.views}`)).toEqual(["property:p1|INSTAGRAM|1200", "free:1|YOUTUBE|50"]);
  });
});
