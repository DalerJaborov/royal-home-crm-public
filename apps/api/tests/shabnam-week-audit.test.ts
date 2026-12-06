import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * РАЗБОР НЕДЕЛИ ШАБНАМ (06.12.2026): карточка не умирает молча, тёзки спрашиваются, район не уезжает в
 * адрес, разбор звонков раз в день, обещания без действия заменяются, «|||» не виден, чужая дата рождения
 * не уходит в группу, длинное голосовое получает время.
 */
const edits = vi.hoisted(() => [] as Array<{ messageId: number; text: string; data: string }>);
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  editMessageText: async (_chat: string, messageId: number, text: string, buttons?: Array<Array<{ callback_data?: string }>> | null) => {
    edits.push({ messageId, text, data: buttons?.[0]?.[0]?.callback_data ?? "" });
  },
}));
const notices = vi.hoisted(() => [] as Array<{ agentId: string; html?: unknown }>);
vi.mock("../src/telegram/staffNotice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/staffNotice.js")>()),
  sendStaffNotice: async (input: { agentId: string; html?: unknown }) => {
    notices.push(input);
    return "sent";
  },
}));

const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const { assistantActionTtlMs } = await import("../src/lib/assistantActions.js");
const { rememberAssistantCard } = await import("../src/telegram/assistantCardTrail.js");
const { runAssistantCardExpiryNotice, pressButtonReply } = await import("../src/telegram/assistantCardExpiry.js");
const { assertNamesakeClear, assertNamesakeRoleChange } = await import("../src/lib/staffNamesake.js");
const { assertAddressIsNotDistrict, districtPatch } = await import("../src/ai/assistant/tools/districtPatch.js");
const { runCallCoach } = await import("../src/lib/shabnamRoles/callCoach.js");
const { checkPromises } = await import("../src/telegram/assistantPromiseGuard.js");
const { renderAssistantForTelegram, renderAssistantHtml } = await import("../src/telegram/assistantReply.js");
const { smartGroupParticipation } = await import("../src/telegram/assistantGroupQuiet.js");
const { dateChangedToday } = await import("../src/lib/shabnamRoles/birthdayCheck.js");
const { mediaPatience } = await import("../src/ai/assistant/mediaUnderstanding.js");

const runId = String(Date.now()).slice(-9);
const chatId = `55${runId}`;
const surname = `Тестова${runId}`;
let agent = "";
let head = "";
let districtId = "";
let districtName = "";
const bundles: string[] = [];

beforeAll(async () => {
  agent = await createTestAgent(`Фируза${runId} ${surname}`);
  head = await createTestAgent(`Фируза${runId} Роп`);
  await prisma.agent.update({ where: { id: head }, data: { role: "HEAD_OF_SALES" } });
  await prisma.agent.update({ where: { id: agent }, data: { telegramChatId: chatId } });
  districtName = `Боғистон${runId}`;
  districtId = (await prisma.district.create({ data: { name: districtName } })).id;
});

beforeEach(() => {
  edits.length = 0;
  notices.length = 0;
});

afterAll(async () => {
  await prisma.assistantAction.deleteMany({ where: { bundleId: { in: bundles } } });
  await prisma.callAnalysis.deleteMany({ where: { agentId: agent } });
  await prisma.interaction.deleteMany({ where: { agentId: agent } });
  await prisma.client.deleteMany({ where: { fullName: `Клиент ${runId}` } });
  await prisma.staffNotice.deleteMany({ where: { agentId: { in: [agent, head] } } });
  await prisma.district.delete({ where: { id: districtId } });
  await deleteAgentsWithTraces([agent, head]);
  await prisma.$disconnect();
});

async function card(status: "PENDING" | "EXECUTED", expiresAt: Date, messageId: number) {
  const bundleId = `00000000-0000-4000-8000-${runId}${String(bundles.length).padStart(3, "0")}`;
  bundles.push(bundleId);
  await prisma.assistantAction.create({
    data: {
      agentId: agent, tool: "delete_property", args: {}, argsHash: "h", snapshotBefore: {}, bundleId, status, expiresAt,
      preview: { title: "Удалить объект ОБ-000001", was: {}, becomes: {} },
    },
  });
  await rememberAssistantCard(bundleId, chatId, messageId);
  return bundleId;
}

describe("карточка с вышедшим сроком", () => {
  it("переписывается один раз и даёт «Показать снова»; исполненная не трогается", async () => {
    const past = new Date(Date.now() - 60_000);
    const dead = await card("PENDING", past, 11);
    await card("EXECUTED", past, 12);
    await runAssistantCardExpiryNotice();
    await runAssistantCardExpiryNotice();
    const mine = edits.filter((e) => e.messageId === 11 || e.messageId === 12);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toContain("Не выполнено");
    expect(mine[0]!.text).toContain("ОБ-000001");
    expect(mine[0]!.data).toBe(`as:re:${dead}`);
  });

  it("«ҳа» и «да» при живой карточке просят кнопку, без карточки идут обычным ходом", async () => {
    await card("PENDING", new Date(Date.now() + 600_000), 13);
    expect(await pressButtonReply(chatId, agent, "да")).toContain("кнопку");
    expect(await pressButtonReply(chatId, agent, "Ҳа")).toContain("тугма");
    expect(await pressButtonReply(chatId, agent, "да, а какая цена?")).toBeNull();
    expect(await pressButtonReply(`${chatId}1`, agent, "да")).toBeNull();
  });

  it("удаление и сообщение сотруднику ждут час, остальное 10 минут", () => {
    expect(assistantActionTtlMs("delete_client")).toBe(3_600_000);
    expect(assistantActionTtlMs("send_staff_message")).toBe(3_600_000);
    expect(assistantActionTtlMs("change_property_price")).toBe(600_000);
  });
});

describe("тёзки", () => {
  it("без роли — вопрос с обоими, с ролью или фамилией — дальше", async () => {
    await expect(assertNamesakeClear(agent, `отключи Фируза${runId}`)).rejects.toMatchObject({ code: "ASK" });
    await expect(assertNamesakeClear(agent, `отключи не ропа, а Фируза${runId}`)).rejects.toMatchObject({ code: "ASK" });
    await expect(assertNamesakeClear(agent, `отключи агента Фируза${runId}`)).resolves.toBeUndefined();
    await expect(assertNamesakeClear(head, `напиши Фируза${runId} РОПу`)).resolves.toBeUndefined();
    await expect(assertNamesakeClear(agent, `отключи Фируза${runId} ${surname}`)).resolves.toBeUndefined();
    await expect(assertNamesakeClear(agent, undefined)).resolves.toBeUndefined();
  });

  it("смена роли на ту, что уже есть у тёзки, без прежней роли — вопрос", async () => {
    await expect(assertNamesakeRoleChange(agent, "HEAD_OF_SALES", `сделай Фируза${runId} РОПом`)).rejects.toMatchObject({ code: "ASK" });
    await expect(assertNamesakeRoleChange(agent, "HEAD_OF_SALES", `сделай агента Фируза${runId} РОПом`)).resolves.toBeUndefined();
  });
});

describe("район не становится адресом", () => {
  it("название района и слово «район» в адрес не принимаются", async () => {
    await expect(assertAddressIsNotDistrict(districtName, undefined)).rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(assertAddressIsNotDistrict("район Сомон", undefined)).rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(assertAddressIsNotDistrict("Сомон", "поменяй район на Сомон")).rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(assertAddressIsNotDistrict("12 микрорайон, дом 3", "поменяй адрес")).resolves.toBeUndefined();
  });

  it("слово района переводится в id, незнакомое — отказ со списком", async () => {
    const done = await districtPatch({ district: `район ${districtName}` }, "нет-такого");
    expect(done.patch).toEqual({ districtId });
    expect(done.labels?.becomes).toBe(districtName);
    await expect(districtPatch({ district: "Несуществующий" }, "нет-такого")).rejects.toMatchObject({ code: "BAD_ARGS" });
  });
});

describe("разбор звонков раз в день", () => {
  it("пять слабых звонков — одно сообщение в 18:00, после 19:00 тишина", async () => {
    await prisma.settings.upsert({ where: { id: "singleton" }, update: { shabnamCallCoachMode: "daily", shabnamCallCoachEnabled: true }, create: { id: "singleton" } });
    const client = await prisma.client.create({ data: { fullName: `Клиент ${runId}`, phone: `+99290${runId.slice(-7)}`, source: "WALK_IN" } });
    // 18:10 по Душанбе = 13:10 UTC.
    const at = new Date(Date.UTC(2030, 0, 15, 13, 10));
    for (let i = 0; i < 5; i++) {
      const interaction = await prisma.interaction.create({ data: { clientId: client.id, agentId: agent, type: "CALL", notes: "звонок" } });
      await prisma.callAnalysis.create({
        data: { interactionId: interaction.id, agentId: agent, score: 20, summary: "с", coaching: "спросите бюджет", createdAt: new Date(at.getTime() - (i + 1) * 3_600_000) },
      });
    }
    await runCallCoach(new Date(Date.UTC(2030, 0, 15, 9, 0)));
    await runCallCoach(new Date(Date.UTC(2030, 0, 15, 14, 0)));
    expect(notices.filter((n) => n.agentId === agent)).toHaveLength(0);
    await runCallCoach(at);
    await runCallCoach(new Date(at.getTime() + 600_000));
    expect(notices.filter((n) => n.agentId === agent)).toHaveLength(1);
  });
});

describe("обещала — значит сделала", () => {
  const none = { tools: new Set<string>(), cards: 0 };
  it("«напомню» без задачи меняется на честную фразу, с задачей остаётся", () => {
    expect(checkPromises("Хорошо. Напомню вам завтра.", none).reply).toBe("Хорошо. Напоминание я не поставила: напишите «поставь задачу» и когда, тогда оно придёт вовремя.");
    expect(checkPromises("Напомню вам завтра.", { tools: new Set(["create_task"]), cards: 0 }).reply).toBe("Напомню вам завтра.");
    expect(checkPromises("Напомню: показ в 10:00.", none).reply).toBe("Напомню: показ в 10:00.");
    expect(checkPromises("Напомню, что объект продан.", none).reply).toBe("Напомню, что объект продан.");
  });
  it("«молчу» без инструмента включает тишину кодом", () => {
    expect(checkPromises("Поняла, молчу.", none).quietPromised).toBe(true);
    expect(checkPromises("Поняла, молчу.", { tools: new Set(["set_group_quiet"]), cards: 0 }).quietPromised).toBe(false);
    expect(checkPromises("Я не молчу.", none).quietPromised).toBe(false);
  });
  it("черновик текста не трогается", () => {
    const draft = "Текст клиенту: напомню вам о показе.";
    expect(checkPromises(draft, none).reply).toBe(draft);
  });
  it("«не влезай» и «подожди, помолчи» понимаются сразу", () => {
    for (const text of ["не влезай", "Шабнам, не вмешивайся", "подожди, помолчи"]) expect(smartGroupParticipation(text)?.kind).toBe("quiet");
  });
});

describe("мелочи показа", () => {
  it("разделитель живых сообщений не виден в карточке", () => {
    const text = "Первое ||| второе\n|||\nтретье";
    for (const out of [renderAssistantForTelegram(text, { maskPhones: false }), renderAssistantHtml(text, { maskPhones: false })]) {
      expect(out).toBe("Первое\nвторое\nтретье");
      expect(out).not.toContain("|||");
    }
  });
  it("дата рождения, изменённая сегодня, считается сегодняшней по Душанбе", () => {
    const now = new Date("2026-12-06T05:00:00Z");
    expect(dateChangedToday(new Date("2026-12-05T20:00:00Z"), now)).toBe(true);
    expect(dateChangedToday(new Date("2026-12-05T10:00:00Z"), now)).toBe(false);
    expect(dateChangedToday(null, now)).toBe(false);
  });
  it("трёхминутное голосовое получает минуты, а не 20 секунд", () => {
    expect(mediaPatience("audio/ogg", 700_000, 180).timeoutMs).toBeGreaterThanOrEqual(100_000);
    expect(mediaPatience("audio/ogg", 20_000, 5).timeoutMs).toBeLessThanOrEqual(30_000);
    expect(mediaPatience("image/jpeg", 700_000)).toEqual({ timeoutMs: 20_000, deadlineMs: 30_000, maxTokens: 4_096 });
  });
});
