import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseContactFacts, type ContactFact } from "@royal-home/shared";
import { mergeDraft, type LeadDraft, type QualifyResult } from "../src/ai/leadQualifier.js";
import { prisma } from "../src/db.js";
import { buyerValuesToStore, readableBuyerFacts } from "../src/lib/buyerFacts.js";
import { buildChatInterest, readOperatorMemory } from "../src/lib/chatInterest.js";
import { budgetPhraseFromWords } from "../src/lib/clientBudget.js";
import { clientPlaceAnswer, officialDistrictAnswer } from "../src/lib/clientPlace.js";
import { contactProfileForPrompt, rememberChatMemory } from "../src/lib/contactProfileMemory.js";
import { identitiesForMessengerChannel, resolveContactProfile } from "../src/lib/contactProfiles.js";
import { contactProfileView } from "../src/lib/contactProfileView.js";
import { findDistrictIdByName } from "../src/lib/districtLookup.js";

/**
 * МУСОР В ДОСЬЕ И «ЧТО ИНТЕРЕСУЕТ» (25.12.2026). Строки таблицы — виды ответов из замера `facts.buyer.districtName`
 * (обезличены): что не место — null, районы — одним написанием, ориентиры и незнакомые места — словами клиента.
 */
const PLACES: Array<[string, string | null]> = [
  // встречный вопрос
  ["кучо", null], ["кучо чойгир аст", null], ["куҷою", null], ["куҷо бошадам", null], ["Кадом тараф", null], ["Дар куҷоҳо", null],
  ["и кчодай", null], ["гичода", null], ["Где находится?", null], ["Адрес?", null], ["kujo", null], ["Шумо дар куҷо?", null], ["кучай", null],
  // всё равно
  ["фарке надора", null], ["Фарқ надорад", null], ["В Душанбе не важно где", null], ["Всё равно", null], ["любой район", null], ["ҳар ҷо", null],
  // здесь же, вид жилья, пустое
  ["Дар хамуча", null], ["ҳамин ҷо", null], ["здесь", null], ["новостройка", null], ["новостройке", null], ["в новостройке", null], ["  ", null], ["?", null],
  // город, а не район
  ["шаҳр", null], ["Душанбе", null], ["шахри душанбе", null], ["Ш Душанбе", null], ["даруни душанбе", null], ["город", null], ["г. Душанбе", null],
  // районы: одно написание
  ["Сино", "Сино"], ["сино", "Сино"], ["ноҳияи Сино", "Сино"], ["Нохияи сино", "Сино"], ["н Сино", "Сино"], ["в районе Сино", "Сино"],
  ["Sino", "Сино"], ["Душанбе, Сино", "Сино"], ["Сино кучояш?", "Сино"],
  ["Исмоили Сомонӣ", "Исмоили Сомони"], ["И Сомони", "Исмоили Сомони"], ["И.Сомони", "Исмоили Сомони"], ["ноҳияи Сомонӣ", "Исмоили Сомони"],
  ["Шоҳмансур", "Шохмансур"], ["в Шохмансуре", "Шохмансур"], ["Фирдавсӣ", "Фирдавси"], ["дар Фирдавси", "Фирдавси"],
  ["ноҳияи Рӯдакӣ", "Рудаки (район)"],
  // ориентиры и незнакомое — как сказал клиент
  ["кӯчаи Айнӣ", "кӯчаи Айнӣ"], ["кучои Айни", "кучои Айни"], ["кӯчаи Сино", "кӯчаи Сино"], ["проспект Сино", "проспект Сино"],
  ["назди Корвон", "назди Корвон"], ["82 мкр", "82 мкр"], ["Зарафшон", "Зарафшон"], ["Дом печати", "Дом печати"], ["центр города", "центр города"],
  ["маркази шаҳр", "маркази шаҳр"], ["Военный городок", "Военный городок"], ["Шаҳринав", "Шаҳринав"], ["Чойхонаи Роҳат", "Чойхонаи Роҳат"],
  ["Хисор", "Хисор"], ["Вахдат", "Вахдат"], ["Сино ё Фирдавси", "Сино ё Фирдавси"], ["не Сино", "не Сино"], ["Сино нест", "Сино нест"], ["Сино даркор нест", "Сино даркор нест"], ["без Сино", "без Сино"], ["Сино нет", "Сино нет"], ["Нет, Сино", "Сино"],
  ["Сино 82", "Сино 82"], ["Фирдавси 45", "Фирдавси 45"], ["Исмоили Сомони 12", "Исмоили Сомони 12"], ["район Сино 82", "район Сино 82"],
  ["кучои Сино", "кучои Сино"], ["кучои Исмоили Сомони", "кучои Исмоили Сомони"], ["Адресный", "Адресный"], ["Чорбоғ", "Чорбоғ"], ["Ҳона-Сафед", "Ҳона-Сафед"],
   ["Сино, 82 мкр", "Сино, 82 мкр"],
  // проспекты в центре районом не считаем
  ["Рудаки", "Рудаки"], ["Сомони", "Сомони"], ["проспект Рудаки", "проспект Рудаки"],
];

describe("ответ клиента про место", () => {
  it.each(PLACES)("«%s» → %s", (said, expected) => {
    expect(clientPlaceAnswer(said)).toBe(expected);
    // Повторная чистка (запись, потом чтение) ничего не меняет.
    if (expected) expect(clientPlaceAnswer(expected)).toBe(expected);
  });

  it("не строка — не место; район ответом — только целиком", () => {
    expect(clientPlaceAnswer(5)).toBeNull();
    expect(clientPlaceAnswer(null)).toBeNull();
    expect(officialDistrictAnswer("назди Сино")).toBeNull();
    expect(officialDistrictAnswer("ноҳияи Сино")).toBe("Сино");
  });
});

const fact = (v: ContactFact["v"], src: ContactFact["src"] = "model"): ContactFact => ({ v, at: "2026-12-01T00:00:00.000Z", src });
const DOUBT = "(взнос?)";

describe("бюджет", () => {
  const phrase = (said: string, rent = false) => budgetPhraseFromWords(said, { rent })?.text ?? null;

  it("сумма меньше цены квартиры — не бюджет, но и не теряется; повторная чистка её не портит", () => {
    expect(phrase("20 тыс")).toBe(`20 тыс. ${DOUBT}`);
    expect(phrase("до 8 тыс.")).toBe(`8 тыс. ${DOUBT}`);
    expect(phrase("взнос 100 тыс")).toBe(`100 тыс. ${DOUBT}`);
    for (const said of ["20 тыс", "взнос 100 тыс", "до 650 тыс", "от 500 до 700 тыс", "от 500 тыс", "55 тыс $"]) expect(phrase(phrase(said)!), said).toBe(phrase(said));
  });

  it("порог в сомони: доллары пересчитаны, у аренды порога нет", () => {
    expect(phrase("20 тыс $")).toBe("до 20 тыс. $");
    expect(phrase("2000 $")).toBe(`2 тыс. $ ${DOUBT}`);
    expect(phrase("50 тыс")).toBe("до 50 тыс.");
    expect(phrase("3000", true)).toBe("до 3 тыс.");
  });

  it("цена за метр и «6001 тыс.» — не бюджет вовсе", () => {
    for (const said of ["6001 ҳазор", "до 6001 тыс.", "6 001 000", "8 тыс за метр", "650$/м²", "7000 за кв м", "барои як метр 6000"]) expect(phrase(said), said).toBeNull();
    expect(phrase("600 тыс за квартиру")).toBe("до 600 тыс.");
    expect(phrase("1200 тыс")).toBe("до 1200 тыс.");
    expect(phrase("6 млн")).toBe("до 6000 тыс.");
    expect(phrase("2 705 000")).toBe("до 2705 тыс.");
    expect(phrase("2 345 678")).toBe("до 2345 тыс.");
    for (const said of ["2 345 678", "2 705 000", "3,248 млн"]) expect(phrase(phrase(said) ?? ""), said).toBe(phrase(said));
  });

  it("взнос — только когда так названа сама сумма", () => {
    for (const said of ["500 тыс, есть первоначальный взнос", "500 тыс без предоплаты", "500 ҳазор, пешпардохт дорам", "500 ҳазор пешпардохт дорам"]) expect(phrase(said), said).toBe("до 500 тыс.");
    for (const said of ["100 ҳазор пешпардохт", "первоначальный взнос 100 тыс", "100 тыс первоначальный взнос", "взнос: 100 тыс"]) expect(phrase(said), said).toBe(`100 тыс. ${DOUBT}`);
  });

  it("факты досье: ноль исчезает, «от» больше «до» — только «до», мелкая сумма — «называл сумму»", () => {
    expect(readableBuyerFacts({ budgetMin: fact(0), budgetMax: fact(0), rooms: fact(2) })).toEqual({ rooms: fact(2) });
    expect(readableBuyerFacts({ budgetMin: fact(509300), budgetMax: fact(430000) })).toEqual({ budgetMax: fact(430000) });
    const later = { ...fact(500000), at: "2026-12-20T00:00:00.000Z" };
    expect(readableBuyerFacts({ budgetMin: later, budgetMax: fact(430000) })).toEqual({ budgetMin: later });
    expect(readableBuyerFacts({ budgetMin: fact(300000), budgetMax: fact(430000) })).toEqual({ budgetMin: fact(300000), budgetMax: fact(430000) });
    expect(readableBuyerFacts({ budgetMax: fact(20000) })).toEqual({ budgetUnrealistic: fact(`20 тыс. ${DOUBT}`) });
    expect(readableBuyerFacts({ budgetText: fact("до 20 тыс.") })).toEqual({ budgetUnrealistic: fact(`20 тыс. ${DOUBT}`) });
    expect(readableBuyerFacts({ budgetText: fact("до 6001 тыс.") })).toEqual({});
    expect(readableBuyerFacts({ intent: fact("rent"), budgetMax: fact(3000) })).toEqual({ intent: fact("rent"), budgetMax: fact(3000) });
  });

  it("записанное сотрудником не трогаем", () => {
    const buyer = { districtName: fact("город", "agent"), budgetMax: fact(20000, "agent") };
    expect(readableBuyerFacts(buyer)).toEqual(buyer);
  });

  it("запись: ноль и не место не ложатся, район — одним написанием", () => {
    const v = buyerValuesToStore({ districtName: "кучо", budgetMin: 509300, budgetMax: 430000, rooms: 2 });
    expect(v).toEqual({ districtName: null, budgetMin: undefined, budgetMax: 430000, rooms: 2 });
    expect(buyerValuesToStore({ districtName: "н Сино", budgetMin: 0 })).toMatchObject({ districtName: "Сино", budgetMin: undefined });
    expect(buyerValuesToStore({ rooms: 2 })).toEqual({ rooms: 2 });
  });

  it("черновик заявки: ноль от модели не стирает сумму, старое «от» выше нового «до» уходит", () => {
    const merge = (draft: Partial<LeadDraft>, lead: Record<string, unknown>) =>
      mergeDraft({ stage: "chatting", ...draft } as LeadDraft, { intent: "buy", lead } as unknown as QualifyResult, "");
    expect(merge({ budgetMax: 430000 }, { budgetMin: 0, budgetMax: 0 })).toMatchObject({ budgetMin: undefined, budgetMax: 430000 });
    expect(merge({ budgetMin: 509300 }, { budgetMax: 430000 })).toMatchObject({ budgetMin: undefined, budgetMax: 430000 });
    expect(merge({ budgetMax: 430000 }, { budgetMin: 500000 })).toMatchObject({ budgetMin: 500000, budgetMax: undefined });
    expect(merge({ budgetMax: 430000 }, { budgetMin: 500000, budgetMax: 430000 })).toMatchObject({ budgetMin: 500000, budgetMax: undefined });
    expect(merge({ budgetMax: 430000 }, { budgetMin: 300000 })).toMatchObject({ budgetMin: 300000, budgetMax: 430000 });
    expect(merge({}, { budgetMin: 0, budgetMax: 0 })).toMatchObject({ budgetMin: undefined, budgetMax: undefined });
  });
});

const op = (role: string, details: Record<string, string>, extra: Record<string, unknown> = {}) => ({ version: 2, role, details, ...extra });

describe("подпись чата и «Что интересует»", () => {
  it("мусор в памяти, черновике и досье не подписывает чат", () => {
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", district: "кучо чойгир аст" }) })?.title).toBe("Ищет 2к");
    expect(buildChatInterest({ operator: op("buyer", { rooms: "2", district: "ноҳияи Сино", budget: "20 тыс" }) }))
      .toMatchObject({ title: "Ищет 2к · Сино", budget: `20 тыс. ${DOUBT}` });
    expect(buildChatInterest({ operator: op("seller", {}, { place: "Душанбе" }) })?.title).toBe("Продавец");
    const facts = parseContactFacts({ version: 1, buyer: { districtName: fact("фарке надора"), rooms: fact(3), budgetMin: fact(509300), budgetMax: fact(430000) } });
    expect(buildChatInterest({ category: "BUYER", facts })).toMatchObject({ title: "Ищет 3к", budget: "до 430 тыс." });
    const small = parseContactFacts({ version: 1, buyer: { rooms: fact(3), budgetMax: fact(20000) } });
    expect(buildChatInterest({ category: "BUYER", facts: small })?.budget).toBe(`20 тыс. ${DOUBT}`);
    expect(buildChatInterest({ draft: { intent: "buy", rooms: 1, districtName: "новостройка", budgetMin: 0 } })).toMatchObject({ title: "Ищет 1к", budget: null });
  });

  it("аренда: небольшая сумма остаётся обычной", () => {
    expect(readOperatorMemory(op("rent", { budget: "3000" }))?.budget).toBe("до 3 тыс.");
  });
});

describe("досье в базе", () => {
  const SUBSCRIBER = "dossier-junk-25-12";
  const cleanup = async () => {
    const ids = (await prisma.contactIdentity.findMany({ where: { value: SUBSCRIBER }, select: { profileId: true } })).map(r => r.profileId);
    await prisma.contactIdentity.deleteMany({ where: { profileId: { in: ids } } });
    await prisma.contactProfile.deleteMany({ where: { id: { in: ids } } });
  };
  afterAll(cleanup);

  it("старый мусор не виден ни на экране, ни в промпте, база не переписывается; новый «кучо» верный район не затирает", async () => {
    await cleanup();
    const { profileId } = (await resolveContactProfile({ identities: identitiesForMessengerChannel("INSTAGRAM", SUBSCRIBER) }))!;
    const stored = { version: 1, buyer: { districtName: fact("кучо"), budgetMin: fact(0), budgetMax: fact(0), budgetText: fact("до 20 тыс."), rooms: fact(2) }, seller: {}, job: {}, misc: {} };
    await prisma.contactProfile.update({ where: { id: profileId }, data: { facts: stored as object, category: "BUYER" } });
    const read = async () => parseContactFacts((await prisma.contactProfile.findUniqueOrThrow({ where: { id: profileId }, select: { facts: true } })).facts).buyer;

    const view = await contactProfileView(profileId, { canSeeOrigin: true, canSeePhone: true, canMerge: false });
    expect(view!.facts.buyer.map(f => [f.label, f.value]).sort()).toEqual([["комнат", "2"], ["называл сумму", `20 тыс. ${DOUBT}`]].sort());
    const prompt = await contactProfileForPrompt(profileId, { stage: "chatting" });
    expect(prompt!.buyer.sort()).toEqual(["комнат 2", `называл сумму 20 тыс. ${DOUBT}`].sort());
    // В этом разговоре бюджет уже назван — прошлая сомнительная сумма не печатается.
    expect((await contactProfileForPrompt(profileId, { stage: "chatting", budgetMax: 600000 }))!.buyer).toEqual(["комнат 2"]);
    expect((await read()).districtName?.v).toBe("кучо");

    await rememberChatMemory({ profileId, conversationId: "c1", operator: op("buyer", { district: "Нохияи сино", budget: "650 тыс" }) });
    expect(await read()).toMatchObject({ districtName: { v: "Сино" }, budgetText: { v: "до 650 тыс." } });
    await rememberChatMemory({ profileId, conversationId: "c1", operator: op("buyer", { district: "кучо чойгир аст" }), draft: { budgetMax: 0 } });
    expect((await read()).districtName?.v).toBe("Сино");
  });

  it("район карточки: «ноҳияи Сино» находит «Сино», встречный вопрос и проспект — ничего", async () => {
    const sino = await prisma.district.upsert({ where: { name: "Сино" }, update: {}, create: { name: "Сино" } });
    expect(await findDistrictIdByName("ноҳияи Сино")).toBe(sino.id);
    expect(await findDistrictIdByName("н Сино")).toBe(sino.id);
    expect(await findDistrictIdByName("Сино 82")).toBeUndefined();
    expect(await findDistrictIdByName("Сино нест")).toBeUndefined();
    expect(await findDistrictIdByName("кучо")).toBeUndefined();
    expect(await findDistrictIdByName("проспект Сино")).toBeUndefined();
  });
});

describe("сторож", () => {
  it("факты «ищет» читаются только через lib/buyerFacts.ts", () => {
    const root = join(import.meta.dirname, "../src");
    const readers = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".ts") && !file.includes("generated"))
      .filter(file => /\bfacts\??\.buyer\b|[Ff]acts\.buyer\b/.test(readFileSync(join(root, file), "utf8")));
    expect(readers.length).toBeGreaterThan(2);
    for (const file of readers) expect(/readableBuyerFacts|junkBuyerKeys/.test(readFileSync(join(root, file), "utf8")), file).toBe(true);
  });
});
