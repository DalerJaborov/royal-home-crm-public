import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseContactFacts } from "@royal-home/shared";
import { prisma } from "../src/db.js";
import { contactProfileForPrompt, rememberChatMemory, rememberContactTurn } from "../src/lib/contactProfileMemory.js";
import { identitiesForMessengerChannel, recordContactFacts, resolveContactProfile, setContactCategory } from "../src/lib/contactProfiles.js";
import type { LeadDraft } from "../src/ai/leadQualifier.js";

/**
 * ПАМЯТЬ БОТА О ЧЕЛОВЕКЕ — что уходит в досье после хода и что возвращается в промт.
 *
 * Проверяется ровно то, из-за чего это написано (владелец 21.09.2026: «карточка —
 * основа, чтобы бот никогда не путался»), и то, чем это легче всего испортить:
 *
 *  1. бюджет и район из черновика доживают до СЛЕДУЮЩЕГО разговора;
 *  2. диалоговое состояние (`stage`, `pendingShowing`) в память человека НЕ
 *     попадает — иначе новый разговор начинался бы с середины прошлого;
 *  3. то, что уже стоит в черновике текущего разговора, в блок не дублируется;
 *  4. «модель не уверена» роль не заучивает;
 *  5. пустое досье даёт null, а не блок «мы тебя знаем».
 *
 * Идентификаторы — из одной полосы фиксированной длины, с уборкой за собой
 * (известная ловушка этого репозитория: иначе они сталкиваются между файлами и
 * на повторе прогона).
 */

const digits6 = String(Date.now()).slice(-6);
const WA_ID = `992917${digits6.slice(0, 3)}`;
const WA_ID2 = `992918${digits6.slice(0, 3)}`;
const WA_ID3 = `992919${digits6.slice(0, 3)}`;
const WA_ID4 = `992916${digits6.slice(0, 3)}`;
const WA_ID5 = `992915${digits6.slice(0, 3)}`;
const WA_ID6 = `992914${digits6.slice(0, 3)}`;
const WA_ID7 = `992913${digits6.slice(0, 3)}`;
const WA_ID8 = `992912${digits6.slice(0, 3)}`;
const CONV = `conv-memory-${digits6}`;

const created: string[] = [];

async function cleanup(): Promise<void> {
  const ids = new Set(created);
  const rows = await prisma.contactIdentity.findMany({
    where: { value: { in: [WA_ID, WA_ID2, WA_ID3, WA_ID4, WA_ID5, WA_ID6, WA_ID7, WA_ID8] } },
    select: { profileId: true },
  });
  for (const row of rows) ids.add(row.profileId);
  const list = [...ids];
  if (list.length === 0) return;
  await prisma.contactIdentity.deleteMany({ where: { profileId: { in: list } } });
  await prisma.contactProfile.deleteMany({ where: { id: { in: list } } });
}

beforeAll(cleanup);
afterAll(cleanup);

async function profileFor(waId: string): Promise<string> {
  const resolved = await resolveContactProfile({ identities: identitiesForMessengerChannel("WHATSAPP", waId) });
  expect(resolved).not.toBeNull();
  created.push(resolved!.profileId);
  return resolved!.profileId;
}

describe("память бота о человеке", () => {
  it("бюджет и район из черновика доживают до следующего разговора, а состояние диалога — нет", async () => {
    const profileId = await profileFor(WA_ID);
    const draft: LeadDraft = {
      stage: "awaiting_phone",
      intent: "buy",
      budgetMax: 480000,
      districtName: "Сино",
      rooms: 2,
      pendingShowing: { at: new Date().toISOString() } as never,
    };
    await rememberContactTurn({ profileId, conversationId: CONV, draft, selfName: "Далер" });

    const row = await prisma.contactProfile.findUnique({ where: { id: profileId }, select: { facts: true } });
    const facts = parseContactFacts(row!.facts);
    expect(facts.buyer.budgetMax?.v).toBe(480000);
    expect(facts.buyer.districtName?.v).toBe("Сино");
    expect(facts.buyer.rooms?.v).toBe(2);
    // Диалоговое состояние в памяти ЧЕЛОВЕКА не живёт.
    expect(facts.buyer.stage).toBeUndefined();
    expect(facts.buyer.pendingShowing).toBeUndefined();

    // Новый разговор: черновик пустой — значит всё известное печатается из досье.
    const forPrompt = await contactProfileForPrompt(profileId, { stage: "chatting" });
    expect(forPrompt).not.toBeNull();
    expect(forPrompt!.category).toBe("BUYER");
    expect(forPrompt!.selfName).toBe("Далер");
    expect(forPrompt!.buyer.join(" ")).toContain("480000");
    expect(forPrompt!.buyer.join(" ")).toContain("Сино");
  });

  it("то, что уже стоит в черновике этого разговора, в досье-блок не дублируется", async () => {
    const profileId = await profileFor(WA_ID);
    await rememberContactTurn({
      profileId,
      conversationId: CONV,
      draft: { stage: "chatting", intent: "buy", budgetMax: 480000, districtName: "Сино" },
    });
    const forPrompt = await contactProfileForPrompt(profileId, {
      stage: "chatting",
      budgetMax: 480000,
      districtName: "Сино",
    });
    expect(forPrompt).not.toBeNull();
    expect(forPrompt!.buyer.join(" ")).not.toContain("480000");
    expect(forPrompt!.buyer.join(" ")).not.toContain("Сино");
  });

  it("«модель не уверена» роль не заучивает", async () => {
    const profileId = await profileFor(WA_ID2);
    await rememberContactTurn({
      profileId,
      conversationId: CONV,
      draft: { stage: "chatting", intent: "sell", confident: false },
    });
    const row = await prisma.contactProfile.findUnique({ where: { id: profileId }, select: { category: true } });
    expect(row!.category).toBe("UNKNOWN");
  });

  it("неуверенный ход не перетирает намерение, записанное уверенным (AI-DIALOGUE02)", async () => {
    const profileId = await profileFor(WA_ID2);
    await rememberContactTurn({
      profileId,
      conversationId: CONV,
      draft: { stage: "chatting", intent: "buy", budgetMax: 300000, confident: true },
    });
    // Неуверенная реплика: намерение иное, а бюджет и район человек назвал по-настоящему.
    await rememberContactTurn({
      profileId,
      conversationId: CONV,
      draft: { stage: "chatting", intent: "rent", districtName: "Фирдавси", confident: false },
    });
    const row = await prisma.contactProfile.findUnique({ where: { id: profileId }, select: { facts: true, category: true } });
    const facts = parseContactFacts(row!.facts);
    expect(row!.category).toBe("BUYER");
    expect(facts.buyer.intent?.v).toBe("buy");
    // Остальные факты неуверенный ход пишет как прежде.
    expect(facts.buyer.districtName?.v).toBe("Фирдавси");

    // Уверенный ход с тем же «rent» намерение и категорию обновляет.
    await rememberContactTurn({
      profileId,
      conversationId: CONV,
      draft: { stage: "chatting", intent: "rent", confident: true },
    });
    const after = await prisma.contactProfile.findUnique({ where: { id: profileId }, select: { facts: true } });
    expect(parseContactFacts(after!.facts).buyer.intent?.v).toBe("rent");
    await prisma.contactProfile.update({ where: { id: profileId }, data: { facts: {}, category: "UNKNOWN" } });
  });

  it("названное продавцом про объект запоминается как счёт кода, а не как слова модели", async () => {
    const profileId = await profileFor(WA_ID2);
    await rememberContactTurn({
      profileId,
      conversationId: CONV,
      draft: { stage: "chatting", intent: "sell" },
      sellerFacts: { area: true, floor: true },
    });
    const row = await prisma.contactProfile.findUnique({ where: { id: profileId }, select: { facts: true } });
    const facts = parseContactFacts(row!.facts);
    expect(facts.seller.area?.v).toBe(true);
    expect(facts.seller.area?.src).toBe("guard");

    const forPrompt = await contactProfileForPrompt(profileId, { stage: "chatting" });
    expect(forPrompt!.seller.join(" ")).toContain("площадь");
  });

  it("пустое досье даёт null — блока «мы тебя знаем» на первом сообщении не будет", async () => {
    const profileId = await profileFor(WA_ID2);
    await prisma.contactProfile.update({
      where: { id: profileId },
      data: { facts: {}, category: "UNKNOWN", language: null, displayName: null, nameSource: null, messagesIn: 0 },
    });
    expect(await contactProfileForPrompt(profileId, { stage: "chatting" })).toBeNull();
  });

  it("память оператора чата (покупатель) ложится в досье: роль, комнаты, район, бюджет словами (N2)", async () => {
    const profileId = await profileFor(WA_ID3);
    const operator = { version: 2, role: "buyer", details: { rooms: "2", district: "Сино", budget: "650000" }, updatedAt: new Date().toISOString() };
    await rememberChatMemory({ profileId, conversationId: CONV, operator, draft: { stage: "chatting" } });
    const row = await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId }, select: { facts: true, category: true } });
    const facts = parseContactFacts(row.facts);
    expect(row.category).toBe("BUYER");
    expect(facts.buyer.intent?.v).toBe("buy");
    expect(facts.buyer.rooms?.v).toBe(2);
    expect(facts.buyer.districtName?.v).toBe("Сино");
    expect(String(facts.buyer.budgetText?.v)).toContain("650");
    // Повтор того же хода ничего не портит.
    await rememberChatMemory({ profileId, conversationId: CONV, operator, draft: { stage: "chatting" } });
    expect(parseContactFacts((await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId } })).facts).buyer.rooms?.v).toBe(2);
  });

  it("продавец: признаки «назвал» и цена словами; номер телефона вместо района в досье не попадает (N2)", async () => {
    const profileId = await profileFor(WA_ID4);
    const operator = { version: 2, role: "seller", details: { rooms: "3", district: "тел 900 00 00 00", area: "80", price: "$55 000" } };
    await rememberChatMemory({ profileId, conversationId: CONV, operator, draft: { districtName: "+992 900 00 00 00" } });
    const facts = parseContactFacts((await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId } })).facts);
    expect(facts.seller.area?.v).toBe(true);
    expect(String(facts.seller.priceText?.v)).toContain("55");
    // Комнаты и район продавца — про его объект: в «ищет» (buyer) они не попадают.
    expect(facts.buyer.rooms).toBeUndefined();
    expect(facts.buyer.districtName).toBeUndefined();
    expect(facts.buyer.intent?.v).toBe("sell");
    expect(JSON.stringify(facts)).not.toMatch(/900\s?00/);
    // Пустая память и отсутствие досье — тихо ничего.
    await expect(rememberChatMemory({ profileId: null, conversationId: CONV, operator })).resolves.toBeUndefined();
    await expect(rememberChatMemory({ profileId, conversationId: CONV, operator: "мусор" })).resolves.toBeUndefined();
  });

  const facts = async (profileId: string) => {
    const row = await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId }, select: { facts: true, category: true } });
    return { ...parseContactFacts(row.facts), category: row.category };
  };
  const memory = (role: string, details: Record<string, string>) => ({ version: 2, role, details, updatedAt: new Date().toISOString() });

  it("смена намерения убирает прежнее «ищет»; записанное агентом остаётся; неуверенная сумма не пишется (ревью 24.12, п. 4)", async () => {
    const profileId = await profileFor(WA_ID5);
    await rememberChatMemory({ profileId, conversationId: CONV, operator: memory("buyer", { rooms: "2", district: "Сино", budget: "от 500 до 700 тыс" }) });
    let f = await facts(profileId);
    expect(f.buyer.budgetText?.v).toBe("от 500 тыс. до 700 тыс.");
    expect(f.buyer.rooms?.v).toBe(2);
    await recordContactFacts({ profileId, domain: "buyer", values: { type: "дом" }, source: "agent" });
    await rememberChatMemory({ profileId, conversationId: CONV, operator: memory("seller", { rooms: "3", district: "Шохмансур", price: "500-700" }) });
    f = await facts(profileId);
    expect(f.category).toBe("SELLER");
    expect(f.buyer.intent?.v).toBe("sell");
    expect(f.buyer.rooms).toBeUndefined();
    expect(f.buyer.districtName).toBeUndefined();
    expect(f.buyer.budgetText).toBeUndefined();
    expect(f.buyer.type?.v).toBe("дом");
    // «500-700» без единицы — неизвестно, сомони или тысячи: цены нет вовсе.
    expect(f.seller.priceText).toBeUndefined();
  });

  it("аренда — не покупка: ни намерения, ни категории покупателя (сдающий тоже «rent»)", async () => {
    const profileId = await profileFor(WA_ID6);
    await rememberChatMemory({ profileId, conversationId: CONV, operator: memory("rent", { budget: "3000 сомони" }) });
    const f = await facts(profileId);
    expect(f.category).not.toBe("BUYER");
    expect(f.buyer.intent).toBeUndefined();
    expect(f.buyer.budgetText).toBeUndefined();
  });

  it("продавец из старого черновика: комнаты и район его объекта не ложатся в «ищет»", async () => {
    const profileId = await profileFor(WA_ID7);
    await rememberChatMemory({ profileId, conversationId: CONV, operator: null,
      draft: { intent: "sell", confident: true, rooms: 3, districtName: "Сино", budgetMax: 700000 } });
    const f = await facts(profileId);
    expect(f.buyer.intent?.v).toBe("sell");
    expect(f.buyer.rooms).toBeUndefined();
    expect(f.buyer.districtName).toBeUndefined();
    expect(f.buyer.budgetMax).toBeUndefined();
  });

  it("ручное «Кто это на самом деле» агента модель не перебивает; агент — может (ревью 24.12, п. 5)", async () => {
    const profileId = await profileFor(WA_ID8);
    await setContactCategory({ profileId, category: "JOB", source: "agent" });
    await rememberChatMemory({ profileId, conversationId: CONV, operator: memory("buyer", { rooms: "2" }) });
    await rememberContactTurn({ profileId, conversationId: CONV, draft: { intent: "sell", confident: true } as LeadDraft });
    expect((await facts(profileId)).category).toBe("JOB");
    await setContactCategory({ profileId, category: "BUYER", source: "agent" });
    expect((await facts(profileId)).category).toBe("BUYER");
  });

  it("без досье (старый диалог до карточек) чтение молча даёт null, а не падает", async () => {
    expect(await contactProfileForPrompt(null, { stage: "chatting" })).toBeNull();
    expect(await contactProfileForPrompt("нет-такого-досье", { stage: "chatting" })).toBeNull();
  });
});
