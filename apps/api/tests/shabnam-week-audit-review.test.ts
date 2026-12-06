import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";

/**
 * РЕВЬЮ РАЗБОРА НЕДЕЛИ (06.12.2026): правка расхода не «уже сделана», «напомню, …» не вырезается, тёзки
 * одной роли переспрашиваются, «да» перехватывается только под карточкой, «Показать снова» не исполняет
 * дважды, адрес с номером дома — адрес, миграции читаются.
 */
await import("../src/ai/assistant/tools/index.js");
const { prisma } = await import("../src/db.js");
const { createTestAgent } = await import("./helpers/ownAgent.js");
const { actorFor, cleanupAssistantActionAgents } = await import("./helpers/assistantActionFixture.js");
const { createPendingAssistantAction } = await import("../src/lib/assistantActions.js");
const { checkPromises } = await import("../src/telegram/assistantPromiseGuard.js");
const { assertNamesakeClear, assertNamesakeRoleChange } = await import("../src/lib/staffNamesake.js");
const { claimCardReshow, pressButtonReply, releaseCardReshow, reshowRefusal } = await import("../src/telegram/assistantCardExpiry.js");
const { noteSentMessage, resetSentMessageLogForTests } = await import("../src/telegram/sentMessageLog.js");
const { assertAddressIsNotDistrict } = await import("../src/ai/assistant/tools/districtPatch.js");

const runId = String(Date.now()).slice(-9);
const chatId = `66${runId}`;
const first = `Нигина${runId}`;
let director = "";
let one = "";
let two = "";
let expenseId = "";

beforeAll(async () => {
  director = await createTestAgent(`Ревьюдиректор${runId}`, "DIRECTOR");
  one = await createTestAgent(`${first} Саидова`);
  two = await createTestAgent(`${first} Саидова`);
  await prisma.agent.update({ where: { id: one }, data: { phone: `+99290${runId.slice(-5)}11` } });
  await prisma.agent.update({ where: { id: two }, data: { phone: `+99290${runId.slice(-5)}22` } });
  expenseId = (await prisma.expense.create({ data: { category: "OFFICE", amount: 100, month: new Date("2026-12-01T00:00:00Z"), note: `Вода ${runId}` } })).id;
});

afterAll(async () => {
  await prisma.assistantAction.deleteMany({ where: { agentId: { in: [director, one] } } });
  await prisma.expense.deleteMany({ where: { id: expenseId } });
  await cleanupAssistantActionAgents([director, one, two]);
  await prisma.$disconnect();
});

describe("файлы миграций", () => {
  it("все в UTF-8 без BOM", () => {
    const root = new URL("../prisma/migrations/", import.meta.url);
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const broken = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).filter((e) => {
      try {
        return utf8.decode(readFileSync(new URL(`${e.name}/migration.sql`, root))).startsWith("\uFEFF");
      } catch {
        return true;
      }
    }).map((e) => e.name);
    expect(broken).toEqual([]);
  });
});

describe("правка расхода", () => {
  it("поле, которого нет в «было → станет», даёт карточку, а не «уже сделано»", async () => {
    const view = await createPendingAssistantAction({ ...actorFor(director), can: () => true }, "update_expense", { expenseId, counterparty: "ООО Ручей" });
    expect(view.preview.was).toEqual(view.preview.becomes);
    expect(view.status).toBe("PENDING");
  });
});

describe("«напомню» в смысле «сообщаю» не трогается", () => {
  const none = { tools: new Set<string>(), cards: 0 };
  it.each([
    "Напомню, встреча завтра в 15:00.",
    "Напомню адрес: Айни 12.",
    "Напомню вам, что срок завтра.",
    "Напомню адрес объекта.",
    "Напомню расписание на завтра: показ в 10:00.",
    "Хотиррасон мекунам, ки вохӯрӣ пагоҳ аст.",
    "Хотиррасон мекунам: суроға Айнӣ 12.",
  ])("%s", (text) => {
    expect(checkPromises(text, none).reply).toBe(text);
  });
  it.each([
    "Напомню вам завтра.",
    "Хорошо, напомню.",
    "Завтра напомню, во сколько показ.",
    "Напомню о показе вечером.",
    "Я вам напомню, когда придёт время.",
    "Пагоҳ хотиррасон мекунам.",
    "Хуб, ба ёдатон мерасонам.",
  ])("обещание без задачи меняется: %s", (text) => {
    expect(checkPromises(text, none).reply).not.toBe(text);
  });
  it("чтение списка задач напоминанием не считается", () => {
    expect(checkPromises("Напомню вам завтра.", { tools: new Set(["list_my_tasks", "find_open_tasks"]), cards: 0 }).reply).not.toBe("Напомню вам завтра.");
    expect(checkPromises("Напомню вам завтра.", { tools: new Set(["book_showing"]), cards: 0 }).reply).toBe("Напомню вам завтра.");
  });
});

describe("тёзки одной роли", () => {
  it("переспрашиваются по цифрам телефона; названные цифры или не тёзкина фамилия — дальше", async () => {
    await expect(assertNamesakeClear(one, `отключи агента ${first}`)).rejects.toMatchObject({ code: "ASK", message: expect.stringContaining("•••11") });
    await expect(assertNamesakeClear(one, `ту ${first}, что на 11`)).resolves.toBeUndefined();
    await expect(assertNamesakeClear(one, `ту ${first}, что на 22`)).rejects.toMatchObject({ code: "ASK" });
    await expect(assertNamesakeRoleChange(one, "HEAD_OF_SALES", `сделай ${first} РОПом`)).rejects.toMatchObject({ code: "ASK" });
  });
});

async function card(status: "PENDING" | "EXPIRED" | "EXECUTED", n: number, messageId: number, argsHash = `h${n}`) {
  return prisma.assistantAction.create({
    data: {
      agentId: one, tool: "send_staff_message", args: {}, argsHash, snapshotBefore: {}, preview: {}, status,
      bundleId: `11111111-0000-4000-8000-${runId}${String(n).padStart(3, "0")}`,
      expiresAt: new Date(Date.now() + 600_000), cardChatId: chatId, cardMessageId: messageId,
    },
  });
}

describe("«да» словами", () => {
  it("перехватывается, только пока карточка — последнее сообщение Шабнам", async () => {
    resetSentMessageLogForTests();
    const live = await card("PENDING", 1, 500);
    noteSentMessage(chatId, 500);
    expect(await pressButtonReply(chatId, one, "да")).toContain("кнопку");
    noteSentMessage(chatId, 502);
    expect(await pressButtonReply(chatId, one, "да")).toBeNull();
    await prisma.assistantAction.delete({ where: { id: live.id } });
  });
});

describe("«Показать снова»", () => {
  it("старая карточка занимается один раз, после исполнения новой — не повторяется", async () => {
    const old = await card("EXPIRED", 2, 600, "same");
    expect(await claimCardReshow(old.bundleId!, [old])).toBe("claimed");
    expect(await claimCardReshow(old.bundleId!, [old])).toBe("shown");
    await releaseCardReshow(old.bundleId!);
    await card("EXECUTED", 3, 601, "same");
    expect(await claimCardReshow(old.bundleId!, [old])).toBe("done");
  });
  it("отказ, написанный для модели, человеку не показывается", () => {
    expect(reshowRefusal("BAD_ARGS", "передай patch.district")).not.toContain("patch");
    expect(reshowRefusal("ALREADY_DONE", "Новой карточки не нужно")).toBe("Это уже сделано, менять нечего.");
  });
});

describe("адрес и район", () => {
  it("адрес с номером дома принимается, даже если назвали район", async () => {
    await expect(assertAddressIsNotDistrict("Айни 12", "Айни 12, это район Шохмансур")).resolves.toBeUndefined();
    await expect(assertAddressIsNotDistrict("Шохмансур", "поменяй район на Шохмансур")).rejects.toMatchObject({ code: "BAD_ARGS" });
  });
});
