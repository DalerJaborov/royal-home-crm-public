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
