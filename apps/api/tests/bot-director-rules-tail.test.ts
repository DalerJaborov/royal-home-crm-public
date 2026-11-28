import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomInt, randomUUID } from "node:crypto";

/**
 * ХВОСТЫ РЕВЬЮ #525 (29.11.2026, docs/journal/2026-11-29-director-rules-tail.md):
 *  п.6 — поправка, разошедшаяся с обновлённой фразой бота, помечается «не действует» и даёт директору ОДИН сигнал;
 *  п.7 — поиск переписки по словам идёт по триграммному индексу слов сообщений, а не перебором всего JSON;
 *  п.9 — разбор узнаёт строки выключенных и заменённых поправок.
 *
 * Поправки здесь — на шаг «фото и видео пришлёт агент» (photo_by_agent): другие тесты смотрят только КЛЮЧ этого шага,
 * не его текст. Действующей в базе здесь лежит только поправка, НЕ проходящая проверку текста, — бот такую не применяет,
 * соседние прогоны на той же базе её не чувствуют. Здоровые поправки — только выключенные.
 */

const { prisma } = await import("../src/db.js");
const rules = await import("../src/lib/botDirectorRules.js");
const store = await import("../src/lib/botDirectorRuleStore.js");
const health = await import("../src/lib/botDirectorRuleHealth.js");
const explain = await import("../src/lib/botConversationExplain.js");
const { invalidateAgentAccess, loadAgentAccess } = await import("../src/auth/middleware.js");
await import("../src/ai/assistant/tools/index.js");
const { findAssistantToolPlugin } = await import("../src/ai/assistant/tools/index.js");
const { actorFromAccess } = await import("../src/ai/assistant/actor.js");
const { cleanupAssistantActionAgents } = await import("./helpers/assistantActionFixture.js");

const runId = `${Date.now()}`.slice(-7) + randomInt(100, 999);
const KEY = "photo_by_agent";
const GOOD = { textRu: "Фото и видео объекта вам пришлёт агент.", textTg: "Акс ва видеои объектро агент ба шумо мефиристад." };
const BROKEN_Q = { ...GOOD, textRu: "Фото и видео объекта пришлёт агент?" };
const BROKEN_DIGITS = { ...GOOD, textRu: "Фото и видео объекта пришлёт агент, номер 9001." };
const ACTOR = `tail-${runId}`;
const ruleIds: string[] = [];
const conversationIds: string[] = [];
const agentIds: string[] = [];
let alertSwitchBefore: boolean | null = null;

async function makeRule(data: { status: string; textRu: string; textTg: string; disabledAt?: Date | null; brokenSignalKey?: string | null }) {
  const row = await prisma.botDirectorRule.create({ data: { stepKey: KEY, mode: "replace", reason: `тест хвостов ${runId}`,
    createdById: ACTOR, createdByName: "Тест", controls: [], ...data } });
  ruleIds.push(row.id);
  return row;
}
const alertsOf = (id: string) => prisma.pendingDirectorAlert.findMany({ where: { tag: `director-rule-health-${id}` } });
const rowOf = (id: string) => prisma.botDirectorRule.findUniqueOrThrow({ where: { id }, select: { id: true, number: true, stepKey: true, mode: true,
  textRu: true, textTg: true, controls: true, brokenSignalKey: true } });

beforeAll(async () => {
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { botDirectorRuleBrokenAlertEnabled: true } });
  alertSwitchBefore = settings?.botDirectorRuleBrokenAlertEnabled ?? null;
});

afterAll(async () => {
  rules.invalidateDirectorRulesCache();
  await prisma.pendingDirectorAlert.deleteMany({ where: { tag: { in: ruleIds.map(id => `director-rule-health-${id}`) } } });
  await prisma.botDirectorRule.deleteMany({ where: { id: { in: ruleIds } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  if (alertSwitchBefore !== null) await prisma.settings.update({ where: { id: "singleton" }, data: { botDirectorRuleBrokenAlertEnabled: alertSwitchBefore } });
  await cleanupAssistantActionAgents(agentIds);
});

describe("п.6: поправка разошлась с фразой бота", () => {
  it("здоровье: сломанный текст, разошедшиеся примеры, здоровая; отпечаток стоек и меняется с поломкой", () => {
    const ok = rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...GOOD, controls: [] });
    expect(ok).toEqual({ state: "ok", problems: [], signalKey: null });

    const brokenA = rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...BROKEN_Q, controls: [] });
    expect(brokenA.state).toBe("broken");
    expect(brokenA.problems.join(" ")).toContain("«?» нельзя");
    expect(rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...BROKEN_Q }).signalKey).toBe(brokenA.signalKey);
    const brokenB = rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...BROKEN_DIGITS });
    expect(brokenB.state).toBe("broken");
    expect(brokenB.signalKey).not.toBe(brokenA.signalKey);
    // Шаг исчез из кода — тоже «не действует».
    expect(rules.directorRuleHealth({ stepKey: "step_gone_from_code", mode: "replace", ...GOOD }).state).toBe("broken");

    const controls = rules.buildDirectorRuleControls({ stepKey: KEY, mode: "replace", ...GOOD });
    const tampered = controls.map((c, i) => (i === 0 ? { ...c, expected: "Так директор видел при включении." } : c));
    const diverged = rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...GOOD, controls: tampered });
    expect(diverged.state).toBe("diverged");
    expect(diverged.problems[0]).toContain("было «Так директор видел при включении.»");
    expect(rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...GOOD, controls }).state).toBe("ok");
  });

  it("список: действующая по записи, но сломанная — «не действует: …»; выключенный рубильник — тоже; выключенная — без пометки", () => {
    const base = { id: randomUUID(), number: 1, stepKey: KEY, mode: "replace", status: "ACTIVE", replacesId: null, reason: "р",
      sourceConversationId: null, controls: [], createdById: ACTOR, createdByName: "Тест", createdAt: new Date(), updatedAt: new Date(),
      disabledAt: null, disabledById: null, disabledByName: null, brokenSignalKey: null };
    const broken = store.directorRuleView({ ...base, ...BROKEN_Q } as never);
    expect(broken.statusWords).toBe("не действует");
    expect(broken.notActing).toMatch(/^не действует: .*«\?» нельзя.*Перепишите поправку или откатите её\.$/u);
    const switchedOff = store.directorRuleView({ ...base, ...GOOD } as never, null, false);
    expect(switchedOff.notActing).toContain("выключены рубильником");
    expect(store.directorRuleView({ ...base, ...GOOD } as never).notActing).toBeNull();
    expect(store.directorRuleView({ ...base, ...GOOD } as never).statusWords).toBe("действует");
    expect(store.directorRuleView({ ...base, ...BROKEN_Q, status: "OFF" } as never).notActing).toBeNull();
  });

  it("текст сигнала: какая поправка, почему, что сделать; без длинных тире", () => {
    const h = rules.directorRuleHealth({ stepKey: KEY, mode: "replace", ...BROKEN_Q });
    const text = health.directorRuleHealthAlertText({ number: 41, stepKey: KEY }, h);
    expect(text.title).toBe("Поправка бота №41 не действует");
    expect(text.body).toContain("«фото и видео пришлёт агент»");
    expect(text.body).toContain("«?» нельзя");
    expect(text.body).toContain("перепишите поправку");
    expect(text.body).toContain("откати поправку №41");
    expect(`${text.title} ${text.body}`).not.toMatch(/[—–]/u);
  });

  it("один сигнал на поломку: повтор и гонка двух процессов не шлют второй; новая поломка — новый; починилась — отметка снята", async () => {
    const rule = await makeRule({ status: "ACTIVE", ...BROKEN_Q });
    const first = await rowOf(rule.id);
    expect(await health.processDirectorRuleHealthRows([first])).toEqual({ signaled: 1, cleared: 0 });
    const alerts = await alertsOf(rule.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "oversight", level: "APPROVAL", urgent: false, url: "/settings?tab=bot&task=answers" });
    expect([...alerts[0]!.recipientRoles].sort()).toEqual(["ADMIN", "DIRECTOR"]);
    expect(alerts[0]!.title).toBe(`Поправка бота №${rule.number} не действует`);

    // Тот же отпечаток уже записан — тик молчит.
    expect(await health.processDirectorRuleHealthRows([await rowOf(rule.id)])).toEqual({ signaled: 0, cleared: 0 });
    // Второй процесс со старым снимком строки (отметки ещё не видел) — условная запись не даёт второго сигнала.
    expect(await health.processDirectorRuleHealthRows([first])).toEqual({ signaled: 0, cleared: 0 });
    expect(await alertsOf(rule.id)).toHaveLength(1);

    // Другая поломка (другой отпечаток) — один новый сигнал.
    await prisma.botDirectorRule.update({ where: { id: rule.id }, data: { textRu: BROKEN_DIGITS.textRu } });
    expect(await health.processDirectorRuleHealthRows([await rowOf(rule.id)])).toEqual({ signaled: 1, cleared: 0 });
    expect(await alertsOf(rule.id)).toHaveLength(2);

    // Выключенная поправка сигнала не получает (отметку ставит только действующая).
    const off = await makeRule({ status: "OFF", ...BROKEN_Q, disabledAt: new Date() });
    expect(await health.processDirectorRuleHealthRows([await rowOf(off.id)])).toEqual({ signaled: 0, cleared: 0 });
    expect(await alertsOf(off.id)).toHaveLength(0);

    // Здорова с отметкой — отметка снимается: новая поломка будет сказана заново.
    const healed = await makeRule({ status: "OFF", ...GOOD, disabledAt: new Date(), brokenSignalKey: "old" });
    expect(await health.processDirectorRuleHealthRows([await rowOf(healed.id)])).toEqual({ signaled: 0, cleared: 1 });
    expect((await rowOf(healed.id)).brokenSignalKey).toBeNull();
    await prisma.botDirectorRule.update({ where: { id: rule.id }, data: { status: "OFF", disabledAt: new Date() } });
  });

  it("рубильник выключен — тик ничего не делает", async () => {
    const rule = await makeRule({ status: "ACTIVE", ...BROKEN_DIGITS });
    try {
      await prisma.settings.upsert({ where: { id: "singleton" }, update: { botDirectorRuleBrokenAlertEnabled: false },
        create: { id: "singleton", botDirectorRuleBrokenAlertEnabled: false } });
      expect(await health.runDirectorRuleHealthTick()).toEqual({ action: "off", checked: 0, signaled: 0, cleared: 0 });
      expect(await alertsOf(rule.id)).toHaveLength(0);
      expect((await rowOf(rule.id)).brokenSignalKey).toBeNull();
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { botDirectorRuleBrokenAlertEnabled: alertSwitchBefore ?? true } });
      await prisma.botDirectorRule.update({ where: { id: rule.id }, data: { status: "OFF", disabledAt: new Date() } });
    }
  });
});

describe("п.7: поиск переписки по словам — по индексу", () => {
  it("индекс по словам сообщений есть, и выражение поиска совпадает с ним (план называет индекс)", async () => {
    const rows = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'BotConversation_message_content_trgm_idx'`;
    expect(rows[0]?.indexdef, "индекса нет — миграция 20261129120000_director_rules_tail не применена или его снесли").toBeDefined();
    expect(rows[0]!.indexdef).toContain("gin_trgm_ops");
    expect(rows[0]!.indexdef).toContain("jsonb_path_query_array");

    // Перебор выключен: если выражение запроса разошлось с выражением индекса, плана с индексом не будет.
    const plan = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      return tx.$queryRawUnsafe<Array<{ "QUERY PLAN": string }>>(
        `EXPLAIN SELECT "id" FROM "BotConversation" WHERE ${explain.MESSAGE_CONTENT_SEARCH_EXPR.sql} ILIKE '%проверка индекса%'`);
    });
    expect(plan.map(row => row["QUERY PLAN"]).join("\n")).toContain("BotConversation_message_content_trgm_idx");
    // И сам запрос поиска строится из того же выражения.
    expect(explain.conversationQuoteSearchSql("проверка", new Date()).sql).toContain(explain.MESSAGE_CONTENT_SEARCH_EXPR.sql);
  });

  it("находит по словам сообщения без учёта регистра; служебные поля сообщения не ищутся", async () => {
    const at = new Date().toISOString();
    const hit = await prisma.botConversation.create({ data: { channel: "FACEBOOK", subscriberId: `tail-hit-${runId}`, name: null,
      lastMessageAt: new Date(), messages: [{ role: "user", content: `Хочу Квартиру У Парка ${runId}`, at }] } });
    const meta = await prisma.botConversation.create({ data: { channel: "FACEBOOK", subscriberId: `tail-meta-${runId}`, name: null,
      lastMessageAt: new Date(), messages: [{ role: "assistant", content: "Здравствуйте", at, by: { kind: "agent", agentName: `Служебное имя ${runId}` } }] } });
    conversationIds.push(hit.id, meta.id);
    const found = await explain.findBotConversations({ quotes: [`хочу квартиру у парка ${runId}`] });
    expect(found.map(c => c.id)).toEqual([hit.id]);
    expect(await explain.findBotConversations({ quotes: [`Служебное имя ${runId}`] })).toEqual([]);
  });
});

describe("п.9: разбор узнаёт строки выключенных поправок", () => {
  it("строка выключенной поправки узнаётся как поправка №… и помечена «уже не действует»", async () => {
    const off = await makeRule({ status: "OFF", textRu: `Фото и видео объекта пришлёт агент ${runId}.`, textTg: GOOD.textTg, disabledAt: new Date() });
    rules.invalidateDirectorRulesCache();
    const spoken = await rules.loadSpokenDirectorRules();
    expect(spoken.find(r => r.number === off.number)).toMatchObject({ status: "OFF", stepKey: KEY });

    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const conv = await prisma.botConversation.create({ data: { channel: "FACEBOOK", subscriberId: `tail-explain-${runId}`, name: null,
      lastMessageAt: new Date(), messages: [
        { role: "user", content: "Фото есть?", at: at(5) },
        { role: "assistant", content: off.textRu!, at: at(4), by: { kind: "bot" } },
      ] } });
    conversationIds.push(conv.id);
    const out = await explain.explainBotConversation(conv.id, { canViewPhone: true, rules: spoken });
    const bot = out!.tail.find(entry => entry.who === "бот")!;
    expect(bot.fromOperatorPhrases).toBe(true);
    expect(bot.botSteps![0]).toMatchObject({ step: KEY, ruleNumber: off.number, ruleActive: false });

    // Через инструмент Шабнам — тем же путём.
    const director = await prisma.agent.create({ data: { fullName: `Директор хвостов ${runId}`, phone: `+99293${randomInt(1_000_000, 9_999_999)}`,
      role: "DIRECTOR", passwordHash: "x" } });
    agentIds.push(director.id);
    invalidateAgentAccess(director.id);
    const access = (await loadAgentAccess(director.id))!;
    const tool = findAssistantToolPlugin("explain_bot_conversation")!;
    const result = (await tool.run({ conversationId: conv.id }, { actor: actorFromAccess(director.id, access, "crm-private") })) as {
      conversation: { tail: Array<{ who: string; botSteps?: Array<{ ruleNumber?: number; ruleActive?: boolean }> }> } };
    const line = result.conversation.tail.find(entry => entry.who === "бот")!.botSteps![0]!;
    expect(line).toMatchObject({ ruleNumber: off.number, ruleActive: false });
  });
});
