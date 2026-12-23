import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyShortCode, parsePropertyShortCode } from "@royal-home/shared";

/**
 * НОМЕР КЛИЕНТА ≠ НОМЕР ОБЪЕКТА (охота за ошибками 22.12.2026). `parseShortCode` срезал любой префикс,
 * и «ПР-000123» в поиске объекта находил объект №123: у 35 клиентов номер не больше наибольшего
 * номера объекта, и смена цены «по ПР-…» могла уйти на чужой объект. Теперь в одной двери поиска
 * объекта (lib/propertyRefLookup.ts) ПК/ПО — не объект, ПР — объекты этого продавца, если продавец
 * виден спросившему; поиск объектов в CRM по «ОБ-…» и голому номеру работает как раньше.
 */
const { prisma } = await import("../src/db.js");
const { app } = await import("../src/app.js");
const { findPropertiesByRef, resolvePropertyRef } = await import("../src/lib/propertyRefLookup.js");

const runId = String(Date.now()).slice(-7);
const PASSWORD = "testpass123";
const agentIds: string[] = [];
const clientIds: string[] = [];
const propertyIds: string[] = [];
let districtId = "";
let owner = { id: "", phone: "" };
let stranger = { id: "", phone: "" };
let sellerShortId = 0;
let sellerProperty = "";
let sameNumberProperty = "";

const phone = () => `+992${Math.floor(Math.random() * 900_000_000) + 100_000_000}`;

async function mkAgent(name: string) {
  const p = phone();
  const a = await prisma.agent.create({ data: { fullName: `${name} ${runId}`, phone: p, role: "AGENT", passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  agentIds.push(a.id);
  return { id: a.id, phone: p };
}

async function mkProperty(title: string, extra: Record<string, unknown> = {}) {
  const p = await prisma.property.create({
    data: {
      title, type: "APARTMENT", areaSqm: 60, price: 50000, currency: "TJS", districtId, address: `Тестовая ${title}`,
      condition: "GOOD", status: "AVAILABLE", assignedAgentId: owner.id, ...extra,
    } as never,
  });
  propertyIds.push(p.id);
  return p;
}

beforeAll(async () => {
  districtId = (await prisma.district.create({ data: { name: `Район-номер-клиента-${runId}` } })).id;
  owner = await mkAgent("Номер-клиента владелец");
  stranger = await mkAgent("Номер-клиента чужой");
  const seller = await prisma.client.create({
    data: { fullName: `Продавец номера ${runId}`, phone: phone(), source: "PHONE_CALL", kind: "SELLER", assignedAgentId: owner.id, acceptedAt: new Date() },
  });
  clientIds.push(seller.id);
  sellerShortId = seller.shortId;
  sellerProperty = (await mkProperty(`Объект продавца ${runId}`, { sellerClientId: seller.id })).id;
  // Объект с ТЕМ ЖЕ числом, что у продавца, — его нельзя найти по «ПР-…» (живой класс ошибки).
  const existing = await prisma.property.findUnique({ where: { shortId: sellerShortId }, select: { id: true } });
  sameNumberProperty = existing?.id ?? (await mkProperty(`Чужой объект ${runId}`, { shortId: sellerShortId })).id;
});

afterAll(async () => {
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.client.deleteMany({ where: { id: { in: clientIds } } });
  await prisma.session.deleteMany({ where: { agentId: { in: agentIds } } }).catch(() => undefined);
  await prisma.agent.deleteMany({ where: { id: { in: agentIds } } }).catch(() => undefined);
  await prisma.district.deleteMany({ where: { id: districtId } });
});

describe("чей номер: объекта, продавца или клиента", () => {
  it("разбор префикса", () => {
    expect(classifyShortCode("ПР-000123")).toEqual({ kind: "seller", shortId: 123 });
    expect(classifyShortCode("PR 123")).toEqual({ kind: "seller", shortId: 123 });
    for (const code of ["ПК-000123", "pk123", "ПО-123", "КЛ-123"]) expect(classifyShortCode(code)?.kind, code).toBe("client");
    for (const code of ["ОБ-000123", "OB-123", "№123", "#123", "123"]) expect(parsePropertyShortCode(code), code).toBe(123);
    for (const code of ["ПР-000123", "ПК-000123", "ПО-123", "Рудаки 123"]) expect(parsePropertyShortCode(code), code).toBeNull();
  });

  it("ПК/ПО и чужой ПР не находят объект с тем же числом", async () => {
    const pk = await findPropertiesByRef(`ПК-${String(sellerShortId).padStart(6, "0")}`, { viewer: { id: owner.id, canViewAllClients: false } });
    expect(pk).toMatchObject({ kind: "clientCode", properties: [] });
    expect(pk.note).toContain("номер клиента");
    const foreign = await findPropertiesByRef(`ПР-${sellerShortId}`, { viewer: { id: stranger.id, canViewAllClients: false } });
    expect(foreign).toMatchObject({ kind: "clientCode", properties: [] });
    expect(foreign.note).toContain("номер продавца");
    const noViewer = await findPropertiesByRef(`PR-${sellerShortId}`);
    expect(noViewer.properties).toEqual([]);
  });

  it("свой ПР — объекты этого продавца; запись: один — сразу, несколько — список, ни одного — честно", async () => {
    const viewer = { id: owner.id, canViewAllClients: false };
    const own = await findPropertiesByRef(`ПР-${sellerShortId}`, { viewer });
    expect(own.kind).toBe("seller");
    expect(own.properties.map((p) => p.id)).toEqual([sellerProperty]);
    expect(await resolvePropertyRef(`ПР-${sellerShortId}`, viewer)).toMatchObject({ ok: true, id: sellerProperty });
    // Без того, кто ищет (инструмент не передал), — не угадываем: «номер продавца, назовите ОБ-».
    expect(await resolvePropertyRef(`ПР-${sellerShortId}`)).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    expect(await resolvePropertyRef(`ПК-${sellerShortId}`, viewer)).toMatchObject({ ok: false, reason: "NOT_FOUND" });

    const second = await mkProperty(`Второй объект продавца ${runId}`, { sellerClientId: clientIds[0] });
    const both = await resolvePropertyRef(`ПР-${sellerShortId}`, viewer);
    expect(both).toMatchObject({ ok: false, reason: "AMBIGUOUS" });
    expect(both.ok ? [] : both.candidates.map((c) => c.id).sort()).toEqual([sellerProperty, second.id].sort());
    await prisma.property.update({ where: { id: second.id }, data: { deletedAt: new Date() } });
  });

  it("кандидаты по продавцу и по словам: номер собственника в названии и адресе закрыт (ревью 22.12)", async () => {
    const { resolveRefOrThrow } = await import("../src/ai/assistant/tools/propertyToolSupport.js");
    const ownerPhone = "+992935001234";
    const word = `кандидатслово${runId}`;
    const seller = await prisma.client.create({
      data: { fullName: `Продавец двух ${runId}`, phone: phone(), source: "PHONE_CALL", kind: "SELLER", assignedAgentId: owner.id, acceptedAt: new Date() },
    });
    clientIds.push(seller.id);
    for (const n of [1, 2]) await mkProperty(`${word} ${n} звонить ${ownerPhone}`, { sellerClientId: seller.id, address: `Тестовая ${n}, собственник ${ownerPhone}` });
    const actor = { agentId: owner.id, can: () => false };
    for (const ref of [`ПР-${seller.shortId}`, word]) {
      const err = await resolveRefOrThrow(ref, actor).then(() => null, (e: unknown) => e as { code: string; extra: { candidates: Array<{ title: string | null; address: string | null }> } });
      expect(err?.code, ref).toBe("REF_AMBIGUOUS");
      expect(err!.extra.candidates).toHaveLength(2);
      expect(JSON.stringify(err!.extra.candidates), ref).not.toMatch(/935001234|935\s?00/);
    }
  });

  it("число в начале ссылки — номер, а не слова: «259-а», «264-ро», «ОБ-000259.», «ОБ-000259 Зарафшон», «объект 259»", async () => {
    const { looseObjectNumber } = await import("../src/lib/propertyRefLookup.js");
    for (const t of ["259-а", "264-ро", "ОБ-000259.", "ОБ-000259 Зарафшон", "объект 259", "объекти 259", "259."]) expect(looseObjectNumber(t) ?? parsePropertyShortCode(t), t).toBe(Number(/\d+/.exec(t)![0]));
    for (const t of ["Айни 259", "2-комнатная Рудаки", "3 хона Сино", "259 Айни", "ПК-259", "объект 2-комнатный Сино", "объект 2 комнаты Сино", "объекти 3-хонагӣ", "объект 3 этаж", "объект 12/3 Айни", "объект 102 мкр"]) expect(looseObjectNumber(t), t).toBeNull();
    // Объект с номером N находится по «N-а», а не чужой объект с адресом «Айни N».
    const target = await prisma.property.findUniqueOrThrow({ where: { id: sellerProperty }, select: { shortId: true } });
    const trap = await mkProperty(`Ловушка адреса ${runId}`, { address: `Айни ${target.shortId}` });
    expect(trap.id).not.toBe(sellerProperty);
    for (const ref of [`${target.shortId}-а`, `ОБ-${String(target.shortId).padStart(6, "0")}.`, `объект ${target.shortId}`]) {
      expect(await resolvePropertyRef(ref), ref).toMatchObject({ ok: true, id: sellerProperty });
    }
    // Адрес «Айни N» по-прежнему ищется словами.
    expect((await findPropertiesByRef(`Айни ${target.shortId}`)).properties.map((x) => x.id)).toContain(trap.id);
  });

  it("голое «1299» вместо «ПР-001299»: объекта нет, продавец виден — подсказка с его объектами, без выбора; чужому продавцу — «не найден»", async () => {
    const shortId = 8_000_000 + Math.floor(Math.random() * 900_000);
    const seller = await prisma.client.create({
      data: { shortId, fullName: `Продавец подсказки ${runId}`, phone: phone(), source: "PHONE_CALL", kind: "SELLER", assignedAgentId: owner.id, acceptedAt: new Date() },
    } as never);
    clientIds.push(seller.id);
    const mine = await mkProperty(`Подсказка объект ${runId}`, { sellerClientId: seller.id });
    const viewer = { id: owner.id, canViewAllClients: false };
    const res = await resolvePropertyRef(String(shortId), viewer);
    expect(res).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    expect(res.ok ? "" : res.message).toContain(`ПР-${String(shortId).padStart(6, "0")}`);
    expect(res.ok ? [] : res.candidates.map((c) => c.id)).toEqual([mine.id]);
    const read = await findPropertiesByRef(String(shortId), { viewer });
    expect(read.properties).toEqual([]);
    expect(read.note).toContain("Это он?");
    // Чужой продавец и спрашивающий без прав: обычное «не найден», существование продавца не раскрыто.
    const foreign = await resolvePropertyRef(String(shortId), { id: stranger.id, canViewAllClients: false });
    expect(foreign).toMatchObject({ ok: false, reason: "NOT_FOUND", candidates: [] });
    expect(foreign.ok ? "" : foreign.message).not.toContain("ПР-");
    expect((await resolvePropertyRef(String(shortId))).ok).toBe(false);
  });

  it("запись: человек сказал «ПР-N», модель передала «N» — вызов не исполняется; «ОБ-N» и «объект N» проходят", async () => {
    const { clientNumberUsedAsObject, numbersNamedByPerson } = await import("../src/ai/assistant/clientCodeGuard.js");
    const named = numbersNamedByPerson("Поменяй цену ПР-001299 на 80000");
    expect(clientNumberUsedAsObject({ ref: "1299", newPrice: 80000 }, named)).toBe(true);
    expect(clientNumberUsedAsObject({ ref: "ОБ-001299" }, named)).toBe(false);
    expect(clientNumberUsedAsObject({ ref: "1300" }, named)).toBe(false);
    for (const t of ["цена ОБ-001299 и ПР-001299", "объект 1299, продавец ПР-1299", "№1299 ПК-1299"]) {
      expect(clientNumberUsedAsObject({ ref: "1299" }, numbersNamedByPerson(t)), t).toBe(false);
    }
    expect(clientNumberUsedAsObject({ ref: "1299" }, numbersNamedByPerson("по 1299 сомони"))).toBe(false);
    // Номер клиента в аргументе клиента — верный вызов: заметка, передача, показ клиенту не блокируются.
    for (const [t, args] of [
      ["Добавь заметку клиенту ПК-346: думает", { clientId: "346", note: "думает" }],
      ["Передай ПК-000346 Маруфу", { clientId: "346", agentName: "Маруф" }],
      ["Запиши показ ПК-346 на ОБ-259 завтра", { clientId: "346", propertyId: "259" }],
    ] as const) expect(clientNumberUsedAsObject(args, numbersNamedByPerson(t)), t).toBe(false);
    expect(clientNumberUsedAsObject({ clientId: "346", propertyId: "346" }, numbersNamedByPerson("показ ПК-346"))).toBe(true);
    // Настоящий вызов через общую дверь запускающего инструменты.
    const { runAuditedTool } = await import("../src/ai/assistant.js");
    const out = await runAuditedTool(
      { name: "change_property_price", args: { ref: "1299", newPrice: 80000 } } as never,
      { id: owner.id, role: "AGENT", surface: "telegram-private" } as never,
      { confirmUi: true, writeBudget: { left: 5 }, channel: "telegram", namedNumbers: named } as never,
    );
    expect(out).toMatchObject({ code: "CLIENT_NUMBER_NOT_OBJECT" });
  });

  it("ОБ- и голый номер находят объект как раньше (поиск помощницы и списка CRM)", async () => {
    expect((await findPropertiesByRef(`ОБ-${sellerShortId}`)).properties[0]?.id).toBe(sameNumberProperty);
    expect((await findPropertiesByRef(String(sellerShortId))).properties[0]?.id).toBe(sameNumberProperty);

    const login = await request(app).post("/api/v1/auth/login").send({ phone: owner.phone, password: PASSWORD });
    const token = login.body.accessToken as string;
    const search = async (q: string) => (await request(app).get(`/api/v1/properties?q=${encodeURIComponent(q)}`).set("Authorization", `Bearer ${token}`)).body;
    const ids = (body: { items?: { id: string }[] }) => (body.items ?? []).map((p) => p.id);
    expect(ids(await search(`ОБ-${String(sellerShortId).padStart(6, "0")}`))).toContain(sameNumberProperty);
    expect(ids(await search(`ПР-${String(sellerShortId).padStart(6, "0")}`))).not.toContain(sameNumberProperty);
  });

  it("сторож веба: ни один экран не ищет объект через parseShortCode (он срезает ПК/ПР), только parsePropertyShortCode", () => {
    const web = path.resolve(__dirname, "../../web/src");
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (e.name === "node_modules" ? [] : walk(path.join(dir, e.name))) : /\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name) ? [path.join(dir, e.name)] : []);
    const files = walk(web);
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/\bparseShortCode\(/);
    // Строка из окна «Привязать объекты» считает номером только №/#/об/ob — ПК и ПР в неё не попадают.
    expect(readFileSync(path.join(web, "lib/adPropertySearch.ts"), "utf8")).toMatch(/\(\?:№\|#\|n\|об\|ob\)\?/);
    // Код из переписки (operatorShowingDetector): число или «ОБ-…», не «все цифры строки».
    const detector = readFileSync(path.resolve(__dirname, "../src/lib/operatorShowingDetector.ts"), "utf8");
    expect(detector).not.toMatch(/replace\(\/\[\^\\d\]\/g/);
  });

  it("сторож: двери поиска объекта не берут номер через parseShortCode (он срезает ПК/ПР)", () => {
    const src = path.resolve(__dirname, "../src");
    for (const file of ["lib/propertyRefLookup.ts", "routes/properties/list.ts", "telegram/assistantPropertyPages.ts", "ai/assistant/tools/shabnamBrainTools.ts"]) {
      expect(readFileSync(path.join(src, file), "utf8"), file).not.toMatch(/\bparseShortCode\(/);
    }
    const core = readFileSync(path.join(src, "ai/assistant.ts"), "utf8");
    const searchProperties = core.slice(core.indexOf('if (name === "search_properties")'), core.indexOf('if (name === "search_properties")') + 4000);
    expect(searchProperties).not.toMatch(/\bparseShortCode\(/);
  });
});
