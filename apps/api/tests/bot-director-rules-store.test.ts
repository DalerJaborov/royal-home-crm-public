import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomInt } from "node:crypto";
import type { PermissionId } from "@royal-home/shared";

/**
 * ПОПРАВКИ ДИРЕКТОРА К СЛОВАМ БОТА — база, брокер, Шабнам, REST (28.11.2026, docs/bot-director-control.md).
 *
 * Все поправки здесь — на шаг «в Душанбе варианты есть» (stock_yes): его текст не проверяет ни один другой тест, а
 * прогон идёт в два процесса на одной базе, и действующая поправка видна всем ходам бота. Поправки живут минимально и
 * убираются в afterAll.
 */

const { app } = await import("../src/app.js");
const { prisma } = await import("../src/db.js");
const { signAccessToken } = await import("../src/auth/jwt.js");
const { grantElevation, revokeElevation } = await import("../src/lib/stepUp.js");
const { invalidateAgentAccess, loadAgentAccess } = await import("../src/auth/middleware.js");
await import("../src/ai/assistant/tools/index.js");
const { findAssistantToolPlugin, listAssistantToolPlugins } = await import("../src/ai/assistant/tools/index.js");
const { BOT_RULE_TOOL_NAMES } = await import("../src/ai/assistant/tools/botRuleTools.js");
const { actorFromAccess } = await import("../src/ai/assistant/actor.js");
const { groupHiddenToolsForTests } = await import("../src/telegram/assistantBot.js");
const broker = await import("../src/lib/assistantActions.js");
const store = await import("../src/lib/botDirectorRuleStore.js");
const rules = await import("../src/lib/botDirectorRules.js");
const { renderOperatorStep } = await import("../src/ai/operator/index.js");
const { cleanupAssistantActionAgents } = await import("./helpers/assistantActionFixture.js");

type Actor = import("../src/lib/assistantActions.js").AssistantActionActor;

const runId = `${Date.now()}`.slice(-7) + randomInt(100, 999);
const phone = () => `+99293${randomInt(1_000_000, 9_999_999)}`;
const agentIds: string[] = [];
const conversationIds: string[] = [];
let directorId = "";
let adminId = "";
let agentId = "";
const KEY = "stock_yes";
const TEXT = { textRu: "В Душанбе вариантов много, подберём.", textTg: "Дар Душанбе вариантҳо бисёранд, интихоб мекунем." };
const TEXT2 = { textRu: "В Душанбе у нас много объектов.", textTg: "Дар Душанбе объектҳо бисёр дорем." };
let switchBefore: boolean | null = null;

async function agent(fullName: string, role: string) {
  const row = await prisma.agent.create({ data: { fullName, phone: phone(), role: role as never, passwordHash: "x" } });
  agentIds.push(row.id);
  return row.id;
}
async function crmActor(id: string): Promise<Actor> {
  invalidateAgentAccess(id);
  const access = (await loadAgentAccess(id))!;
  return { agentId: id, channel: "crm", can: (p: PermissionId) => access.permissions.has(p) };
}
async function assistantActor(id: string, surface: "crm-private" | "telegram-group" = "crm-private") {
  invalidateAgentAccess(id);
  const access = (await loadAgentAccess(id))!;
  return actorFromAccess(id, access, surface);
}
async function runRead(name: string, args: Record<string, unknown>, id: string, surface: "crm-private" | "telegram-group" = "crm-private") {
  const plugin = findAssistantToolPlugin(name);
  if (!plugin || plugin.level !== "A") throw new Error(`нет инструмента ${name}`);
  return (await plugin.run(args, { actor: await assistantActor(id, surface) })) as Record<string, unknown>;
}
const activeOfStep = () => prisma.botDirectorRule.findMany({ where: { stepKey: KEY, status: "ACTIVE" } });

beforeAll(async () => {
  directorId = await agent(`Директор поправок ${runId}`, "DIRECTOR");
  adminId = await agent(`Админ поправок ${runId}`, "ADMIN");
  agentId = await agent(`Агент поправок ${runId}`, "AGENT");
  const settings = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { botDirectorRulesEnabled: true } });
  switchBefore = settings?.botDirectorRulesEnabled ?? null;
});

afterAll(async () => {
  revokeElevation(directorId);
  rules.invalidateDirectorRulesCache();
  await prisma.botDirectorRule.deleteMany({ where: { createdById: { in: agentIds } } });
  await prisma.botConversation.deleteMany({ where: { id: { in: conversationIds } } });
  if (switchBefore !== null) await prisma.settings.update({ where: { id: "singleton" }, data: { botDirectorRulesEnabled: switchBefore } });
  await cleanupAssistantActionAgents(agentIds);
});

describe("запись поправок: версии, откат, один действующий на шаг", () => {
  it("новая версия заменяет прежнюю, откат возвращает прежнюю, выключение — вшитую фразу", async () => {
    const me = { id: directorId, name: "Директор" };
    const first = await store.createDirectorRule({ stepKey: KEY, mode: "replace", ...TEXT, reason: "так говорят коллеги" }, me);
    const second = await store.createDirectorRule({ stepKey: KEY, mode: "replace", ...TEXT2, reason: "короче" }, me);
    expect(second.replaced?.id).toBe(first.rule.id);
    expect((await activeOfStep()).map(r => r.id)).toEqual([second.rule.id]);
    expect((await prisma.botDirectorRule.findUnique({ where: { id: first.rule.id } }))?.status).toBe("REPLACED");

    const back = await store.switchDirectorRule(second.rule.id, "rollback", me);
    expect(back.restored?.id).toBe(first.rule.id);
    expect((await activeOfStep()).map(r => r.id)).toEqual([first.rule.id]);

    await expect(store.switchDirectorRule(second.rule.id, "off", me)).rejects.toMatchObject({ status: 409 });
    const on = await store.switchDirectorRule(second.rule.id, "on", me);
    expect(on.displaced?.id).toBe(first.rule.id);
    expect((await activeOfStep()).map(r => r.id)).toEqual([second.rule.id]);

    await store.switchDirectorRule(second.rule.id, "off", me);
    expect(await activeOfStep()).toEqual([]);
  });

  it("плохой текст не записывается ни через одну дверь", async () => {
    await expect(store.createDirectorRule({ stepKey: KEY, mode: "replace", textRu: "Есть — много.", textTg: "Ҳаст.", reason: "тест" },
      { id: directorId, name: "Директор" })).rejects.toMatchObject({ status: 422, code: "BAD_TEXT" });
  });

  it("база держит один действующий на шаг даже мимо двери", async () => {
    const base = { stepKey: KEY, mode: "replace", ...TEXT, reason: "гонка", createdById: directorId, createdByName: "Директор" };
    const a = await prisma.botDirectorRule.create({ data: { ...base, status: "ACTIVE" } });
    await expect(prisma.botDirectorRule.create({ data: { ...base, status: "ACTIVE" } })).rejects.toMatchObject({ code: "P2002" });
    await prisma.botDirectorRule.update({ where: { id: a.id }, data: { status: "OFF" } });
  });
});

describe("применение из базы: рубильник и кэш", () => {
  it("действующая поправка меняет ход; выключенный рубильник возвращает вшитую фразу", async () => {
    const me = { id: directorId, name: "Директор" };
    const created = await store.createDirectorRule({ stepKey: KEY, mode: "replace", ...TEXT, reason: "проверка применения" }, me);
    try {
      const step = { key: KEY, vars: {}, variant: 0 } as const;
      const turn = { text: renderOperatorStep(step, "ru"), parts: [renderOperatorStep(step, "ru")], steps: [step], language: "ru" as const };
      rules.invalidateDirectorRulesCache();
      expect((await rules.applyDirectorRulesToTurn(turn, [])).text).toBe(TEXT.textRu);
      await prisma.settings.upsert({ where: { id: "singleton" }, update: { botDirectorRulesEnabled: false }, create: { id: "singleton", botDirectorRulesEnabled: false } });
      rules.invalidateDirectorRulesCache();
      expect(await rules.applyDirectorRulesToTurn(turn, [])).toMatchObject({ changed: false, text: turn.text });
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { botDirectorRulesEnabled: switchBefore ?? true } });
      await store.switchDirectorRule(created.rule.id, "off", me);
      rules.invalidateDirectorRulesCache();
    }
  });

  it("испорченная руками строка не применяется", async () => {
    const bad = await prisma.botDirectorRule.create({ data: { stepKey: KEY, mode: "replace", textRu: "Есть 😀", textTg: "Ҳаст", status: "ACTIVE",
      reason: "порча", createdById: directorId, createdByName: "Директор" } });
    try {
      rules.invalidateDirectorRulesCache();
      expect((await rules.loadActiveDirectorRules()).some(r => r.id === bad.id)).toBe(false);
    } finally {
      await prisma.botDirectorRule.update({ where: { id: bad.id }, data: { status: "OFF" } });
      rules.invalidateDirectorRulesCache();
    }
  });
});

describe("ревью #525: список, память бота, честная карточка", () => {
  it("список не теряет старую действующую поправку, когда новых выключенных больше ста (п.8)", async () => {
    const base = { mode: "replace", ...TEXT, reason: `список ${runId}`, createdById: directorId, createdByName: "Директор" };
    const old = await prisma.botDirectorRule.create({ data: { ...base, stepKey: "jobs_none", textRu: "Сейчас вакансий нет.", textTg: "Ҳоло ҷои холӣ нест.", status: "ACTIVE" } });
    try {
      await prisma.botDirectorRule.createMany({ data: Array.from({ length: 101 }, () => ({ ...base, stepKey: KEY, status: "OFF" })) });
      const listed = await store.listDirectorRules({ includeHistory: true });
      expect(listed.length).toBeLessThanOrEqual(100);
      expect(listed.find(r => r.id === old.id)?.status).toBe("ACTIVE");
      expect(listed[0]!.status).toBe("ACTIVE");
    } finally {
      await prisma.botDirectorRule.update({ where: { id: old.id }, data: { status: "OFF" } });
    }
  });

  it("память бота знает тексты действующих и недавно выключенных поправок, но не давно выключенных (п.2)", async () => {
    const base = { stepKey: KEY, mode: "replace", reason: `память ${runId}`, createdById: directorId, createdByName: "Директор", status: "OFF" };
    const recent = await prisma.botDirectorRule.create({ data: { ...base, textRu: `Свежая поправка ${runId}.`, textTg: `Ислоҳи нав ${runId}.`, disabledAt: new Date() } });
    const old = await prisma.botDirectorRule.create({ data: { ...base, textRu: `Старая поправка ${runId}.`, textTg: `Ислоҳи кӯҳна ${runId}.`,
      disabledAt: new Date(Date.now() - 40 * 24 * 60 * 60_000) } });
    rules.invalidateDirectorRulesCache();
    const texts = await rules.loadDirectorRuleSpokenTexts();
    expect(texts).toContain(recent.textRu);
    expect(texts).toContain(recent.textTg);
    expect(texts).not.toContain(old.textRu);
  });

  it("карточка не обещает «20 секунд», когда поправки выключены рубильником (п.5)", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { botDirectorRulesEnabled: false } });
    try {
      const card = await broker.createPendingAssistantAction(await crmActor(directorId), "enable_bot_rule", { stepKey: KEY, ...TEXT, reason: "рубильник выключен" });
      expect(card.preview.risk).toContain("выключены");
      expect(card.preview.risk).not.toContain("20 секунд");
    } finally {
      await prisma.settings.update({ where: { id: "singleton" }, data: { botDirectorRulesEnabled: switchBefore ?? true } });
    }
    const on = await broker.createPendingAssistantAction(await crmActor(directorId), "enable_bot_rule", { stepKey: KEY, ...TEXT, reason: "рубильник включён" });
    expect(on.preview.risk).toContain("20 секунд");
  });
});

describe("Шабнам: права, группа, карточка с подтверждением", () => {
  it("все инструменты зарегистрированы и скрыты в общей группе", () => {
    const names = listAssistantToolPlugins().map(p => p.name);
    for (const name of BOT_RULE_TOOL_NAMES) {
      expect(names).toContain(name);
      expect(groupHiddenToolsForTests().has(name), name).toBe(true);
    }
  });

  it("агенту отказ и в чтении, и в карточке; в группе — отказ даже директору", async () => {
    expect(await runRead("list_bot_rules", {}, agentId)).toHaveProperty("error");
    expect(await runRead("explain_bot_conversation", { quotes: ["что угодно длинное"] }, agentId)).toHaveProperty("error");
    expect(await runRead("list_bot_rules", {}, directorId, "telegram-group")).toHaveProperty("error");
    await expect(broker.createPendingAssistantAction(await crmActor(agentId), "enable_bot_rule", { stepKey: KEY, ...TEXT, reason: "нет прав" }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("предпросмотр: плохой текст — причины; хороший — «было → станет» на двух языках", async () => {
    const bad = await runRead("preview_bot_rule", { stepKey: KEY, textRu: "Есть — много", textTg: "Ҳаст" }, directorId);
    expect(bad.ok).toBe(false);
    const good = await runRead("preview_bot_rule", { stepKey: KEY, ...TEXT }, adminId);
    expect(good.ok).toBe(true);
    expect((good.examples as Array<{ becomes: string }>).map(e => e.becomes)).toEqual([TEXT.textRu, TEXT.textTg]);
  });

  it("включение — только после подтверждения личности; «Отменить» откатывает", async () => {
    const card = await broker.createPendingAssistantAction(await crmActor(directorId), "enable_bot_rule", { stepKey: KEY, ...TEXT, reason: "директор так решил" });
    expect(card.preview.becomes).toMatchObject({ "По-русски": TEXT.textRu, "По-таджикски": TEXT.textTg });
    await expect(broker.confirmAssistantAction(card.id, await crmActor(directorId))).rejects.toMatchObject({ status: 428 });
    grantElevation(directorId, 1);
    try {
      const done = await broker.confirmAssistantAction(card.id, await crmActor(directorId));
      expect(done.action.status).toBe("EXECUTED");
      const ruleId = (done.action.result as { ruleId: string }).ruleId;
      const row = await prisma.botDirectorRule.findUnique({ where: { id: ruleId } });
      expect(row).toMatchObject({ status: "ACTIVE", createdById: directorId, reason: "директор так решил" });
      expect((row!.controls as unknown[]).length).toBeGreaterThanOrEqual(2);
      const listed = await runRead("list_bot_rules", {}, directorId);
      expect((listed.rules as Array<{ number: number; controls: string }>).find(r => r.number === row!.number)?.controls).toBe("2 из 2 сходятся");

      await broker.undoAssistantAction(card.id, await crmActor(directorId));
      expect((await prisma.botDirectorRule.findUnique({ where: { id: ruleId } }))?.status).toBe("OFF");
    } finally {
      revokeElevation(directorId);
    }
  });
});

describe("разбор переписки", () => {
  it("находит по словам со скриншота, узнаёт шаг бота и видит ответ сотрудника", async () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const conv = await prisma.botConversation.create({ data: { channel: "FACEBOOK", subscriberId: `dir-${runId}`, name: `Клиент ${runId}`,
      lastMessageAt: new Date(), messages: [
        { role: "user", content: `У нас дом в Худжанде ${runId}`, at: at(30) },
        { role: "assistant", content: "Ташаккур, акс ва видеоро мутахассис худаш мегирад.", at: at(29), by: { kind: "bot" } },
        { role: "assistant", content: "Узр, мо танҳо дар Душанбе кор мекунем.", at: at(20), by: { kind: "manual" } },
        { role: "user", content: "Хорошо, понял", at: at(10) },
      ] } });
    conversationIds.push(conv.id);
    const out = await runRead("explain_bot_conversation", { quotes: [`дом в Худжанде ${runId}`] }, directorId);
    expect(out.found).toBe(1);
    const c = out.conversation as { tail: Array<{ who: string; botSteps?: Array<{ step: string }>; fromOperatorPhrases?: boolean; matchesQuote?: boolean }>;
      unanswered: { reasons: Array<{ words: string; kind: string }> } | null };
    expect(c.tail[0]!.matchesQuote).toBe(true);
    expect(c.tail[1]).toMatchObject({ who: "бот", fromOperatorPhrases: true });
    expect(c.tail[1]!.botSteps![0]!.step).toBe("photo_ack");
    expect(c.tail[2]!.who).toBe("сотрудник прямо из телефона");
    expect(c.unanswered?.reasons.some(r => r.kind === "staff")).toBe(true);
  });

  it("ошибку бота можно завести словами директора", async () => {
    const out = await runRead("report_bot_problem", { whatWrong: `На лайк ответил «спасибо за фото» ${runId}`, expected: "промолчать" }, directorId);
    expect(out.saved).toBe(true);
  });
});

describe("REST Настроек", () => {
  const token = (id: string, role: string) => signAccessToken({ sub: id, role: role as never });
  it("агенту закрыто, директору — список и шаги; запись — за подтверждением личности", async () => {
    expect((await request(app).get("/api/v1/settings/bot-rules").set("Authorization", `Bearer ${token(agentId, "AGENT")}`)).status).toBe(403);
    const list = await request(app).get("/api/v1/settings/bot-rules").set("Authorization", `Bearer ${token(directorId, "DIRECTOR")}`);
    expect(list.status).toBe(200);
    expect(list.body.steps.some((s: { key: string }) => s.key === KEY)).toBe(true);
    const preview = await request(app).post("/api/v1/settings/bot-rules/preview").set("Authorization", `Bearer ${token(directorId, "DIRECTOR")}`)
      .send({ stepKey: KEY, ...TEXT });
    expect(preview.body.ok).toBe(true);
    const create = await request(app).post("/api/v1/settings/bot-rules").set("Authorization", `Bearer ${token(directorId, "DIRECTOR")}`)
      .send({ stepKey: KEY, ...TEXT, reason: "без кода" });
    expect(create.status).not.toBe(201);
    expect(await activeOfStep()).toEqual([]);
  });
});
