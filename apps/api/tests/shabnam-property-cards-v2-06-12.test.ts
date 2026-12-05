import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { formatPropertyCode, propertyPriceUsd } from "@royal-home/shared";

/**
 * КАРТОЧКИ ОБЪЕКТОВ V2 (06.12.2026): кнопка «Открыть в CRM», адрес ссылкой на карту, расстояние «рядом с …»,
 * цена в двух валютах, свой объект первым и «только мои». Всё за рубильником карточек; номера собственника нет нигде.
 */
vi.mock("../src/telegram/api.js", async (importOriginal) => {
  const previous = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "test-shabnam-cards-v2-transport";
  try {
    return await importOriginal<typeof import("../src/telegram/api.js")>();
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previous;
  }
});

vi.mock("../src/ai/assistant.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ai/assistant.js")>()),
  isAiAssistantEnabled: async () => true,
}));

import { prisma } from "../src/db.js";
import { renderPropertyCard, propertySelect, visibleCaptionLength } from "../src/telegram/assistantPropertyCardText.js";
import { handlePropertyMoreCallback, propertySelection, sendStaffPropertySelection } from "../src/telegram/assistantPropertyPages.js";
import { asksNear, asksOnlyOwn } from "../src/telegram/assistantPropertyWords.js";

const OWNER_DIGITS = "931234567";
const fetchMock = vi.fn<typeof fetch>();
const stamp = String(Date.now()).slice(-6);
const tag = [...stamp].map(digit => "абвгдежзик"[Number(digit)]).join("");
const districtName = `Навбахор-${tag}`;
const placeWord = `Зарнигорсой${tag}`;
const askerTelegramId = `71${stamp}3`;
const colleagueTelegramId = `72${stamp}3`;
const ids: string[] = [];
let asker: string;
let colleague: string;
let districtId: string;
let counter = 0;

const SETTINGS_FIELDS = { shabnamPropertyCardsEnabled: true, shabnamPropertyCardsCount: true, usdToTjsRate: true } as const;
let settingsBefore: Awaited<ReturnType<typeof readSettings>> | null = null;
const readSettings = () => prisma.settings.findUniqueOrThrow({ where: { id: "singleton" }, select: SETTINGS_FIELDS });

type Call = { method: string; body: Record<string, unknown> };
const calls: Call[] = [];
const captionOf = (call: Call) => String(call.body.caption ?? call.body.text ?? "");
const markup = (call: Call) => (call.body.reply_markup ?? null) as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> } | null;
const cardsSent = () => calls.filter(c => captionOf(c).includes("💰"));
const notes = () => calls.filter(c => c.method === "sendMessage" && !captionOf(c).includes("💰")).map(captionOf);
const codes = () => cardsSent().map(c => /ОБ-\d+/u.exec(captionOf(c))![0]);
const code = (p: { shortId: number }) => formatPropertyCode(p.shortId);
const button = () => calls.flatMap(c => markup(c)?.inline_keyboard.flat() ?? []).filter(b => b.callback_data?.startsWith("shp:")).at(-1) ?? null;
const noOwnerPhone = () => {
  for (const call of calls) {
    const whole = decodeURIComponent(JSON.stringify(call.body).replace(/%(?![\da-f]{2})/giu, "%25"));
    expect(whole.replace(/[^\d]/gu, "")).not.toContain(OWNER_DIGITS);
    expect(whole).not.toMatch(/tel:/u);
  }
};

async function create(owner: string, override: Record<string, unknown> = {}) {
  counter += 1;
  const row = await prisma.property.create({ data: {
    title: `Объект v2 ${counter}`, type: "APARTMENT", rooms: 2, areaSqm: 60, price: 550000, currency: "TJS", districtId,
    address: "ул. Айни, 5", status: "AVAILABLE", condition: "GOOD", marketType: "SECONDARY", assignedAgentId: owner,
    ownerContact: "+992 93 123 45 67", createdAt: new Date(Date.now() - 3_600_000 + counter * 1000), ...override,
  }, select: { id: true, shortId: true, status: true } });
  ids.push(row.id);
  return row;
}
const load = (id: string) => prisma.property.findUniqueOrThrow({ where: { id }, select: propertySelect });
const plain = (html: string) => html.replace(/<[^>]+>/gu, "");
const select = (props: Array<{ id: string; status: string }>) => ({ candidates: props.map(p => ({ id: p.id, status: p.status })) });
const privateScope = () => ({ chatId: askerTelegramId, agentId: asker });
const mode = (ownWords: string) => ({ enabled: true, crmBase: "https://crm.example.test", ownWords });
const press = (data: string) => handlePropertyMoreCallback({
  id: `cb-v2-${stamp}-${calls.length}-${data.slice(-3)}`, data, from: { id: Number(askerTelegramId) },
  message: { chat: { id: Number(askerTelegramId), type: "private" }, message_id: 5 },
});

beforeAll(async () => {
  asker = (await prisma.agent.create({ data: { fullName: "Сиёвуш Назаров", phone: `+992905${stamp}`, passwordHash: "x", role: "AGENT",
    telegramChatId: askerTelegramId, telegramUserId: askerTelegramId } })).id;
  colleague = (await prisma.agent.create({ data: { fullName: "Мехрона Саидова", phone: `+992906${stamp}`, passwordHash: "x", role: "AGENT",
    telegramChatId: colleagueTelegramId, telegramUserId: colleagueTelegramId } })).id;
  districtId = (await prisma.district.create({ data: { name: districtName, city: "Душанбе" } })).id;
  await prisma.settings.upsert({ where: { id: "singleton" }, update: {}, create: { id: "singleton" } });
  settingsBefore = await readSettings();
});
beforeEach(async () => {
  calls.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const method = String(input).split("/").pop() ?? "";
    calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json({ ok: true, result: method.startsWith("send") ? { message_id: 200 + calls.length } : true });
  });
  vi.stubGlobal("fetch", fetchMock);
  await prisma.settings.update({ where: { id: "singleton" }, data: { shabnamPropertyCardsEnabled: true, shabnamPropertyCardsCount: 2, usdToTjsRate: 11 } });
  await prisma.shabnamPropertyPage.deleteMany({ where: { agentId: { in: [asker, colleague] } } });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await prisma.property.deleteMany({ where: { id: { in: ids.splice(0) } } });
});
afterAll(async () => {
  if (settingsBefore) await prisma.settings.update({ where: { id: "singleton" }, data: settingsBefore });
  await prisma.shabnamPropertyPage.deleteMany({ where: { agentId: { in: [asker, colleague] } } });
  await prisma.agent.deleteMany({ where: { id: { in: [asker, colleague] } } });
  await prisma.district.delete({ where: { id: districtId } });
  await prisma.$disconnect();
});

describe("слова «только мои» и «рядом с …»", () => {
  it.each([
    "покажи мои квартиры в Сино", "мои объекты", "есть квартира моя на Айни", "объекты мои покажи", "покажи только мои",
    "что есть из моих", "а мои?", "мои новые двухкомнатные квартиры", "хонаҳои ман дар Сино", "объекти маро нишон деҳ",
    "хонахои 2-хучрагии ман", "хонаҳоям куҷост", "мой дом на продажу", "квартираи нави ман", "хонаҳои калони дуҳуҷрагии ман",
  ])("ясно про свои: %s", text => expect(asksOnlyOwn(text)).toBe(true));

  it.each([
    "мой клиент ищет квартиру в Сино", "моему клиенту нужна двушка", "найди квартиру моей маме", "покажи мои задачи",
    "из моих клиентов кто ищет дом", "ман хона меҷӯям", "маро хонаҳо нишон деҳ", "ба ман квартира лозим",
    "квартиры рядом с моим домом", "хона дар наздикии хонаи ман", "мой клиент хочет дом", "что есть у Ашана",
    "по объектам в Сино", "квартира для моего клиента",
    "хонаи мизоҷи ман", "хонаи бародари ман", "хонаи модари ман", "квартираи дӯсти ман", "хонаи нави падари ман",
  ])("неясно или не про свои: %s", text => expect(asksOnlyOwn(text)).toBe(false));

  it("«рядом с», «у …», «наздики» — да; район и «у меня клиент» — нет", () => {
    for (const text of ["квартиры рядом с цирком", "у Ашана", "возле рынка", "хона наздики Ашан", "назди бозор", "недалеко от парка"]) {
      expect(asksNear(text), text).toBe(true);
    }
    for (const text of ["квартиры в Сино", "у меня клиент на двушку", "дом в Фирдавси"]) expect(asksNear(text), text).toBe(false);
  });
});

describe("новая подпись: цена в двух валютах, карта, расстояние", () => {
  it("сомони и доллары по курсу из Настроек; долларовая цена — наоборот; курса нет — одна валюта", async () => {
    expect(propertyPriceUsd(550000, "TJS", 11)).toBe(50000);
    expect(propertyPriceUsd(550000, "TJS", null)).toBeNull();
    expect(propertyPriceUsd(65000, "USD", null)).toBe(65000);
    const tjs = await load((await create(asker)).id);
    const usd = await load((await create(asker, { price: 65000, currency: "USD" })).id);
    expect(plain(renderPropertyCard(tjs, "ru", "card", { usdToTjs: 11 })).split("\n")[0]).toMatch(/^💰 550.000 сомони · ≈ 50.000 \$$/u);
    expect(plain(renderPropertyCard(usd, "tg", "card", { usdToTjs: 11 })).split("\n")[0]).toMatch(/^💰 65.000 \$ · ≈ 715.000 сомони$/u);
    expect(plain(renderPropertyCard(tjs, "ru", "card", { usdToTjs: null })).split("\n")[0]).toMatch(/^💰 550.000 сомони$/u);
    expect(renderPropertyCard(tjs, "ru", "album")).not.toMatch(/≈|google\.com\/maps/u);
  });

  it("адрес ссылкой: по координатам, без них — поиском по адресу; коротко, без «Душанбе»", async () => {
    const point = await load((await create(asker, { lat: 38.5598, lng: 68.787 })).id);
    expect(renderPropertyCard(point, "ru", "card")).toContain(
      `📍 <a href="https://www.google.com/maps/search/?api=1&amp;query=38.5598%2C68.787">район ${districtName}, ул. Айни, 5</a>.`);
    const text = await load((await create(asker, { address: "г. Душанбе, ул. Айни, 5", landmark: "около парка" })).id);
    const html = renderPropertyCard(text, "ru", "card");
    expect(html).toContain(`query=${encodeURIComponent("Душанбе, ул. Айни, 5")}">район ${districtName}, ул. Айни, 5</a>. Ориентир около парка.`);
  });

  it("адрес с ориентиром около ста знаков, номер телефона не попадает ни в текст, ни в ссылку", async () => {
    const long = await load((await create(asker, {
      address: `ул. Айни, 5, тел +992 93 123 45 67, ${"очень длинное пояснение ".repeat(20)}`, landmark: `93-123-45-67 ${"за большим парком ".repeat(20)}`,
    })).id);
    const html = renderPropertyCard(long, "ru", "card", { usdToTjs: 11 });
    const line = plain(html).split("\n").find(row => row.startsWith("📍"))!;
    expect(line.length).toBeLessThanOrEqual(110);
    expect(decodeURIComponent(html).replace(/\D/gu, "")).not.toContain(OWNER_DIGITS);
    expect(visibleCaptionLength(html)).toBeLessThanOrEqual(1024);
  });

  it("длинный адрес в ссылке на карту обрезается", async () => {
    const row = await load((await create(asker, { address: `ул. Айни, ${"очень длинное пояснение 🏠 ".repeat(30)}` })).id);
    const query = /query=([^"&]+)"/u.exec(renderPropertyCard(row, "ru", "card"))![1]!;
    expect(Array.from(decodeURIComponent(query)).length).toBeLessThanOrEqual(150);
  });

  it("расстояние: «Рядом с» для близкого, «От» для дальнего, на двух языках", async () => {
    const row = await load((await create(asker)).id);
    expect(renderPropertyCard(row, "ru", "card", { distance: { meters: 347, place: "Ашан", near: true } })).toContain("📏 Рядом с «Ашан»: ≈ 350 м");
    expect(renderPropertyCard(row, "ru", "card", { distance: { meters: 1840, place: "Ашан", near: false } })).toContain("📏 От «Ашан»: ≈ 1,8 км");
    expect(renderPropertyCard(row, "tg", "card", { distance: { meters: 30, place: "Ашан", near: true } })).toContain("📏 Назди «Ашан»: ≈ 30 м");
  });

  it("поиск по месту: расстояние только когда спрашивали «рядом с …»", async () => {
    const p = await create(asker);
    const result = { total: 1, searched: { liveFound: 1, place: "Ашан" }, items: [{ id: p.id, status: p.status, distanceM: 420, near: true }] };
    const asked = propertySelection("find_properties_by_place", result, { landmark: "Ашан" })!;
    await sendStaffPropertySelection(privateScope(), asked, 2, "ru", mode("квартиры рядом с Ашаном"));
    expect(captionOf(cardsSent()[0]!)).toContain("📏 Рядом с «Ашан»: ≈ 420 м");
    calls.length = 0;
    await prisma.shabnamPropertyPage.deleteMany({ where: { agentId: asker } });
    await sendStaffPropertySelection(privateScope(), asked, 2, "ru", mode("квартиры в Ашане"));
    expect(captionOf(cardsSent()[0]!)).not.toContain("📏");
  });

  it("кнопка «Открыть в CRM» на двух языках", async () => {
    const p = await create(colleague);
    await sendStaffPropertySelection(privateScope(), select([p]), 2, "ru", mode("квартиры"));
    expect(markup(cardsSent()[0]!)!.inline_keyboard[0]![0]!.text).toBe("🔗 Открыть в CRM");
    calls.length = 0;
    await sendStaffPropertySelection(privateScope(), select([p]), 2, "tg", mode("хонаҳо"));
    expect(markup(cardsSent()[0]!)!.inline_keyboard[0]![0]!.text).toBe("🔗 Дар CRM кушодан");
    noOwnerPhone();
  });
});

describe("свой объект первым", () => {
  const mixed = async () => {
    const other1 = await create(colleague);
    const mine = await create(asker);
    const other2 = await create(colleague);
    // Принятый мной, но ведёт другой — тоже свой.
    const taken = await create(colleague, { intakeAgentId: asker });
    return { other1, mine, other2, taken, all: [other1, mine, other2, taken] };
  };

  it("личка: свои (веду или принял) впереди, порция обычная, «Ещё» продолжает тот же порядок", async () => {
    const { all, mine, taken, other1, other2 } = await mixed();
    await sendStaffPropertySelection(privateScope(), select(all), 2, "ru", mode("квартиры в Сино"));
    expect(codes()).toEqual([code(mine), code(taken)]);
    expect(notes().join()).not.toContain("Ещё рядом");
    const data = button()!.callback_data!;
    calls.length = 0;
    await press(data);
    expect(codes()).toEqual([code(other1), code(other2)]);
  });

  it.each([
    ["ru", "покажи мои квартиры", "Других вариантов: 2"],
    ["tg", "хонаҳои ман", "Вариантҳои дигар: 2"],
  ] as const)("«только мои» (%s): чужих карточек нет, одна строка про остальные", async (lang, words, line) => {
    const { all, mine, taken } = await mixed();
    await sendStaffPropertySelection(privateScope(), select(all), 2, lang, mode(words));
    expect(codes()).toEqual([code(mine), code(taken)]);
    expect(notes()).toEqual([line]);
    expect(button()).toBeNull();
    noOwnerPhone();
  });

  it("«только мои» и своих больше порции: строка уходит вместе с кнопкой, «Ещё» даёт только своих", async () => {
    const props = [await create(asker), await create(colleague), await create(asker), await create(asker)];
    await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", mode("мои объекты"));
    expect(notes()).toHaveLength(1);
    expect(notes()[0]!.split("\n")[0]).toBe("Других вариантов: 1");
    const data = button()!.callback_data!;
    calls.length = 0;
    await press(data);
    expect(codes()).toEqual([code(props[3]!)]);
  });

  it("своих среди найденного нет: честная строка, чужие под видом своих не идут", async () => {
    const props = [await create(colleague), await create(colleague)];
    expect(await sendStaffPropertySelection(privateScope(), select(props), 2, "ru", mode("мои квартиры"))).toBe("handled");
    expect(cardsSent()).toHaveLength(0);
    expect(notes()).toEqual(["Ваших среди найденного нет.\nДругих вариантов: 2"]);
    expect(button()!.text).toBe("Показать остальные");
    const data = button()!.callback_data!;
    calls.length = 0;
    await press(data);
    expect(codes()).toEqual([code(props[0]!), code(props[1]!)]);
    noOwnerPhone();
  });

  it("группа: «свой» — тот, кто спросил, а не тот, кто регистрировал группу", async () => {
    const chatId = `-1008${stamp}`;
    const registered = await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: asker, contextEnabledAt: new Date() } });
    try {
      const { all, mine } = await mixed();
      const group = { registeredAt: registered.createdAt, contextEnabledAt: registered.contextEnabledAt!, addressed: true };
      await sendStaffPropertySelection({ chatId, agentId: colleague, telegramUserId: colleagueTelegramId, group }, select(all), 2, "ru", mode("квартиры"));
      expect(codes()).not.toContain(code(mine));
      expect(codes()).toHaveLength(2);
      noOwnerPhone();
    } finally {
      await prisma.assistantTelegramGroup.delete({ where: { chatId } });
    }
  });

  it.each([
    ["ru", "мои квартиры у Ашана", "Ещё рядом: 1"],
    ["tg", "хонаҳои ман назди Ашан", "Боз дар наздикӣ: 1"],
  ] as const)("поиск вокруг места на карте (%s): строка про остальных говорит «рядом»", async (lang, words, line) => {
    const mine = await create(asker);
    const other = await create(colleague);
    const result = { total: 2, searched: { liveFound: 2, place: "Ашан" }, items: [mine, other].map(p => ({ id: p.id, status: p.status, distanceM: 100, near: true })) };
    await sendStaffPropertySelection(privateScope(), propertySelection("find_properties_by_place", result, { landmark: "Ашан" })!, 2, lang, mode(words));
    expect(codes()).toEqual([code(mine)]);
    expect(notes()).toEqual([line]);
  });

  it("название места длиннее двухсот знаков не ломает разбор выдачи", async () => {
    const p = await create(asker);
    const place = `${"Очень длинное место 🏠 ".repeat(20)}конец`;
    const result = { total: 9, searched: { liveFound: 9, place }, items: [{ id: p.id, status: p.status, distanceM: 100, near: true }] };
    const found = propertySelection("find_properties_by_place", result, { landmark: place })!;
    expect(found.capped).toBe(true);
    expect(Array.from(found.place!)).toHaveLength(100);
    expect(found.place).not.toMatch(/\p{Surrogate}/u);
  });

  it("группа: «Ещё» нажал другой сотрудник — первыми идут объекты того, кто спрашивал", async () => {
    const chatId = `-1009${stamp}`;
    const registered = await prisma.assistantTelegramGroup.create({ data: { chatId, registeredByAgentId: asker, contextEnabledAt: new Date() } });
    try {
      const first = [await create(colleague), await create(colleague)];
      const group = { registeredAt: registered.createdAt, contextEnabledAt: registered.contextEnabledAt!, addressed: true };
      await sendStaffPropertySelection({ chatId, agentId: asker, telegramUserId: askerTelegramId, group },
        { ...select(first), filters: { districtName }, capped: true }, 2, "ru", mode("квартиры в этом районе"));
      const data = button()!.callback_data!;
      const mine = await create(asker, { createdAt: new Date(Date.now() - 86_400_000) });
      const theirs = await create(colleague);
      calls.length = 0;
      await handlePropertyMoreCallback({
        id: `cb-v2-group-${stamp}`, data, from: { id: Number(colleagueTelegramId) },
        message: { chat: { id: Number(chatId), type: "supergroup" }, message_id: 6 },
      });
      expect(codes()).toEqual([code(mine), code(theirs)]);
      noOwnerPhone();
    } finally {
      await prisma.assistantTelegramGroup.delete({ where: { chatId } });
    }
  });

  it("рубильник выключен: порядок прежний, строки про остальных нет", async () => {
    const { all, other1, mine, other2 } = await mixed();
    await sendStaffPropertySelection(privateScope(), select(all), 3, "ru", { enabled: false, ownWords: "мои квартиры" });
    expect(calls.map(captionOf).filter(Boolean).map(text => /ОБ-\d+/u.exec(text)?.[0])).toEqual([code(other1), code(mine), code(other2)]);
    expect(calls.map(captionOf).join()).not.toContain("Ещё рядом");
  });

  it("свой за пределом восьми найденных доискивается и идёт первым, дальше «Ещё» без повторов", async () => {
    const mine = await create(asker);
    const others = [];
    for (let i = 0; i < 9; i += 1) others.push(await create(colleague));
    // Выдача поиска — восемь самых новых, свой (самый старый) в неё не попал.
    const rows = [...others].reverse().slice(0, 8);
    const found = propertySelection("search_properties", rows, { districtName })!;
    expect(found.capped).toBe(true);
    await sendStaffPropertySelection(privateScope(), found, 2, "ru", mode("квартиры в этом районе"));
    expect(codes()).toEqual([code(mine), code(rows[0]!)]);

    calls.length = 0;
    await prisma.shabnamPropertyPage.deleteMany({ where: { agentId: asker } });
    await sendStaffPropertySelection(privateScope(), found, 2, "ru", mode("мои квартиры"));
    expect(codes()).toEqual([code(mine)]);
    expect(notes()).toEqual(["Других вариантов: 8+"]);
  });

  it("поиск по месту: свой за обрезанной выдачей доискивается тем же инструментом", async () => {
    const mine = await create(asker, { landmark: placeWord });
    const other = await create(colleague, { landmark: placeWord });
    const result = { total: 2, searched: { liveFound: 2, place: null }, items: [{ id: other.id, status: other.status }] };
    const found = propertySelection("find_properties_by_place", result, { landmark: placeWord, limit: 1 })!;
    await sendStaffPropertySelection(privateScope(), found, 2, "ru", mode("что есть"));
    expect(codes()).toEqual([code(mine), code(other)]);
  });

  it("«рядом» главнее: свой дальний не встаёт впереди тех, что действительно у места", async () => {
    const far = await create(asker);
    const near = await create(colleague);
    const result = { total: 2, searched: { liveFound: 2, place: "Ашан" }, items: [
      { id: near.id, status: near.status, distanceM: 200, near: true }, { id: far.id, status: far.status, distanceM: 2400, near: false },
    ] };
    await sendStaffPropertySelection(privateScope(), propertySelection("find_properties_by_place", result, { landmark: "у Ашана" })!, 2, "ru", mode("у Ашана"));
    expect(codes()).toEqual([code(near), code(far)]);
  });
});
