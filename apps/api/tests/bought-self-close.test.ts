import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcrypt";
import { prisma } from "../src/db.js";
import {
  checkBoughtOnCall,
  checkExplicitRefusal,
  clientLinesOfTranscript,
  detectExplicitRefusal,
} from "../src/lib/explicitRefusalDetector.js";
import { BOUGHT_HINT_MARKER, SUSPECTED_REFUSAL_MARKER, autopickQuietWhere, noOpenBoughtHintWhere } from "../src/lib/boughtHint.js";
import { DEFAULT_MATCH_POLICY, waitingBuyerWhere } from "../src/lib/matchPolicy.js";

/**
 * «Клиент купил сам» (06.12.2026, пункт 8 плана разбора заявки 03.12, рубильник boughtSelfCloseEnabled).
 *
 * Карточку сам детектор не закрывает (решение Р-6): «купил» — в переписке или в реплике клиента на звонке с итогом
 * «отказ» — даёт подсказку с задачей, и пока она открыта, автоподбор клиенту не пишет. Ждущая заявка на удаление тоже
 * глушит только автоподбор: спрос, «Кому подойдёт» и рынок клиента видят. Корпус выдуманный.
 */

const runId = Date.now();
let agentId: string;
const clientIds: string[] = [];

async function makeBuyer(label: string) {
  const c = await prisma.client.create({
    data: {
      fullName: `Купил сам ${label} ${runId}`,
      phone: `+99293${String(runId).slice(-6)}${clientIds.length}`,
      source: "PHONE_CALL",
      kind: "BUYER",
      assignedAgentId: agentId,
      acceptedAt: new Date(),
      lastContactAt: new Date(),
      budgetMax: 500000,
    },
  });
  clientIds.push(c.id);
  return c;
}

async function hints(clientId: string) {
  return prisma.interaction.findMany({ where: { clientId, type: "SYSTEM" }, orderBy: { createdAt: "asc" } });
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash("testpass123", 4);
  agentId = (await prisma.agent.create({
    data: { fullName: "Агент купил-сам", phone: `+99291${String(runId).slice(-7)}`, role: "AGENT", passwordHash },
  })).id;
});

afterEach(async () => {
  await prisma.settings.update({ where: { id: "singleton" }, data: { boughtSelfCloseEnabled: true } });
});

afterAll(async () => {
  await prisma.clientDeleteRequest.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.interaction.deleteMany({ where: { clientId: { in: clientIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.$disconnect();
});

describe("«купил» по-таджикски (чистая функция)", () => {
  it.each([
    "Мо аллакай харидем, ташаккур",
    "Худамон харидем хонаро",
    "Харидем худамон, лозим нест",
    "Ман аллакай як хона харидам",
    "Худамон харид кардем, ташаккур",
  ])("%s → BOUGHT_SELF", (text) => {
    expect(detectExplicitRefusal(text, "BUYER")?.reason).toBe("BOUGHT_SELF");
  });

  it.each([
    "Хона харидан мехоҳем дар Сино",
    "Кай харидем? Ҳоло намедонам",
    // Ревью #591: «хочу купить сам», а не «купил».
    "Ман худам харид мекунам",
    "Худам хона харид кардан мехоҳам",
    "худам харидам мехоҳам",
  ])("%s — не «купил»", (text) => {
    expect(detectExplicitRefusal(text, "BUYER")?.reason).not.toBe("BOUGHT_SELF");
  });
});

describe("реплики клиента из расшифровки", () => {
  it("берёт только строки «Клиент:», слова агента не в счёт", () => {
    const transcript = "Агент: Вы уже купили квартиру?\r\nКлиент: Да, уже купили, спасибо.\nАгент: Понятно.";
    expect(clientLinesOfTranscript(transcript)).toEqual(["Да, уже купили, спасибо."]);
  });

  it("без меток — пусто", () => {
    expect(clientLinesOfTranscript("Уже купили квартиру")).toEqual([]);
  });
});

describe("звонок с итогом «отказ» и словами «уже купили»", () => {
  it("клиент сказал «уже купили» — подсказка «купил» с задачей", async () => {
    const c = await makeBuyer("звонок");
    await checkBoughtOnCall({
      clientId: c.id,
      transcript: "Агент: Добрый день, вы ещё ищете квартиру?\nКлиент: Нет, мы уже купили квартиру, спасибо.",
    });
    const rows = await hints(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].notes?.startsWith(BOUGHT_HINT_MARKER)).toBe(true);
    expect(rows[0].notes).toContain("слова на звонке");
    expect(rows[0].nextAction).not.toBeNull();
    // Карточка не закрыта (Р-6).
    const after = await prisma.client.findUnique({ where: { id: c.id } });
    expect(after?.refusalReason).toBeNull();
    expect(after?.status).not.toBe("LOST");
  });

  it("«купили?» спросил агент, клиент ответил «нет» — подсказки нет", async () => {
    const c = await makeBuyer("агент-спросил");
    await checkBoughtOnCall({
      clientId: c.id,
      transcript: "Агент: Вы уже купили квартиру?\nКлиент: Нет, пока ищем, перезвоните через неделю.",
    });
    expect(await hints(c.id)).toHaveLength(0);
  });

  it("прочий отказ на звонке («дорого») этот путь не трогает", async () => {
    const c = await makeBuyer("другой-отказ");
    await checkBoughtOnCall({ clientId: c.id, transcript: "Клиент: Не буду покупать, извините" });
    expect(await hints(c.id)).toHaveLength(0);
  });

  it("рубильник выключен — со звонка ничего, в переписке подсказка прежняя", async () => {
    await prisma.settings.update({ where: { id: "singleton" }, data: { boughtSelfCloseEnabled: false } });
    const c = await makeBuyer("выкл");
    await checkBoughtOnCall({ clientId: c.id, transcript: "Клиент: Уже купили, спасибо" });
    expect(await hints(c.id)).toHaveLength(0);

    await checkExplicitRefusal({ clientId: c.id, text: "Уже купили, спасибо" });
    const rows = await hints(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].notes?.startsWith(SUSPECTED_REFUSAL_MARKER)).toBe(true);
  });

  it("переписка и звонок — одна подсказка, а не две (общий дедуп)", async () => {
    const c = await makeBuyer("дедуп");
    await checkExplicitRefusal({ clientId: c.id, text: "Уже купили квартиру, спасибо" });
    await checkBoughtOnCall({ clientId: c.id, transcript: "Клиент: Да, уже купили" });
    expect(await hints(c.id)).toHaveLength(1);
  });
});

describe("автоподбор молчит, пока подсказка «купил» открыта", () => {
  async function passesHintFilter(clientId: string) {
    return (await prisma.client.count({ where: { id: clientId, ...noOpenBoughtHintWhere() } })) === 1;
  }

  it("открытая подсказка глушит, закрытая агентом задача — уже нет", async () => {
    const c = await makeBuyer("глушит");
    expect(await passesHintFilter(c.id)).toBe(true);
    await checkExplicitRefusal({ clientId: c.id, text: "Уже купили квартиру, спасибо" });
    expect(await passesHintFilter(c.id)).toBe(false);

    await prisma.interaction.updateMany({ where: { clientId: c.id, type: "SYSTEM" }, data: { completedAt: new Date() } });
    expect(await passesHintFilter(c.id)).toBe(true);
  });

  it("подсказка старше 30 дней автоподбор больше не держит", async () => {
    const c = await makeBuyer("старая");
    await checkExplicitRefusal({ clientId: c.id, text: "Уже купили квартиру, спасибо" });
    await prisma.interaction.updateMany({
      where: { clientId: c.id, type: "SYSTEM" },
      data: { createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) },
    });
    expect(await passesHintFilter(c.id)).toBe(true);
  });

  it("обычная подсказка об отказе («не буду покупать») автоподбор не глушит", async () => {
    const c = await makeBuyer("не-купил");
    await checkExplicitRefusal({ clientId: c.id, text: "Не буду покупать, извините за беспокойство" });
    expect(await passesHintFilter(c.id)).toBe(true);
  });
});

describe("заявка на удаление глушит только автоподбор (ревью #591)", () => {
  async function isWaiting(clientId: string) {
    return (await prisma.client.count({ where: { AND: [{ id: clientId }, waitingBuyerWhere(DEFAULT_MATCH_POLICY)] } })) === 1;
  }
  async function autopickAllowed(clientId: string) {
    return (await prisma.client.count({ where: { AND: [{ id: clientId }, ...autopickQuietWhere()] } })) === 1;
  }

  it("ждущая заявка: автоподбор молчит, а спрос / «Кому подойдёт» / рынок клиента видят; отклонена — автоподбор снова пишет", async () => {
    const c = await makeBuyer("удаление");
    expect(await isWaiting(c.id)).toBe(true);
    expect(await autopickAllowed(c.id)).toBe(true);

    const req = await prisma.clientDeleteRequest.create({
      data: { clientId: c.id, requestedById: agentId, reason: "OTHER", comment: "клиент купил сам" },
    });
    expect(await autopickAllowed(c.id)).toBe(false);
    expect(await isWaiting(c.id)).toBe(true);

    await prisma.clientDeleteRequest.update({ where: { id: req.id }, data: { status: "REJECTED" } });
    expect(await autopickAllowed(c.id)).toBe(true);
  });
});
