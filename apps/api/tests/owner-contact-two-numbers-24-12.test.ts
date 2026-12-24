import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { isPlausibleOwnerContact, ownerContactFormError, ownerContactPhones } from "@royal-home/shared";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";
import { signAccessToken } from "../src/auth/jwt.js";
import { normalizeTjPhone } from "../src/lib/market/parseListingText.js";

/**
 * ДВА НОМЕРА В ПОЛЕ СОБСТВЕННИКА (24.12.2026, ревью #647). Форма пропускает «93…, 98…», а сервер
 * склеивал все цифры поля в один «номер» из 18 цифр и заводил с ним карточку продавца. Теперь одна
 * дверь — ownerContactPhones: номера по одному, первый основной, второй запасной. Номера вымышленные.
 */

describe("ownerContactPhones — номера из поля собственника по одному", () => {
  it("один номер в любой записи — один полный номер", () => {
    expect(ownerContactPhones("+992 00 000 1001")).toEqual(["+992000001001"]);
    expect(ownerContactPhones("00 000 1001")).toEqual(["+992000001001"]);
    expect(ownerContactPhones("00992 00 000 1001")).toEqual(["+992000001001"]);
  });

  it("два номера через запятую, «или» или пробел — два номера, первый первым", () => {
    expect(ownerContactPhones("+992 00 000 1001, +992 00 000 2002")).toEqual(["+992000001001", "+992000002002"]);
    expect(ownerContactPhones("+992 00 000 1001 или 00992 00 000 2002")).toEqual(["+992000001001", "+992000002002"]);
    // Местная запись без кода: «10…» — вымышленный код, у «00…» ноль спереди читается как выход на межгород.
    expect(ownerContactPhones("10 000 10 01 10 000 20 02")).toEqual(["+992100001001", "+992100002002"]);
    expect(ownerContactPhones("10 000 1001; 10 000 2002")).toEqual(["+992100001001", "+992100002002"]);
  });

  it("повтор одного номера — один номер; кривой кусок — пусто (как и проверка формы)", () => {
    expect(ownerContactPhones("10 000 1001, +992100001001")).toEqual(["+992100001001"]);
    expect(ownerContactPhones("10 000 1001, 10 000 200")).toEqual([]);
    expect(isPlausibleOwnerContact("10 000 1001, 10 000 200")).toBe(false);
    expect(ownerContactPhones("")).toEqual([]);
    expect(ownerContactPhones(null)).toEqual([]);
  });

  it("никогда не склеивает два номера в один", () => {
    for (const v of ["10 000 1001, 10 000 2002", "10 000 10 01 10 000 20 02", "10 000 1001 / 10 000 2002"]) {
      for (const p of ownerContactPhones(v)) expect(p.replace(/\D/g, "")).toHaveLength(12);
    }
  });

  it("добавочный номер не приклеивается к телефону (ревью #650, п.2)", () => {
    expect(ownerContactPhones("10 000 1001 доб. 12")).toEqual(["+992100001001"]);
    expect(ownerContactPhones("10 000 1001 (вн. 305)")).toEqual(["+992100001001"]);
    expect(ownerContactPhones("+992 10 000 1001 ext 7, 10 000 2002")).toEqual(["+992100001001", "+992100002002"]);
  });

  it("имя без цифр — не номер (ревью #650, п.3)", () => {
    expect(ownerContactPhones("Собственник")).toEqual([]);
    expect(isPlausibleOwnerContact("Собственник")).toBe(false);
  });

  it("два номера с «+» через пробел и три номера; больше трёх — подсказка про запятую (ревью #650, п.4)", () => {
    expect(ownerContactPhones("+992 10 000 1001 +992 10 000 2002")).toEqual(["+992100001001", "+992100002002"]);
    expect(ownerContactPhones("10 000 1001, 10 000 2002, 10 000 3003")).toEqual(["+992100001001", "+992100002002", "+992100003003"]);
    expect(ownerContactPhones("10 000 10 01 10 000 20 02 10 000 30 03")).toEqual(["+992100001001", "+992100002002", "+992100003003"]);
    const four = "+992100001001 +992100002002 +992100003003 +992100004004";
    expect(ownerContactPhones(four)).toEqual([]);
    expect(ownerContactFormError(four)).toMatch(/через запятую/);
  });

  it("объявление: из двух номеров — первый, той же дверью", () => {
    expect(normalizeTjPhone("10 000 1001, 10 000 2002")).toBe("+992100001001");
    expect(normalizeTjPhone("Звонить: 10 000 1001")).toBe("+992100001001");
  });
});

describe("объект с двумя номерами собственника", () => {
  const runId = `${Date.now()}`.slice(-6);
  const first = `+99210${runId}1`;
  const second = `+99210${runId}2`;
  const third = `+99210${runId}3`;
  let districtId = "";
  let agentId = "";
  let token = "";
  let directorId = "";
  let directorToken = "";
  const propertyIds: string[] = [];
  const clientIds: string[] = [];

  const body = (extra: Record<string, unknown>) => ({
    type: "APARTMENT", areaSqm: 40, rooms: 1, floor: 2, totalFloors: 5, windowCount: 2, price: 200000, currency: "TJS",
    districtId, address: `Два номера ${runId}`, condition: "GOOD", ...extra,
  });

  beforeAll(async () => {
    districtId = (await prisma.district.create({ data: { name: `Два номера ${runId}` } })).id;
    agentId = (await prisma.agent.create({ data: { fullName: `Агент два номера ${runId}`, phone: `+99209${runId}9`, role: "AGENT", passwordHash: "x" } })).id;
    token = signAccessToken({ sub: agentId, role: "AGENT" });
    // Контакт собственника правит руководитель: агенту он открыт по правилам объекта, здесь проверяется не это.
    directorId = (await prisma.agent.create({ data: { fullName: `Директор два номера ${runId}`, phone: `+99209${runId}8`, role: "DIRECTOR", passwordHash: "x" } })).id;
    directorToken = signAccessToken({ sub: directorId, role: "DIRECTOR" });
  });

  afterAll(async () => {
    await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
    const sellers = await prisma.client.findMany({ where: { OR: [{ id: { in: clientIds } }, { phone: { startsWith: `+99210${runId}` } }] }, select: { id: true } });
    await prisma.client.deleteMany({ where: { id: { in: sellers.map((s) => s.id) } } });
    await prisma.district.deleteMany({ where: { id: districtId } });
    await prisma.agent.deleteMany({ where: { id: { in: [agentId, directorId] } } });
  });

  it("создание: продавец с первым номером, второй — запасной; номера из 18 цифр нет", async () => {
    const res = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`)
      .send(body({ ownerContact: `${first.slice(4)}, ${second.slice(4)}` }));
    expect(res.status).toBe(201);
    propertyIds.push(res.body.id);
    const property = await prisma.property.findUniqueOrThrow({ where: { id: res.body.id }, select: { sellerClientId: true } });
    expect(property.sellerClientId).toBeTruthy();
    const seller = await prisma.client.findUniqueOrThrow({ where: { id: property.sellerClientId! } });
    clientIds.push(seller.id);
    expect(seller.phone).toBe(first);
    expect(seller.extraPhones).toEqual([second]);
    expect(seller.phone?.replace(/\D/g, "")).toHaveLength(12);
  });

  it("первый номер новый, второй — у существующего продавца: объект к нему, без дубля (ревью #650, п.1)", async () => {
    const fresh = `+99210${runId}4`;
    const res = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`)
      .send(body({ ownerContact: `${fresh}, ${first}`, address: `Два номера ${runId}, третий` }));
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
    propertyIds.push(res.body.id);
    const property = await prisma.property.findUniqueOrThrow({ where: { id: res.body.id }, select: { sellerClientId: true } });
    const seller = await prisma.client.findUniqueOrThrow({ where: { id: property.sellerClientId! }, select: { phone: true } });
    expect(seller.phone).toBe(first);
    expect(await prisma.client.count({ where: { phone: fresh } })).toBe(0);
  });

  it("два номера у двух разных карточек — карточка первого, ничего не сливается", async () => {
    const otherCard = await prisma.client.create({ data: { fullName: `Другой продавец ${runId}`, phone: `+99210${runId}5`, source: "WALK_IN",
      kind: "SELLER", assignedAgentId: agentId, acceptedAt: new Date() } });
    clientIds.push(otherCard.id);
    const res = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`)
      .send(body({ ownerContact: `${otherCard.phone}, ${first}`, address: `Два номера ${runId}, четвёртый` }));
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
    propertyIds.push(res.body.id);
    const property = await prisma.property.findUniqueOrThrow({ where: { id: res.body.id }, select: { sellerClientId: true } });
    expect(property.sellerClientId).toBe(otherCard.id);
    const firstCard = await prisma.client.findFirstOrThrow({ where: { phone: first, deletedAt: null }, select: { deletedAt: true, extraPhones: true } });
    expect(firstCard.deletedAt).toBeNull();
    expect((await prisma.client.findUniqueOrThrow({ where: { id: otherCard.id }, select: { extraPhones: true } })).extraPhones).toEqual([]);
  });

  it("смена номера: «новый, старый» — продавец следует за первым номером, без склейки", async () => {
    const created = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`)
      .send(body({ ownerContact: third, address: `Два номера ${runId}, второй` }));
    expect(created.status).toBe(201);
    propertyIds.push(created.body.id);
    const before = await prisma.property.findUniqueOrThrow({ where: { id: created.body.id }, select: { sellerClientId: true } });
    clientIds.push(before.sellerClientId!);
    // Первый объект уже завёл продавца с номером `first` — новый контакт «first, third» переносит объект к нему.
    const res = await request(app).patch(`/api/v1/properties/${created.body.id}`).set("Authorization", `Bearer ${directorToken}`)
      .send({ ownerContact: `${first}, ${third}` });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const after = await prisma.property.findUniqueOrThrow({ where: { id: created.body.id }, select: { sellerClientId: true } });
    const owner = await prisma.client.findUniqueOrThrow({ where: { id: after.sellerClientId! }, select: { phone: true } });
    expect(owner.phone).toBe(first);
    const cards = await prisma.client.findMany({ where: { phone: { startsWith: `+99210${runId}` } }, select: { phone: true } });
    for (const c of cards) expect(c.phone?.replace(/\D/g, "")).toHaveLength(12);
  });
});

/**
 * ПОРЯДОК ПРОВЕРОК В PATCH (24.12.2026, ревью #647). Сохранённый номер сравнивается с присланным только
 * после проверки доступа: иначе чужой агент по разнице «400 / 403» узнавал бы, совпал ли его номер.
 */
describe("чужая карточка: сначала доступ, потом номер", () => {
  const runId = `${Date.now()}`.slice(-6);
  let ownerId = "";
  let strangerId = "";
  let strangerToken = "";
  let clientId = "";

  beforeAll(async () => {
    ownerId = (await prisma.agent.create({ data: { fullName: `Свой агент ${runId}`, phone: `+99208${runId}1`, role: "AGENT", passwordHash: "x" } })).id;
    strangerId = (await prisma.agent.create({ data: { fullName: `Чужой агент ${runId}`, phone: `+99208${runId}2`, role: "AGENT", passwordHash: "x" } })).id;
    strangerToken = signAccessToken({ sub: strangerId, role: "AGENT" });
    // Номер не той длины — записан до правила (8 цифр после 992).
    clientId = (await prisma.client.create({ data: { fullName: `Чужая карточка ${runId}`, phone: `+99210${runId}`, source: "PHONE_CALL",
      assignedAgentId: ownerId, acceptedAt: new Date() } })).id;
  });

  afterAll(async () => {
    await prisma.client.deleteMany({ where: { id: clientId } });
    await prisma.agent.deleteMany({ where: { id: { in: [ownerId, strangerId] } } });
  });

  it("объект: чужой агент получает 403 и с сохранённым контактом собственника, и с другим (ревью #650, п.5)", async () => {
    const ownerToken = signAccessToken({ sub: ownerId, role: "AGENT" });
    const district = await prisma.district.create({ data: { name: `Доступ объекта ${runId}` } });
    const created = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${ownerToken}`).send({
      type: "APARTMENT", areaSqm: 40, rooms: 1, floor: 2, totalFloors: 5, windowCount: 2, price: 200000, currency: "TJS",
      districtId: district.id, address: `Доступ объекта ${runId}`, condition: "GOOD", clientId,
    });
    expect(created.status, JSON.stringify(created.body).slice(0, 300)).toBe(201);
    // Контакт записан до правила длины (8 цифр после 992).
    await prisma.property.update({ where: { id: created.body.id }, data: { ownerContact: `+99210${runId}` } });
    try {
      const same = await request(app).patch(`/api/v1/properties/${created.body.id}`).set("Authorization", `Bearer ${strangerToken}`).send({ ownerContact: `+99210${runId}` });
      const other = await request(app).patch(`/api/v1/properties/${created.body.id}`).set("Authorization", `Bearer ${strangerToken}`).send({ ownerContact: `+99211${runId}` });
      expect(same.status).toBe(403);
      expect(other.status).toBe(403);
    } finally {
      await prisma.property.deleteMany({ where: { id: created.body.id } });
      await prisma.district.deleteMany({ where: { id: district.id } });
    }
  });

  it("чужой агент получает 403 и с сохранённым номером, и с другим неверным — ответ не выдаёт совпадение", async () => {
    const same = await request(app).patch(`/api/v1/clients/${clientId}`).set("Authorization", `Bearer ${strangerToken}`).send({ phone: `+99210${runId}` });
    const other = await request(app).patch(`/api/v1/clients/${clientId}`).set("Authorization", `Bearer ${strangerToken}`).send({ phone: `+99211${runId}` });
    expect(same.status).toBe(403);
    expect(other.status).toBe(403);
  });
});
