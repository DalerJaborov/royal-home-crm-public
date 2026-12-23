import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * СОВЕТ И МЫСЛЬ ДНЯ ОТ ШАБНАМ (12.12.2026, lib/shabnamRoles/dailyTip.ts) + правда о себе в промте + «Мысли Шабнам» не рассылка.
 * Окно рабочих часов здесь не используется: сообщение идёт в группу командой, без назначения заявок.
 */
const sent = vi.hoisted(() => ({ html: [] as string[] }));
vi.mock("../src/telegram/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/telegram/api.js")>()),
  sendHtmlMessage: async (_chat: string, html: string) => {
    sent.html.push(html);
    return { message_id: 500 + sent.html.length };
  },
}));
// Векторы без Google: «ДУБЛЬ» в тексте похож на всё с «ДУБЛЬ» (угол 0), остальные тексты попарно ортогональны.
const slots = vi.hoisted(() => new Map<string, number>());
vi.mock("../src/ai/embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/embeddings.js")>()),
  embedTextsBatch: async (texts: string[]) => texts.map((t) => {
    const v = new Array<number>(60).fill(0);
    if (t.includes("ДУБЛЬ")) { v[0] = 1; return v; }
    if (!slots.has(t)) slots.set(t, slots.size + 1);
    v[slots.get(t)! % 59 + 1] = 1;
    return v;
  }),
}));

const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { deleteAgentsWithTraces } = await import("./helpers/cleanupAgents.js");
const dt = await import("../src/lib/shabnamRoles/dailyTip.js");
const { selfRolesBlock, SELF_ROLE_ITEMS } = await import("../src/ai/assistant/selfRoles.js");
const { shabnamSubscriptionTool } = await import("../src/ai/assistant/tools/shabnamSubscriptionTool.js");
const { SHABNAM_ROLE_SWITCH_KEYS, SHABNAM_SUBSCRIPTION_TOPICS } = await import("@royal-home/shared");

const runId = Date.now();
const chatId = `-100${String(runId).slice(-10)}`;
/** 09:05 по Душанбе = 04:05 UTC. Чётные и нечётные номера суток подобраны ниже. */
const at = (day: string, hhmmUtc = "04:05") => new Date(`${day}T${hhmmUtc}:00Z`);
const agentIds: string[] = [];
let saved: { shabnamTeamGroupChatId: string | null; shabnamHumanPacingEnabled: boolean; shabnamDailyTipEnabled: boolean } | null = null;

const GOOD = { tip: "Перед показом позвоните клиенту утром и уточните, всё ли в силе, и заодно спросите, кто придёт.", thought: "Спокойный голос на звонке часто важнее самых хороших слов." };

beforeAll(async () => {
  const director = await createTestAgent(`Директор совета ${runId}`, "DIRECTOR");
  agentIds.push(director);
  const s = await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" }, select: { shabnamTeamGroupChatId: true, shabnamHumanPacingEnabled: true, shabnamDailyTipEnabled: true } });
  saved = s;
  await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: director } });
});

beforeEach(async () => {
  sent.html.length = 0;
  await prisma.shabnamGroupPost.deleteMany({ where: { kind: "daily_tip" } });
  await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { proactiveMutedUntil: null } });
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId, shabnamHumanPacingEnabled: false, shabnamDailyTipEnabled: true } });
});

afterAll(async () => {
  if (saved) await prisma.settings.update({ where: { id: "singleton" }, data: saved });
  await prisma.shabnamGroupPost.deleteMany({ where: { kind: "daily_tip" } });
  await prisma.assistantTelegramGroup.deleteMany({ where: { chatId } });
  await deleteAgentsWithTraces(agentIds);
  await prisma.$disconnect();
});

describe("тема и язык дня", () => {
  it("семь дней подряд все темы разные, через семь дней та же; язык чередуется", () => {
    const days = Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(2026, 11, 14 + i, 4, 5)));
    expect(new Set(days.slice(0, 7).map(dt.dailyTipTopic)).size).toBe(7);
    expect(dt.dailyTipTopic(days[0]!)).toBe(dt.dailyTipTopic(days[7]!));
    for (let i = 1; i < days.length; i++) expect(dt.dailyTipLanguage(days[i]!)).not.toBe(dt.dailyTipLanguage(days[i - 1]!));
    // За две недели каждая тема встретилась и по-русски, и по-таджикски.
    const pairs = new Set(days.map((d) => `${dt.dailyTipTopic(d)}|${dt.dailyTipLanguage(d)}`));
    expect(pairs.size).toBe(14);
  });

  it("день считается по Душанбе, а не по UTC: 23:30 UTC уже следующие сутки", () => {
    expect(dt.dailyTipDayNumber(new Date("2026-12-14T23:30:00Z"))).toBe(dt.dailyTipDayNumber(new Date("2026-12-15T04:00:00Z")));
    expect(dt.dailyTipDayNumber(new Date("2026-12-14T18:59:00Z"))).toBe(dt.dailyTipDayNumber(new Date("2026-12-14T04:00:00Z")));
  });
});

describe("проверка текста кодом", () => {
  const blocked = (tip: string, thought = "Хорошая мысль на день.") => ("blocked" in dt.checkDailyTipText(tip, thought) ? (dt.checkDailyTipText(tip, thought) as { blocked: string }).blocked : null);

  it("чистый текст проходит, длинное тире не доходит до группы", () => {
    const r = dt.checkDailyTipText("Позвоните клиенту — спросите, удобно ли говорить.", "Ровный тон помогает.");
    expect("text" in r && r.text).toBeTruthy();
    expect("text" in r && /[—–]/u.test(r.text)).toBe(false);
  });
  it("телефон, ссылка, «ты», цифры, чужая цитата, длина блокируются", () => {
    expect(blocked("Позвоните по 931234567 клиенту.")).toBe("phone");
    expect(blocked("Пришлите ссылку https://example.com клиенту.")).toBe("link");
    expect(blocked("Ты должен позвонить клиенту утром.")).toBe("informal");
    expect(blocked("Звоните клиенту в течение 5 минут.")).toBe("digits");
    expect(blocked("Звоните клиенту сразу.", "Как говорил один мудрец, терпение всё.")).toBe("borrowed");
    expect(blocked("Звоните клиенту сразу. ".repeat(40))).toBe("too-long");
    expect(blocked("", "")).toBe("empty");
    expect(blocked("Ин корро бикун ва бигӯ ба муштарӣ.")).toBe("informal");
    expect(blocked("Звоните клиенту, по словам коллег это работает.")).toBeNull();
    expect(blocked("Я отправила вам напоминание, позвоните клиенту.")).toBe("action-claim");
  });
  it("смайлик: не больше одного и не в конце", () => {
    const many = dt.checkDailyTipText("Звоните утром 😊 и спрашивайте 🙂 прямо.", "Удачного дня 🌟");
    expect("text" in many && (many.text.match(/\p{Extended_Pictographic}/gu) ?? []).length).toBe(1);
    expect("text" in many && /\p{Extended_Pictographic}\s*$/u.test(many.text)).toBe(false);
  });
});

describe("сообщение в группу", () => {
  it("уходит одно, через дверь группы (kind daily_tip, ключ по дню Душанбе); повтор в тот же день не шлёт и модель не зовёт", async () => {
    const calls: Array<{ system: string; user: string }> = [];
    const generate = async (system: string, user: string) => { calls.push({ system, user }); return GOOD; };
    const r = await dt.runDailyTip(at("2026-12-14"), { generate });
    expect(r).toEqual({ kind: "sent" });
    expect(sent.html).toHaveLength(1);
    const row = await prisma.shabnamGroupPost.findFirst({ where: { kind: "daily_tip" } });
    expect(row?.dedupKey).toBe("daily-tip:2026-12-14");
    expect(row?.chatId).toBe(chatId);
    const again = await dt.runDailyTip(at("2026-12-14", "04:20"), { generate });
    expect(again).toEqual({ kind: "skip", reason: "already" });
    expect(calls).toHaveLength(1);
    expect(sent.html).toHaveLength(1);
  });

  it("язык по чётности дня попадает в промт, тема из списка", async () => {
    const seen: string[] = [];
    const generate = async (system: string, user: string) => { seen.push(`${system}\n${user}`); return GOOD; };
    const d1 = at("2026-12-14");
    await dt.runDailyTip(d1, { generate });
    await dt.runDailyTip(at("2026-12-15"), { generate });
    const [first, second] = seen;
    const tg = (t: string) => t.includes("Пиши по-таджикски");
    expect(tg(first!)).toBe(dt.dailyTipLanguage(d1) === "tg");
    expect(tg(second!)).not.toBe(tg(first!));
    expect(first).toContain(dt.dailyTipTopic(d1));
  });

  it("рубильник выключен, нет группы, не время, «помолчи»: тихо пропускает и модель не зовёт", async () => {
    let calls = 0;
    const generate = async () => { calls++; return GOOD; };
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamDailyTipEnabled: false } });
    expect(await dt.runDailyTip(at("2026-12-14"), { generate })).toEqual({ kind: "skip", reason: "off" });
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamDailyTipEnabled: true, shabnamTeamGroupChatId: null } });
    expect(await dt.runDailyTip(at("2026-12-14"), { generate })).toEqual({ kind: "skip", reason: "no-group" });
    await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamTeamGroupChatId: chatId } });
    expect(await dt.runDailyTip(at("2026-12-14", "09:00"), { generate })).toEqual({ kind: "skip", reason: "window" });
    await prisma.assistantTelegramGroup.update({ where: { chatId }, data: { proactiveMutedUntil: new Date("2099-01-01T00:00:00Z") } });
    expect(await dt.runDailyTip(at("2026-12-14"), { generate })).toEqual({ kind: "skip", reason: "muted" });
    expect(calls).toBe(0);
    expect(sent.html).toHaveLength(0);
  });

  it("модель упала: ничего не уходит, исключения наружу нет", async () => {
    const r = await dt.runDailyTip(at("2026-12-14"), { generate: async () => { throw new Error("gemini down"); } });
    expect(r.kind).toBe("failed");
    expect(sent.html).toHaveLength(0);
    expect(await prisma.shabnamGroupPost.count({ where: { kind: "daily_tip" } })).toBe(0);
  });

  it("телефон, «ты», цифры во всех трёх попытках: не уходит", async () => {
    const bad = [
      { tip: "Позвоните по 931234567.", thought: "Мысль." },
      { tip: "Ты должен позвонить.", thought: "Мысль." },
      { tip: "Звоните за 5 минут.", thought: "Мысль." },
    ];
    let i = 0;
    const r = await dt.runDailyTip(at("2026-12-14"), { generate: async () => bad[i++ % 3]! });
    expect(r.kind).toBe("failed");
    expect(i).toBe(3);
    expect(sent.html).toHaveLength(0);
  });

  it("повтор начала недавнего: вторая попытка с другим началом уходит", async () => {
    await dt.runDailyTip(at("2026-12-14"), { generate: async () => GOOD });
    sent.html.length = 0;
    const seq = [
      { tip: GOOD.tip, thought: "Другая мысль на сегодня." },
      { tip: "Запишите итог звонка сразу, пока помните детали, и поставьте следующий шаг.", thought: "Порядок в записях экономит время." },
    ];
    let i = 0;
    const r = await dt.runDailyTip(at("2026-12-15"), { generate: async () => seq[Math.min(i++, 1)]! });
    expect(r).toEqual({ kind: "sent" });
    expect(i).toBe(2);
    expect(sent.html[0]).toContain("Запишите итог звонка");
  });

  it("прошлые мысли дня модель видит целиком и отдельно от советов, даже после длинного совета (23.12.2026)", async () => {
    const longTip = "Перед каждым показом заранее проверьте ключи, свет и воду в квартире, договоритесь с хозяином о времени и предупредите клиента, где удобнее встретиться у подъезда.";
    await prisma.shabnamGroupPost.create({ data: { chatId, kind: "daily_tip", dedupKey: "daily-tip:2026-12-11",
      text: `${longTip}\n\nТерпение на показе строит доверие быстрее любых слов.` } });
    const users: string[] = [];
    await dt.runDailyTip(at("2026-12-14"), { generate: async (_s: string, user: string) => { users.push(user); return GOOD; } });
    expect(users[0]).toContain("Терпение на показе строит доверие быстрее любых слов.");
    expect(users[0]).toMatch(/мысл/iu);
  });

  it("та же мысль дня под новым советом не уходит: вторая попытка с другой мыслью (23.12.2026)", async () => {
    await prisma.shabnamGroupPost.create({ data: { chatId, kind: "daily_tip", dedupKey: "daily-tip:2026-12-11",
      text: "Звоните клиенту в день показа.\n\nТерпение на показе строит доверие быстрее любых слов." } });
    const seq = [
      { tip: "Запишите итог звонка сразу, пока помните детали.", thought: "Терпение на показе строит доверие быстрее любых слов." },
      { tip: "Запишите итог звонка сразу, пока помните детали.", thought: "Хороший вопрос клиенту стоит длинного рассказа." },
    ];
    let i = 0;
    const r = await dt.runDailyTip(at("2026-12-14"), { generate: async () => seq[Math.min(i++, 1)]! });
    expect(r).toEqual({ kind: "sent" });
    expect(i).toBe(2);
    expect(sent.html[0]).toContain("Хороший вопрос клиенту");
  });

  it("повтор по смыслу (эмбеддинг ≥ 0,9): не уходит", async () => {
    await prisma.shabnamGroupPost.create({ data: { chatId, kind: "daily_tip", dedupKey: "daily-tip:2026-12-10", text: "Совет ДУБЛЬ про звонок." } });
    const r = await dt.runDailyTip(at("2026-12-14"), { generate: async () => ({ tip: "Другие слова про звонок ДУБЛЬ клиенту.", thought: "Мысль дня." }) });
    expect(r.kind).toBe("failed");
    expect(sent.html).toHaveLength(0);
  });
});

describe("правда о себе в промте", () => {
  const allOn = () => true;
  it("перечисляет только включённое, совет и мысль дня в 09:00 есть", () => {
    const text = selfRolesBlock(allOn);
    expect(text).toContain("совет и мысль дня");
    expect(text).toContain("09:00");
    expect(text).toContain("итог дня в 22:00");
    const off = selfRolesBlock((k) => k !== "shabnamDailyTipEnabled" && k !== "shabnamCallCoachEnabled");
    expect(off).not.toContain("разбор слабых звонков");
    expect(off).not.toContain("каждое утро в 09:00");
    expect(off).toContain("итог дня в 22:00");
    expect(off).toContain("этого у меня нет");
  });
  it("«Мысли Шабнам» — закрытый журнал, не рассылка; не подключать; нет функции — говорить прямо", () => {
    for (const text of [selfRolesBlock(allOn), selfRolesBlock(() => false)]) {
      expect(text).toContain("«Мысли Шабнам» это закрытый журнал");
      expect(text).toContain("не рассылка");
      expect(text).toContain("никогда не говори «я подключила»");
      expect(text).toMatch(/этого у меня (сейчас )?нет/u);
    }
    expect(selfRolesBlock(() => false)).toContain("ничего не присылаю");
  });
  it("роль из данных, недоступное по роли с заменой, не «сообщение не дошло»", () => {
    const text = selfRolesBlock(allOn);
    expect(text).toContain("Роль человека бери только из данных системы");
    expect(text).toContain("не называй директором");
    expect(text).toContain("назови, что ему доступно взамен");
    expect(text).toContain("разбор слабых звонков, подсказка перед показом, цена его объектов против рынка");
    expect(text).toContain("как мои звонки сегодня?");
    expect(text).toContain("Никогда не утверждай «сообщение не дошло»");
    expect(text).toContain("посмотрю в личке");
    expect(text).not.toContain("{{INSTEAD}}");
    expect(selfRolesBlock((k) => k !== "shabnamCallCoachEnabled")).not.toContain("разбор слабых звонков, подсказка");
  });
  it("не обещает «весь список»; без группы команды не обещает совет, поздравления и сообщения в группу; «жизнь» есть в списке", () => {
    const text = selfRolesBlock(allOn);
    expect(text).not.toContain("это весь список");
    expect(text).toContain("о другом самостоятельном не обещаю");
    expect(text).toContain("реакции-эмодзи");
    expect(text).toContain("гифку");
    const noGroup = selfRolesBlock(allOn, { teamGroup: false });
    expect(noGroup).not.toContain("каждое утро в 09:00");
    expect(noGroup).not.toContain("поздравления в группе");
    expect(noGroup).toContain("Группа команды у меня пока не задана");
    expect(noGroup).toContain("итог дня в 22:00");
  });
  it("каждая строка списка привязана к настоящему рубильнику ролей", () => {
    for (const item of SELF_ROLE_ITEMS) expect(SHABNAM_ROLE_SWITCH_KEYS).toContain(item.key);
  });
});

describe("личная переписка в группе: только по ссылке человека на личку и по рубильнику", () => {
  const setSwitch = (on: boolean) => prisma.settings.update({ where: { id: "singleton" }, data: { shabnamGroupPrivateMemoryEnabled: on } });
  let agent = "";
  let privateChat = "";
  beforeAll(async () => {
    agent = await createTestAgent(`Агент личка ${runId}`);
    agentIds.push(agent);
    privateChat = String(900_000_000 + (runId % 99_999_999));
    await prisma.agent.update({ where: { id: agent }, data: { telegramChatId: privateChat } });
    const messages = [
      { role: "user", content: "дайте итог дня" },
      { role: "assistant", content: "Итог дня вам недоступен по роли. Клиент Рустам Саидов внёс 125 000 сомони, звонил 931234567. Смотрите разбор звонков." },
    ];
    await prisma.telegramDialogState.upsert({
      where: { chatId: privateChat },
      create: { chatId: privateChat, kind: "assistant", agentId: agent, payload: { messages }, expiresAt: new Date(Date.now() + 600_000) },
      update: { kind: "assistant", agentId: agent, payload: { messages }, expiresAt: new Date(Date.now() + 600_000) },
    });
  });
  afterAll(async () => {
    await setSwitch(false);
    await prisma.telegramDialogState.deleteMany({ where: { chatId: privateChat } });
  });

  it("распознаёт ссылку на личку по-русски и по-таджикски, обычный вопрос не личка", async () => {
    const { refersToPrivateChat } = await import("../src/telegram/assistantGroupSenses.js");
    for (const t of ["я же писал вам в личке", "ты мне ответила лично", "дар шахсӣ навиштам", "вы мне отвечали вчера"]) expect(refersToPrivateChat(t), t).toBe(true);
    for (const t of ["где итог дня?", "хулосаи рӯз чӣ шуд", "личный кабинет клиента"]) expect(refersToPrivateChat(t), t).toBe(false);
  });
  it("без упоминания лички или с выключенным рубильником в группу ничего не попадает: ни имя клиента, ни сумма", async () => {
    const { privateDialogBlock } = await import("../src/telegram/assistantGroupSenses.js");
    await setSwitch(true);
    expect(await privateDialogBlock(agent, "где итог дня за сегодня?")).toBe("");
    await setSwitch(false);
    expect(await privateDialogBlock(agent, "я же писал вам в личке")).toBe("");
  });
  it("с упоминанием лички и рубильником: только её ответы, суть без суммы и телефона; чужой и истёкший диалог пусто", async () => {
    const { privateDialogBlock } = await import("../src/telegram/assistantGroupSenses.js");
    await setSwitch(true);
    const block = await privateDialogBlock(agent, "вы мне ответили в личке, что дальше?");
    expect(block).toContain("Итог дня вам недоступен по роли");
    expect(block).not.toContain("дайте итог дня");
    expect(block).not.toContain("125 000");
    expect(block).not.toContain("931234567");
    expect(await privateDialogBlock(agentIds[0]!, "в личке писал", privateChat)).toBe("");
    await prisma.telegramDialogState.update({ where: { chatId: privateChat }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await privateDialogBlock(agent, "в личке писал")).toBe("");
  });
  it("блок идёт в modelContext, а не в текст сообщения, и не в режимах readOnlyGroup и forwardedEvidence", () => {
    const bot = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "telegram", "assistantBot.ts"), "utf8");
    expect(bot).toContain("modelContext: continuationRef || forwardedEvidence ? undefined : (await privateDialogBlock(sender.id, request))");
    expect(bot).not.toContain("${conversation}${await privateDialogBlock");
  });
});

describe("«Мысли Шабнам» не тема подписки вовсе", () => {
  const actorOf = (id: string) => ({ actor: { id, role: "DIRECTOR" } }) as never;
  it("темы нет в общем списке, в схеме инструмента и в описании; «thoughts» словами не включить", async () => {
    expect((SHABNAM_SUBSCRIPTION_TOPICS as readonly string[]).includes("thoughts")).toBe(false);
    expect(JSON.stringify(shabnamSubscriptionTool.parameters)).not.toContain("thoughts");
    expect(shabnamSubscriptionTool.description).not.toContain("thoughts");
    const director = agentIds[0]!;
    const res = (await shabnamSubscriptionTool.run({ action: "subscribe", topic: "thoughts" }, actorOf(director))) as { error?: string };
    expect(res.error).toContain("Не поняла");
    expect(await prisma.shabnamSubscription.count({ where: { agentId: director, topic: "thoughts" } })).toBe(0);
    const listed = (await shabnamSubscriptionTool.run({ action: "list" }, actorOf(director))) as { subscriptions: Array<{ topic: string }> };
    expect(listed.subscriptions.map((x) => x.topic)).not.toContain("thoughts");
  });
  it("отказ по роли называет, что доступно взамен", async () => {
    const agent = await createTestAgent(`Агент отказ ${runId}`);
    agentIds.push(agent);
    const denied = (await shabnamSubscriptionTool.run({ action: "subscribe", topic: "daily_recap" }, { actor: { id: agent, role: "AGENT" } } as never)) as { error?: string; availableInstead?: string[] };
    expect(denied.error).toContain("не для вашей роли");
    expect(denied.availableInstead?.join(" ")).toContain("разбор моих слабых звонков");
  });
});
